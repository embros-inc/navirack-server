package main

// Own certificates: a site can be served with a certificate handed by the panel instead of the proxy's
// Let's Encrypt resolver. This is what Cloudflare's "Full (strict)" mode needs behind the orange cloud:
// HTTP-01 validation through Cloudflare's proxy fails as soon as "Always use HTTPS" sends Let's Encrypt
// back to an origin whose certificate Cloudflare refuses (error 526). The panel issues the certificate
// (Cloudflare Origin CA, or later Let's Encrypt over DNS-01) and the agent installs it:
//
//   - <routes dir>/cert-<slug>.yml: the certificate and its key, inline, in the file provider's TLS store
//     (0600: the key never sits in a world-readable file). Traefik picks it by SNI.
//   - <engine dir>/cert.json: which domains it covers; their HTTPS router drops the certificate resolver,
//     so the proxy never asks Let's Encrypt for them (and never serves its own certificate instead).
//
// Installing, replacing or removing it rewrites the site's routes only: the container keeps running.

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type siteCert struct {
	Domains     []string  `json:"domains"`
	Issuer      string    `json:"issuer"`
	NotAfter    time.Time `json:"notAfter"`
	Fingerprint string    `json:"fingerprint"` // SHA-256 of the leaf certificate (DER), hex
}

func certFile(c EngineConfig, slug string) string {
	return filepath.Join(c.RoutesDir, "cert-"+slug+".yml")
}

func (a *Agent) certMeta(slug string) string { return filepath.Join(a.engineDir(slug), "cert.json") }

type certInput struct {
	Cert    string   `json:"cert"`
	Key     string   `json:"key"`
	Domains []string `json:"domains"`
}

// ownCerts returns the certificates installed for a site (none: nil).
func (a *Agent) ownCerts(slug string) []siteCert {
	raw, err := os.ReadFile(a.certMeta(slug))
	if err != nil {
		return nil
	}
	var s []siteCert
	if json.Unmarshal(raw, &s) != nil {
		return nil
	}
	return s
}

// ownDomains: the domains served with one of the site's own certificates.
func (a *Agent) ownDomains(slug string) []string {
	var out []string
	for _, c := range a.ownCerts(slug) {
		out = append(out, c.Domains...)
	}
	return out
}

// checkCert parses a PEM certificate chain and its key, and checks that they match, that the leaf is
// valid now and covers every domain (no wildcard domain: those stay disabled).
func checkCert(certPEM, keyPEM string, domains []string, now time.Time) (siteCert, error) {
	if len(certPEM) > 64<<10 || len(keyPEM) > 16<<10 {
		return siteCert{}, errors.New("certificate or key too large")
	}
	if len(domains) == 0 || len(domains) > 100 {
		return siteCert{}, errors.New("1 to 100 domains")
	}
	pair, err := tls.X509KeyPair([]byte(certPEM), []byte(keyPEM))
	if err != nil {
		return siteCert{}, fmt.Errorf("certificate and key: %v", err)
	}
	leaf, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		return siteCert{}, err
	}
	if now.Before(leaf.NotBefore) || now.After(leaf.NotAfter) {
		return siteCert{}, fmt.Errorf("certificate not valid now (%s to %s)", leaf.NotBefore.Format(time.DateOnly), leaf.NotAfter.Format(time.DateOnly))
	}
	clean := make([]string, 0, len(domains))
	for _, d := range domains {
		d = strings.ToLower(d)
		if !domainRe.MatchString(d) {
			return siteCert{}, fmt.Errorf("invalid domain %q", d)
		}
		if err := leaf.VerifyHostname(d); err != nil {
			return siteCert{}, fmt.Errorf("certificate does not cover %s", d)
		}
		clean = append(clean, d)
	}
	sum := sha256.Sum256(leaf.Raw)
	return siteCert{Domains: clean, Issuer: leaf.Issuer.CommonName, NotAfter: leaf.NotAfter, Fingerprint: hex.EncodeToString(sum[:])}, nil
}

// engineCert replaces the site's own certificates with the given set (empty: removes them all), then
// rewrites its routes. The panel always sends the whole set, so the call is idempotent.
func (a *Agent) engineCert(slug string, certs []certInput) ([]siteCert, error) {
	if err := checkSlug(slug); err != nil {
		return nil, err
	}
	c := a.ecfg()
	if !c.fileRoutes() {
		return nil, errors.New("own certificates need Navirack's proxy with file routes")
	}
	if len(certs) > 20 {
		return nil, errors.New("20 certificates at most")
	}
	metas := make([]siteCert, 0, len(certs))
	seen := map[string]bool{}
	pairs := certList{}
	for _, in := range certs {
		m, err := checkCert(in.Cert, in.Key, in.Domains, time.Now())
		if err != nil {
			return nil, err
		}
		for _, d := range m.Domains {
			if seen[d] {
				return nil, fmt.Errorf("%s is covered by two certificates", d)
			}
			seen[d] = true
		}
		metas = append(metas, m)
		pairs = append(pairs, [2]string{in.Cert, in.Key})
	}
	e := a.engine()
	e.routesMu.Lock()
	defer e.routesMu.Unlock()
	dir := a.engineDir(slug)
	if len(metas) == 0 {
		for _, f := range []string{certFile(c, slug), a.certMeta(slug)} {
			if err := os.Remove(f); err != nil && !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
		}
	} else {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, err
		}
		var b strings.Builder
		b.WriteString("# Managed by the Navirack agent: own certificates of " + containerName(slug) + ".\n")
		yamlNode{"tls": yamlNode{"certificates": pairs}}.render(&b, "")
		tmp := filepath.Join(c.RoutesDir, ".cert-"+slug+".yml.tmp")
		if err := os.WriteFile(tmp, []byte(b.String()), 0o600); err != nil {
			return nil, err
		}
		_ = os.Chmod(tmp, 0o600)
		if err := os.Rename(tmp, certFile(c, slug)); err != nil {
			return nil, err
		}
		raw, _ := json.Marshal(metas)
		if err := writePrivate(a.certMeta(slug), raw); err != nil {
			return nil, err
		}
	}
	// Routes of a deployed site switch at once; an undeployed one picks them up at its first deployment.
	if raw, err := os.ReadFile(filepath.Join(dir, "spec.json")); err == nil {
		var r runSpec
		if json.Unmarshal(raw, &r) == nil && len(r.Domains) > 0 && !a.legacyRouted(slug) {
			if err := a.writeRoutes(slug, r); err != nil {
				return nil, err
			}
		}
	}
	return metas, nil
}

// certList renders as a YAML sequence of {certFile, keyFile} maps holding the PEM contents (Traefik accepts
// a path or the content in these fields). Values are JSON-quoted, like every scalar of the route files.
type certList [][2]string

func (l certList) render(b *strings.Builder, indent string) {
	for _, p := range l {
		c, _ := json.Marshal(p[0])
		k, _ := json.Marshal(p[1])
		fmt.Fprintf(b, "%s- \"certFile\": %s\n%s  \"keyFile\": %s\n", indent, c, indent, k)
	}
}
