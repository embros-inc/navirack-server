package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testCert(t *testing.T, names ...string) (string, string) {
	t.Helper()
	k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: names[0]}, Issuer: pkix.Name{CommonName: "Test Origin CA"},
		DNSNames: names, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &k.PublicKey, k)
	if err != nil {
		t.Fatal(err)
	}
	kd, _ := x509.MarshalECPrivateKey(k)
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kd}))
}

func TestCheckCert(t *testing.T) {
	c, k := testCert(t, "boutique.ci", "www.boutique.ci")
	if _, err := checkCert(c, k, []string{"boutique.ci", "WWW.boutique.ci"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := checkCert(c, k, []string{"autre.ci"}, time.Now()); err == nil || !strings.Contains(err.Error(), "does not cover") {
		t.Fatalf("uncovered domain: %v", err)
	}
	if _, err := checkCert(c, k, []string{"boutique.ci"}, time.Now().Add(48*time.Hour)); err == nil {
		t.Fatal("expired certificate accepted")
	}
	_, k2 := testCert(t, "boutique.ci")
	if _, err := checkCert(c, k2, []string{"boutique.ci"}, time.Now()); err == nil {
		t.Fatal("key of another certificate accepted")
	}
	if _, err := checkCert(c, k, []string{"*.boutique.ci"}, time.Now()); err == nil {
		t.Fatal("wildcard accepted")
	}
}

func TestOwnCertRoutes(t *testing.T) {
	c := EngineConfig{RoutesDir: t.TempDir()}.withDefaults()
	r := runSpec{Domains: []string{"boutique.ci", "www.boutique.ci", "autre.ci"}, Port: 80,
		Middlewares: middlewares{Chain: []string{"navirack-boutique-https"}, Labels: map[string]string{"traefik.http.middlewares.navirack-boutique-https.redirectscheme.scheme": "https"}}}
	y := string(siteRoutes(c, "boutique", r, "boutique.ci", "www.boutique.ci"))
	for _, want := range []string{`"navirack-boutique-https-own":`, "Host(`boutique.ci`) || Host(`www.boutique.ci`)", `"options": "default"`,
		`"navirack-boutique-https":`, `"rule": "Host(` + "`autre.ci`" + `)"`, `"certResolver": "navirackle"`, `"middlewares": ["navirack-boutique-https","navirack-boutique-compress","navirack-boutique-retry"]`} {
		if !strings.Contains(y, want) {
			t.Errorf("missing %s in\n%s", want, y)
		}
	}
	// Everything covered: no resolver at all (Let's Encrypt is never asked for these names).
	y = string(siteRoutes(c, "boutique", runSpec{Domains: []string{"boutique.ci"}, Port: 80}, "boutique.ci"))
	if strings.Contains(y, "certResolver") {
		t.Fatalf("resolver kept for a covered domain:\n%s", y)
	}
}

func TestEngineCertInstallAndRemove(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	routes := filepath.Join(a.cfg.DataDir, "proxy", "dynamic")
	os.MkdirAll(routes, 0o755)
	d := &fakeDocker{containers: map[string]map[string]string{}}
	fr.docker = d.handle
	a.engine().probe = func(url, host string) (int, error) { return 200, nil }
	a.engine().sleep = func(time.Duration) {}
	res, err := a.engineDeploy("boutique", validSpec())
	if err != nil {
		t.Fatal(err)
	}
	if v := waitJob(t, a, "boutique", res.JobID); v.Status != "succeeded" {
		t.Fatalf("%s %v", v.Status, v.Logs)
	}
	cert, key := testCert(t, "boutique.ci")
	if _, err := a.engineCert("boutique", []certInput{{cert, key, []string{"autre.ci"}}}); err == nil {
		t.Fatal("certificate for another domain accepted")
	}
	if _, err := a.engineCert("boutique", []certInput{{cert, key, []string{"boutique.ci"}}, {cert, key, []string{"boutique.ci"}}}); err == nil {
		t.Fatal("domain covered twice accepted")
	}
	before := len(fr.calls)
	metas, err := a.engineCert("boutique", []certInput{{cert, key, []string{"boutique.ci"}}})
	if err != nil || len(metas) != 1 || metas[0].Issuer != "boutique.ci" || len(metas[0].Fingerprint) != 64 {
		t.Fatal(metas, err)
	}
	st, err := os.Stat(filepath.Join(routes, "cert-boutique.yml"))
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("certificate file: %v %v", st, err)
	}
	b, _ := os.ReadFile(filepath.Join(routes, "cert-boutique.yml"))
	if !strings.Contains(string(b), `"certFile": "-----BEGIN CERTIFICATE-----\n`) || !strings.Contains(string(b), `"keyFile": "-----BEGIN EC PRIVATE KEY-----`) {
		t.Fatalf("certificate file content:\n%s", b)
	}
	if b, _ := os.ReadFile(filepath.Join(routes, "site-boutique.yml")); strings.Contains(string(b), "certResolver") || !strings.Contains(string(b), "https-own") {
		t.Fatalf("routes with own certificate:\n%s", b)
	}
	for _, c := range fr.calls[before:] {
		if c.Name == "docker" && c.Args[0] != "inspect" {
			t.Fatalf("certificate install touched the container: docker %v", c.Args)
		}
	}
	if got := a.ownCerts("boutique"); len(got) != 1 || got[0].Domains[0] != "boutique.ci" {
		t.Fatalf("stored certificate: %+v", got)
	}
	// A later live domain change keeps the own certificate for its domains.
	if out, err := a.engineRoutes("boutique", []string{"boutique.ci", "neuf.boutique.ci"}, middlewares{}); err != nil || !out.Applied {
		t.Fatal(out, err)
	}
	if b, _ := os.ReadFile(filepath.Join(routes, "site-boutique.yml")); !strings.Contains(string(b), "https-own") || !strings.Contains(string(b), "certResolver") {
		t.Fatalf("routes after live change:\n%s", b)
	}
	if _, err := a.engineCert("boutique", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(routes, "cert-boutique.yml")); !os.IsNotExist(err) {
		t.Fatal("certificate file left behind")
	}
	if b, _ := os.ReadFile(filepath.Join(routes, "site-boutique.yml")); strings.Contains(string(b), "https-own") {
		t.Fatalf("routes after removal:\n%s", b)
	}
	if _, err := a.engineCert("../x", []certInput{{cert, key, []string{"boutique.ci"}}}); err == nil {
		t.Fatal("bad slug accepted")
	}
}
