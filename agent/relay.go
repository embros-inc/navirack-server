package main

// The switch of a site to another Navirack server, seen from the proxy.
//
// Old server: while the DNS still brings visitors here, the site's routes hand them to the new server (relay). The proxy
// does it itself: one more service in the site's route file, at the address of the new server, whose certificate must be
// the very one the panel was told about. Nothing of the site runs here any more.
//
// New server: these visitors all come from one address, the old server's (from). Its requests already went through the
// rate limit and the address filter of the site there: counting them again here would refuse everyone at once. Any program
// of the old server has that address too, so its proxy also says a secret the two panels agreed on, in a header.

import (
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	relayPriority     = maintenancePriority // never both: the relay takes over from the maintenance page
	relayFromPriority = "80000"             // above the site's routers, below its maintenance page
)

type relaySpec struct {
	To    string   `json:"to"`    // address of the new server
	Certs []string `json:"certs"` // certificates it serves for the site's domains (PEM), the only ones accepted
	Token string   `json:"token"` // said to the new server's proxy, which then knows where the visitor comes from
}

type relayFromSpec struct {
	From    []string `json:"from"`    // address of the old server
	Token   string   `json:"token"`   // what its proxy says
	Allowed bool     `json:"allowed"` // the old server applies the site's list of allowed addresses, still the same one
}

const relayHeader = "X-Navirack-Relay"

var relayTokenRe = regexp.MustCompile(`^[A-Za-z0-9_-]{32,64}$`)

func checkRelay(r *relaySpec) (*relaySpec, error) {
	if r == nil {
		return nil, nil
	}
	ips, err := resolveAllowedHost(r.To)
	if err != nil || len(ips) != 1 || ips[0].String() != r.To {
		return nil, fmt.Errorf("relay: %q is not a public address", r.To)
	}
	if !relayTokenRe.MatchString(r.Token) {
		return nil, errors.New("relay: invalid token")
	}
	if len(r.Certs) > 100 {
		return nil, errors.New("relay: too many certificates")
	}
	for _, c := range r.Certs {
		b, rest := pem.Decode([]byte(c))
		if b == nil || b.Type != "CERTIFICATE" || len(strings.TrimSpace(string(rest))) > 0 {
			return nil, errors.New("relay: invalid certificate")
		}
		if _, err := x509.ParseCertificate(b.Bytes); err != nil {
			return nil, errors.New("relay: invalid certificate")
		}
	}
	return &relaySpec{To: r.To, Certs: r.Certs, Token: r.Token}, nil
}

func checkRelayFrom(r *relayFromSpec) (*relayFromSpec, error) {
	if r == nil || len(r.From) == 0 {
		return nil, nil
	}
	if len(r.From) > 10 {
		return nil, errors.New("relay: too many addresses")
	}
	if !relayTokenRe.MatchString(r.Token) {
		return nil, errors.New("relay: invalid token")
	}
	for _, f := range r.From {
		ips, err := resolveAllowedHost(f)
		if err != nil || len(ips) != 1 || ips[0].String() != f {
			return nil, fmt.Errorf("relay: %q is not a public address", f)
		}
	}
	return r, nil
}

// certFor returns the certificate of the new server that covers a domain ("": none, plain HTTP only).
func (r *relaySpec) certFor(name string) string {
	for _, c := range r.Certs {
		if b, _ := pem.Decode([]byte(c)); b != nil {
			if x, err := x509.ParseCertificate(b.Bytes); err == nil && x.VerifyHostname(name) == nil {
				return c
			}
		}
	}
	return ""
}

func relayHost(ip string) string {
	if strings.Contains(ip, ":") {
		return "[" + ip + "]"
	}
	return ip
}

// chainOnly keeps the middlewares of the site with one of these names (the shared firewall is "waf").
func chainOnly(slug string, chain []string, keep func(name string) bool) []string {
	out := []string{}
	for _, m := range chain {
		name := strings.TrimPrefix(m, "navirack-"+slug+"-")
		if m == wafMiddleware {
			name = "waf"
		}
		if keep(name) {
			out = append(out, m)
		}
	}
	return out
}

// relayRoutes adds to a site's routes the ones that hand every domain to the new server. tls gives the certificate this
// proxy itself shows for a domain (nil: it has none).
func relayRoutes(root yamlNode, c EngineConfig, slug string, r runSpec, tlsOf func(string) yamlNode) {
	rel, base := r.Middlewares.Relay, "navirack-"+slug+"-relay"
	guards := chainOnly(slug, r.Middlewares.Chain, func(n string) bool { return slices.Contains([]string{"waf", "ratelimit", "ipallow"}, n) })
	root.set([]string{"http", "middlewares", base + "-mark", "headers", "customRequestHeaders"}, yamlNode{relayHeader: rel.Token})
	guards = append(guards, base+"-mark")
	redirect := chainOnly(slug, r.Middlewares.Chain, func(n string) bool { return n == "https" })
	add := func(name, rule, entry, service string, mw []string, tls yamlNode) {
		n := yamlNode{"rule": rule, "priority": relayPriority, "entryPoints": []string{entry}, "service": service}
		if len(mw) > 0 {
			n["middlewares"] = mw
		}
		if tls != nil {
			n["tls"] = tls
		}
		root.set([]string{"http", "routers", name}, n)
	}
	root.set([]string{"http", "services", base + "-plain", "loadBalancer", "servers"}, []map[string]string{{"url": "http://" + relayHost(rel.To)}})
	for i, d := range r.Domains {
		// A wildcard certificate is asked for with a name it covers.
		name, id := strings.Replace(d, "*.", "navirack-relay.", 1), fmt.Sprintf("%s%d", base, i+1)
		rule, tls, cert := ruleFor([]string{d}), tlsOf(d), rel.certFor(name)
		if cert == "" || tls == nil {
			// No HTTPS route: what a visitor sends encrypted would leave this server in clear.
			add(id+"-http", rule, c.EntryHTTP, base+"-plain", guards, nil)
			continue
		}
		root.set([]string{"http", "serversTransports", id}, yamlNode{"serverName": name, "rootCAs": []string{cert}})
		root.set([]string{"http", "services", id, "loadBalancer"}, yamlNode{"serversTransport": id, "servers": []map[string]string{{"url": "https://" + relayHost(rel.To)}}})
		add(id+"-http", rule, c.EntryHTTP, base+"-plain", append(slices.Clone(guards), redirect...), nil)
		add(id+"-https", rule, c.EntryHTTPS, id, guards, tls)
	}
}

// relayFromRoutes doubles the routers of a site for the requests handed over by the old server.
func relayFromRoutes(root yamlNode, slug string, rel *relayFromSpec) {
	if rel == nil || len(rel.From) == 0 {
		return
	}
	http, _ := root["http"].(yamlNode)
	routers, _ := http["routers"].(yamlNode)
	ips := make([]string, 0, len(rel.From))
	for _, f := range rel.From {
		ips = append(ips, "ClientIP(`"+f+"`)")
	}
	base := "navirack-" + slug
	// The secret stops here: the site never sees it.
	unmark := base + "-relayed-unmark"
	root.set([]string{"http", "middlewares", unmark, "headers", "customRequestHeaders"}, yamlNode{relayHeader: ""})
	own := func(k string) bool {
		return k == base+"-http" || k == base+"-https" || k == base+"-https-own" || strings.HasPrefix(k, base+"-wildcard")
	}
	twins := yamlNode{}
	for k, v := range routers {
		src, ok := v.(yamlNode)
		if !ok || !own(k) {
			continue
		}
		n := yamlNode{}
		for f, x := range src {
			n[f] = x
		}
		n["rule"] = "(" + fmt.Sprint(src["rule"]) + ") && (" + strings.Join(ips, " || ") + ") && Header(`" + relayHeader + "`, `" + rel.Token + "`)"
		n["priority"] = relayFromPriority
		mw, _ := src["middlewares"].([]string)
		n["middlewares"] = append([]string{unmark}, chainOnly(slug, mw, func(name string) bool {
			return name != "waf" && name != "ratelimit" && (name != "ipallow" || !rel.Allowed)
		})...)
		twins[k+"-relayed"] = n
	}
	for k, n := range twins {
		routers[k] = n
	}
}

type proxyCert struct {
	Cert    string   `json:"cert"`
	Key     string   `json:"key"`
	Domains []string `json:"domains"`
}

// moveCerts gives the certificates the proxy obtained for these domains of a site, for the new server to show from the
// first visitor on. taken: the names other sites answer on, whose keys stay here. The panel only ever sends them sealed.
func (a *Agent) moveCerts(slug string, domains, taken []string) ([]proxyCert, error) {
	if err := checkSlug(slug); err != nil {
		return nil, err
	}
	if len(domains) > 100 {
		return nil, errors.New("too many domains")
	}
	files, _ := filepath.Glob(filepath.Join(a.cfg.DataDir, "proxy", "acme", "*.json"))
	return acmeCerts(files, domains, taken, time.Now()), nil
}

func acmeCerts(files, domains, taken []string, now time.Time) []proxyCert {
	type found struct {
		proxyCert
		until time.Time
	}
	best := map[string]*found{}
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		var store map[string]struct {
			Certificates []struct {
				Certificate string `json:"certificate"`
				Key         string `json:"key"`
			} `json:"Certificates"`
		}
		if json.Unmarshal(raw, &store) != nil {
			continue
		}
		for _, r := range store {
			for _, c := range r.Certificates {
				cert, err1 := base64.StdEncoding.DecodeString(c.Certificate)
				key, err2 := base64.StdEncoding.DecodeString(c.Key)
				if err1 != nil || err2 != nil {
					continue
				}
				b, _ := pem.Decode(cert)
				if b == nil {
					continue
				}
				x, err := x509.ParseCertificate(b.Bytes)
				if err != nil {
					continue
				}
				// A key that also opens other sites stays here. A domain the site no longer has does not count.
				if len(x.DNSNames) == 0 || slices.ContainsFunc(x.DNSNames, func(n string) bool {
					n = strings.ToLower(n)
					return !slices.Contains(domains, n) && (strings.HasPrefix(n, "*.") || slices.Contains(taken, n))
				}) {
					continue
				}
				e := &found{proxyCert{Cert: string(cert), Key: string(key)}, x.NotAfter}
				for _, d := range domains {
					if _, err := checkCert(e.Cert, e.Key, []string{d}, now); err != nil {
						continue
					}
					if cur := best[d]; cur == nil || e.until.After(cur.until) {
						best[d] = e
					}
				}
			}
		}
	}
	out, at := []proxyCert{}, map[*found]int{}
	for _, d := range domains {
		e := best[d]
		if e == nil {
			continue
		}
		i, ok := at[e]
		if !ok {
			i = len(out)
			at[e] = i
			out = append(out, e.proxyCert)
		}
		out[i].Domains = append(out[i].Domains, d)
	}
	return out
}
