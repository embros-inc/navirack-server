package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func TestRetryCertificates(t *testing.T) {
	a, _, _ := newTestAgent(t)
	dir := filepath.Join(a.cfg.DataDir, "proxy", "dynamic")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	a.cfg.Engine = EngineConfig{}.withDefaults()
	a.cfg.Engine.RoutesDir = dir
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("navirack-panel.yml", "http:\n  routers:\n    p:\n      rule: \"Host(`panel.client.ci`)\"\n      tls:\n        certResolver: navirackle\n")
	write("site-boutique.yml", string(siteRoutes(a.cfg.Engine, "boutique", runSpec{Domains: []string{"boutique.ci", "www.boutique.ci", "dev.localhost"}})))
	write("site-own.yml", "http:\n  routers:\n    o:\n      rule: \"Host(`own.ci`)\"\n      tls: {}\n")
	if got, want := certDomains(dir), []string{"boutique.ci", "panel.client.ci", "www.boutique.ci"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("domains %v, want %v", got, want)
	}

	dns := map[string][]string{"panel.client.ci": {"5.39.77.10"}, "boutique.ci": {"5.39.77.10"}}
	cert := map[string]string{"panel.client.ci": "panel.client.ci", "boutique.ci": traefikDefaultCert, "www.boutique.ci": traefikDefaultCert}
	r := &certRetry{resolve: func(d string) []string { return dns[d] }, served: func(d string) (string, error) { return cert[d], nil }}
	now := time.Date(2026, 12, 24, 13, 0, 0, 0, time.UTC)
	nudge := filepath.Join(dir, certNudgeFile)
	look := func(after time.Duration, want ...string) {
		t.Helper()
		now = now.Add(after)
		if got := a.retryCertificates(r, now); len(got) != len(want) || (len(want) > 0 && !reflect.DeepEqual(got, want)) {
			t.Fatalf("at %s: asked again for %v, want %v", now.Format("15:04"), got, want)
		}
	}
	look(0) // just added: the proxy's own request is in progress
	if _, err := os.Stat(nudge); err == nil {
		t.Fatal("proxy touched too early")
	}
	look(time.Minute, "boutique.ci") // www points nowhere: left out
	first, err := os.ReadFile(nudge)
	if err != nil {
		t.Fatal(err)
	}
	look(time.Minute)
	look(13 * time.Minute)
	look(time.Minute, "boutique.ci") // 15 minutes after the first try
	if again, _ := os.ReadFile(nudge); string(again) == string(first) {
		t.Fatal("the proxy's configuration did not change")
	}
	look(15 * time.Minute) // then 30 minutes
	dns["www.boutique.ci"] = []string{"5.39.77.10"}
	look(time.Minute, "boutique.ci", "www.boutique.ci") // its owner has just created the record: at once
	look(time.Minute)
	dns["boutique.ci"] = []string{"5.39.77.11"}
	look(time.Minute, "boutique.ci", "www.boutique.ci") // DNS just fixed: at once
	dns["boutique.ci"] = []string{"5.39.77.12"}
	look(time.Minute) // but never more than the authority's limit allows: 4 tries in the last hour
	look(25 * time.Minute)
	look(time.Minute, "boutique.ci", "www.boutique.ci")
	dns["boutique.ci"] = []string{"5.39.77.11"} // rotating answers, or a lookup that failed: nothing was fixed
	look(12 * time.Minute)
	dns["boutique.ci"] = nil
	look(time.Minute)
	dns["boutique.ci"] = []string{"5.39.77.10"}
	look(time.Minute)
	cert["boutique.ci"], cert["www.boutique.ci"] = "boutique.ci", "www.boutique.ci"
	look(24 * time.Hour)
	if len(certDomains(dir)) != 3 {
		t.Fatal("the nudge file must not be read as a route")
	}
	// Another proxy (Coolify's): never touched.
	os.Remove(nudge)
	cert["boutique.ci"] = traefikDefaultCert
	a.cfg.Engine.ProxyMode = "coolify"
	look(time.Hour)
	look(time.Hour)
	if _, err := os.Stat(nudge); err == nil {
		t.Fatal("Coolify's proxy was touched")
	}
}
