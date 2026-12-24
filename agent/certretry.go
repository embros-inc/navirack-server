package main

import (
	"context"
	"crypto/tls"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
)

// Traefik asks for a certificate when its configuration changes, and never again after a refusal: a domain whose DNS was
// not ready at that moment (the usual order on a new server) kept the proxy's self-signed certificate until someone
// touched the site or restarted the proxy. The agent looks every minute at the domains still served with that
// certificate, and makes the proxy ask again.

const (
	// Let's Encrypt refuses a name for an hour after 5 failed validations: the proxy's own request, then at most 4.
	certTriesHour = 4
	certRetryMin  = 15 * time.Minute
	certRetryMax  = 6 * time.Hour
	certNudgeFile = "navirack-cert-retry.yml"
	// Subject of the certificate Traefik generates for the names it has none for.
	traefikDefaultCert = "TRAEFIK DEFAULT CERT"
)

var hostInRule = regexp.MustCompile("Host\\(`([a-z0-9.-]+)`\\)")

type certRetry struct {
	missing map[string]map[string]bool // domains without certificate at the last look → every address they have pointed to
	tries   []time.Time                // of the last hour
	next    time.Time                  // no new try before, unless a DNS record has changed
	wait    time.Duration
	changed bool // a DNS record has changed since the last try
	resolve func(string) []string
	served  func(string) (string, error)
}

func (a *Agent) newCertRetry() *certRetry {
	return &certRetry{resolve: resolvePublic, served: servedCertificate}
}

func (a *Agent) watchCertificates(stop <-chan struct{}) {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	r := a.newCertRetry()
	for {
		select {
		case <-stop:
			return
		case <-tick.C:
			if names := a.retryCertificates(r, time.Now()); len(names) > 0 {
				log.Printf("certificates asked again for %s", strings.Join(names, ", "))
			}
		}
	}
}

// resolvePublic returns the sorted addresses of a name (none: it does not exist yet).
func resolvePublic(domain string) []string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	addrs, _ := net.DefaultResolver.LookupHost(ctx, domain)
	sort.Strings(addrs)
	return addrs
}

// servedCertificate returns the subject of the certificate this server's proxy presents for a domain.
func servedCertificate(domain string) (string, error) {
	// Only the name on the certificate is read, over the loopback: nothing is sent, so nothing needs to be trusted.
	d := tls.Dialer{NetDialer: &net.Dialer{Timeout: 3 * time.Second}, Config: &tls.Config{ServerName: domain, InsecureSkipVerify: true}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := d.DialContext(ctx, "tcp", "127.0.0.1:443")
	if err != nil {
		return "", err
	}
	defer conn.Close()
	certs := conn.(*tls.Conn).ConnectionState().PeerCertificates
	if len(certs) == 0 {
		return "", fmt.Errorf("no certificate served for %s", domain)
	}
	return certs[0].Subject.CommonName, nil
}

// certDomains lists the domains the proxy must get a certificate for by itself: the hosts of the route files (panel,
// webmail, sites) that name a certificate resolver. Wildcards go through DNS-01 and are not looked at here.
func certDomains(dir string) []string {
	files, _ := filepath.Glob(filepath.Join(dir, "*.yml"))
	seen := map[string]bool{}
	out := []string{}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil || !regexp.MustCompile(`"?certResolver"?:`).Match(b) {
			continue
		}
		// A site may mix domains with and without a certificate of its own: those are never served the default one.
		for _, m := range hostInRule.FindAllStringSubmatch(string(b), -1) {
			if d := m[1]; !seen[d] && !strings.HasSuffix(d, ".localhost") {
				seen[d] = true
				out = append(out, d)
			}
		}
	}
	sort.Strings(out)
	return out
}

// retryCertificates makes the proxy ask again for the certificates it was refused, and returns the domains concerned
// (none when nothing was done). Tried within a minute when the DNS of one of them has changed (its owner has just fixed
// it), otherwise 15 minutes after the last try, then less and less often.
func (a *Agent) retryCertificates(r *certRetry, now time.Time) []string {
	c := a.ecfg()
	if !c.fileRoutes() {
		return nil // Coolify's proxy: not ours to touch
	}
	missing := map[string]map[string]bool{}
	names := []string{}
	changed, known := false, false
	for _, d := range certDomains(c.RoutesDir) {
		if cn, err := r.served(d); err != nil || cn != traefikDefaultCert {
			continue
		}
		points, seen := r.missing[d]
		if !seen {
			points = map[string]bool{}
		}
		missing[d] = points
		addrs := r.resolve(d)
		if len(addrs) == 0 { // a name that points nowhere (or a lookup that failed) can only be refused
			continue
		}
		names = append(names, d)
		known = known || seen
		for _, addr := range addrs {
			// Only an address never seen is a record its owner has fixed: rotating answers are not.
			changed = changed || (seen && !points[addr])
			points[addr] = true
		}
	}
	r.missing = missing
	if len(names) == 0 {
		r.wait = 0
		return nil
	}
	if !known {
		return nil // just added: the proxy is asking for it now
	}
	if changed {
		r.wait = 0
	}
	r.tries = slices.DeleteFunc(r.tries, func(at time.Time) bool { return now.Sub(at) >= time.Hour })
	if (now.Before(r.next) && !changed && !r.changed) || len(r.tries) >= certTriesHour {
		r.changed = r.changed || changed // tried as soon as the limit allows
		return nil
	}
	r.changed, r.tries = false, append(r.tries, now)
	if r.wait == 0 {
		r.wait = certRetryMin
	} else {
		r.wait = min(2*r.wait, certRetryMax)
	}
	r.next = now.Add(r.wait)
	if err := nudgeProxy(c.RoutesDir, now); err != nil {
		log.Printf("certificates not asked again: %v", err)
		return nil
	}
	return names
}

// nudgeProxy changes a middleware nobody uses: any change of its dynamic configuration makes Traefik ask again for the
// certificates it does not have. The routes and the connections in progress are left alone.
func nudgeProxy(dir string, now time.Time) error {
	body := fmt.Sprintf("# Managed by the Navirack agent: rewritten to make the proxy ask again for the certificates it was refused.\n"+
		"http:\n  middlewares:\n    navirack-cert-retry:\n      headers:\n        customResponseHeaders:\n          X-Navirack-Cert-Retry: \"%d\"\n", now.Unix())
	tmp := filepath.Join(dir, "."+certNudgeFile+".tmp")
	if err := os.WriteFile(tmp, []byte(body), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(dir, certNudgeFile))
}
