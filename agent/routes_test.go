package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSiteRoutesFile(t *testing.T) {
	dir := t.TempDir()
	c := EngineConfig{RoutesDir: dir}.withDefaults()
	r := runSpec{Domains: []string{"boutique.ci", "client1.boutique.ci", "boutique.localhost"}, Port: 8080,
		Middlewares: middlewares{Labels: map[string]string{
			"traefik.http.middlewares.gsm-boutique-https.redirectscheme.scheme":                        "https",
			"traefik.http.middlewares.gsm-boutique-auth.basicauth.users":                               "awa:$2a$10$abc\"def",
			"traefik.http.middlewares.gsm-boutique-noindex.headers.customresponseheaders.X-Robots-Tag": "noindex, nofollow",
		}, Chain: []string{"gsm-waf@file", "gsm-boutique-auth", "gsm-boutique-https"}}}
	y := string(siteRoutes(c, "boutique", r))
	for _, want := range []string{
		`"gsm-boutique-http":`, `"rule": "Host(` + "`boutique.ci`" + `) || Host(` + "`client1.boutique.ci`" + `) || Host(` + "`boutique.localhost`" + `)"`,
		`"entryPoints": ["web"]`, `"service": "gsm-boutique@docker"`,
		`"middlewares": ["gsm-waf@file","gsm-boutique-auth","gsm-boutique-https"]`,
		`"gsm-boutique-https":`, `"entryPoints": ["websecure"]`, `"certResolver": "gsmle"`, `"middlewares": ["gsm-waf@file","gsm-boutique-auth"]`,
		`"users": "awa:$2a$10$abc\"def"`, `"X-Robots-Tag": "noindex, nofollow"`, `"scheme": "https"`,
	} {
		if !strings.Contains(y, want) {
			t.Errorf("missing %s in\n%s", want, y)
		}
	}
	if strings.Contains(y, "boutique.localhost`)\"\n      \"service\": \"gsm-boutique@docker\"\n      \"tls\"") {
		t.Error(".localhost gets no certificate")
	}
	if siteRoutes(c, "boutique", runSpec{Port: 80}) != nil {
		t.Fatal("no domain: no route file")
	}
	// With the file routes, the container only keeps its service and an idle router (no default router).
	l := siteLabels(c, "boutique", r)
	if l["traefik.http.routers.gsm-boutique-idle.rule"] != idleRule || l["traefik.http.services.gsm-boutique.loadbalancer.server.port"] != "8080" {
		t.Fatalf("labels %v", l)
	}
	for k := range l {
		if strings.HasPrefix(k, "traefik.http.middlewares.") || (strings.HasPrefix(k, "traefik.http.routers.") && !strings.Contains(k, "-idle.")) {
			t.Fatalf("route in labels: %s", k)
		}
	}
}

func TestWildcardNeedsDNSResolver(t *testing.T) {
	dir := t.TempDir()
	c := EngineConfig{RoutesDir: dir}.withDefaults()
	if _, err := checkDomain(c, "*.boutique.ci"); err == nil || !strings.Contains(err.Error(), "DNS-01") {
		t.Fatalf("wildcard without DNS-01 resolver: %v", err)
	}
	c.WildcardResolver = "gsmdns"
	for _, bad := range []string{"*.ci`) || Host(`x.ci", "**.boutique.ci", "a.*.boutique.ci"} {
		if _, err := checkDomain(c, bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	d, err := checkDomain(c, "*.Boutique.ci")
	if err != nil || d != "*.boutique.ci" {
		t.Fatal(d, err)
	}
	y := string(siteRoutes(c, "boutique", runSpec{Domains: []string{"boutique.ci", d}, Port: 80}))
	for _, want := range []string{"HostRegexp(`^[a-z0-9-]+\\\\.boutique\\\\.ci$`)", `"gsm-boutique-wildcard1":`, `"certResolver": "gsmdns"`, `"domains": [{"main":"*.boutique.ci"}]`} {
		if !strings.Contains(y, want) {
			t.Errorf("missing %s in\n%s", want, y)
		}
	}
}

func TestLiveRoutesWithoutRestart(t *testing.T) {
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
	file := filepath.Join(routes, "site-boutique.yml")
	if b, _ := os.ReadFile(file); !strings.Contains(string(b), "Host(`boutique.ci`)") {
		t.Fatalf("route file after deploy: %s", b)
	}
	before := len(fr.calls)
	out, err := a.engineRoutes("boutique", []string{"boutique.ci", "client2.boutique.ci"}, middlewares{})
	if err != nil || !out.Applied {
		t.Fatal(out, err)
	}
	if b, _ := os.ReadFile(file); !strings.Contains(string(b), "Host(`client2.boutique.ci`)") {
		t.Fatalf("route file after live change: %s", b)
	}
	for _, c := range fr.calls[before:] {
		if c.Name == "docker" && c.Args[0] != "inspect" {
			t.Fatalf("live change touched the container: docker %v", c.Args)
		}
	}
	var r runSpec
	raw, _ := os.ReadFile(filepath.Join(a.engineDir("boutique"), "spec.json"))
	if json.Unmarshal(raw, &r); len(r.Domains) != 2 || r.RoutesAt == 0 {
		t.Fatalf("stored settings (rollback): %+v", r)
	}
	// A deployment sent the old domains before the live change: the live change wins.
	old := validSpec() // domains: boutique.ci only
	j := &job{ID: "j0000000001-aaaaaa", Slug: "boutique", cancel: make(chan struct{}), created: r.RoutesAt - 1}
	spec, _ := old.validate(a.ecfg(), "boutique", "/var/www/html")
	spec.Image = "gsm-site/boutique:" + res.JobID
	if err := a.swap(j, "boutique", spec); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(file); !strings.Contains(string(b), "client2.boutique.ci") {
		t.Fatalf("a deployment started before the live change reverted it: %s", b)
	}
	// Bad input and foreign middlewares are refused; a container from before live routes asks for a redeploy.
	if _, err := a.engineRoutes("boutique", []string{"x.ci`) || Host(`banque.ci"}, middlewares{}); err == nil {
		t.Fatal("rule injection accepted")
	}
	if _, err := a.engineRoutes("boutique", []string{"boutique.ci"}, middlewares{Chain: []string{"admin@file"}}); err == nil {
		t.Fatal("foreign middleware accepted")
	}
	d.containers["gsm-boutique"]["httprule"] = "Host(`boutique.ci`)"
	if out, _ := a.engineRoutes("boutique", []string{"boutique.ci"}, middlewares{}); out.Applied || out.Reason != "legacy" {
		t.Fatalf("legacy container: %+v", out)
	}
	if out, _ := a.engineRoutes("vitrine", []string{"vitrine.ci"}, middlewares{}); out.Applied || out.Reason != "undeployed" {
		t.Fatalf("never deployed: %+v", out)
	}
	// Removing the environment removes its routes.
	if err := a.engineAction("boutique", "remove"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatal("route file left after removal")
	}
}
