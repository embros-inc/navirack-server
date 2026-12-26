package main

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const relayTok = "abcdefghijklmnopqrstuvwxyz0123456789"

func relaySite(m middlewares) runSpec {
	m.Labels = map[string]string{}
	for _, n := range []string{"ratelimit.ratelimit.average", "https.redirectscheme.scheme", "ipallow.ipallowlist.sourcerange", "auth.basicauth.users"} {
		m.Labels["traefik.http.middlewares.navirack-boutique-"+n] = "x"
	}
	m.Chain = []string{wafMiddleware, "navirack-boutique-ratelimit", "navirack-boutique-https", "navirack-boutique-ipallow", "navirack-boutique-auth"}
	return runSpec{Domains: []string{"boutique.ci", "sans-certificat.ci"}, Port: 8080, Middlewares: m}
}

func TestRelayRoutes(t *testing.T) {
	cert, _ := testCert(t, "boutique.ci")
	y := string(siteRoutes(EngineConfig{}.withDefaults(), "boutique", relaySite(middlewares{
		Maintenance: &maintenanceSpec{}, Relay: &relaySpec{To: "203.0.113.9", Certs: []string{cert}, Token: relayTok}})))
	for _, want := range []string{
		`"navirack-boutique-relay1-https":`, `"service": "navirack-boutique-relay1"`, `{"url":"https://203.0.113.9"}`, `"serverName": "boutique.ci"`,
		`"rootCAs": ["-----BEGIN CERTIFICATE-----`, `"serversTransport": "navirack-boutique-relay1"`, `"priority": "90000"`,
		`"middlewares": ["navirack-waf@file","navirack-boutique-ratelimit","navirack-boutique-ipallow","navirack-boutique-relay-mark"]`,
		`"middlewares": ["navirack-waf@file","navirack-boutique-ratelimit","navirack-boutique-ipallow","navirack-boutique-relay-mark","navirack-boutique-https"]`,
		`{"url":"http://203.0.113.9"}`,
	} {
		if !strings.Contains(y, want) {
			t.Errorf("missing %s in\n%s", want, y)
		}
	}
	// A value the proxy cannot read makes it drop every route file.
	if !strings.Contains(y, "\"customRequestHeaders\":\n          \"X-Navirack-Relay\": \""+relayTok+"\"\n") {
		t.Errorf("header not written as a nested value in\n%s", y)
	}
	if strings.Contains(y, "maintenance") {
		t.Error("the relay takes over from the maintenance page")
	}
	// Without a known certificate there is nothing to check HTTPS against: plain HTTP stays plain HTTP, HTTPS is not handed over.
	if !strings.Contains(y, `"navirack-boutique-relay2-http":`) {
		t.Error("plain HTTP is still handed over")
	}
	if strings.Contains(y, "insecureSkipVerify") || strings.Contains(y, `"navirack-boutique-relay2-https":`) || strings.Contains(y, `"serverName": "sans-certificat.ci"`) {
		t.Error("a certificate not known must not be trusted")
	}
}

func TestRelayFromRoutes(t *testing.T) {
	r := relaySite(middlewares{RelayFrom: &relayFromSpec{From: []string{"203.0.113.5"}, Token: relayTok, Allowed: true}})
	y := string(siteRoutes(EngineConfig{}.withDefaults(), "boutique", r))
	i := strings.Index(y, `"navirack-boutique-https-relayed":`)
	if i < 0 {
		t.Fatal(y)
	}
	twin := y[i:]
	twin = twin[:strings.Index(twin, `"tls":`)]
	for _, want := range []string{"&& (ClientIP(`203.0.113.5`)) && Header(`X-Navirack-Relay`, `" + relayTok + "`)", `"priority": "80000"`, `["navirack-boutique-https","navirack-boutique-auth"`} {
		if want == `["navirack-boutique-https","navirack-boutique-auth"` {
			want = `["navirack-boutique-relayed-unmark","navirack-boutique-auth"` // no redirection on HTTPS
		}
		if !strings.Contains(twin, want) {
			t.Errorf("missing %s in\n%s", want, twin)
		}
	}
	if !strings.Contains(y, "\"customRequestHeaders\":\n          \"X-Navirack-Relay\": \"\"\n") || strings.Contains(y, "map[") {
		t.Errorf("header not written as a nested value in\n%s", y)
	}
	r.Middlewares.RelayFrom.Allowed = false
	y = string(siteRoutes(EngineConfig{}.withDefaults(), "boutique", r))
	if !strings.Contains(y[strings.Index(y, `"navirack-boutique-https-relayed":`):], `["navirack-boutique-relayed-unmark","navirack-boutique-ipallow","navirack-boutique-auth"`) {
		t.Error("a list of addresses the old server does not know is applied here")
	}
	r.Middlewares.RelayFrom = nil
	if strings.Contains(string(siteRoutes(EngineConfig{}.withDefaults(), "boutique", r)), "relayed") {
		t.Error("no old server: no twin routers")
	}
}

func TestCheckRelay(t *testing.T) {
	cert, key := testCert(t, "boutique.ci")
	if _, err := checkRelay(&relaySpec{To: "203.0.113.9", Certs: []string{cert}, Token: relayTok}); err != nil {
		t.Fatal(err)
	}
	for name, r := range map[string]*relaySpec{
		"private": {To: "10.0.0.4", Token: relayTok}, "loopback": {To: "127.0.0.1", Token: relayTok}, "metadata": {To: "169.254.169.254", Token: relayTok}, "name": {To: "localhost", Token: relayTok}, "url": {To: "203.0.113.9/x", Token: relayTok},
		"key": {To: "203.0.113.9", Certs: []string{key}, Token: relayTok}, "junk": {To: "203.0.113.9", Certs: []string{"x"}, Token: relayTok}, "token": {To: "203.0.113.9", Token: "`) || Host(`x"},
	} {
		if _, err := checkRelay(r); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	if _, err := checkRelayFrom(&relayFromSpec{From: []string{"0.0.0.0/0"}, Token: relayTok}); err == nil {
		t.Error("a whole range must be refused")
	}
}

func TestAcmeCerts(t *testing.T) {
	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	c1, k1 := testCert(t, "boutique.ci", "www.boutique.ci")
	c2, k2 := testCert(t, "autre.ci")
	raw, _ := json.Marshal(map[string]interface{}{"navirackle": map[string]interface{}{"Account": nil, "Certificates": []map[string]string{
		{"certificate": b64(c1), "key": b64(k1)}, {"certificate": b64(c2), "key": b64(k2)}, {"certificate": "?", "key": ""}}}})
	f := filepath.Join(t.TempDir(), "acme.json")
	if err := os.WriteFile(f, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	got := acmeCerts([]string{f, "missing"}, []string{"boutique.ci", "www.boutique.ci", "rien.ci"}, nil, time.Now())
	if len(got) != 1 || len(got[0].Domains) != 2 || got[0].Key != k1 {
		t.Fatalf("only the certificate of the site: %+v", got)
	}
	if len(acmeCerts([]string{f}, []string{"boutique.ci"}, []string{"www.boutique.ci"}, time.Now())) != 0 {
		t.Error("a certificate that also covers a name outside the site stays here")
	}
	if len(acmeCerts([]string{f}, []string{"boutique.ci", "www.boutique.ci"}, nil, time.Now().AddDate(50, 0, 0))) != 0 {
		t.Error("an expired certificate is left behind")
	}
}
