package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestMaintenanceRoutes(t *testing.T) {
	c := EngineConfig{RoutesDir: t.TempDir()}.withDefaults()
	r := runSpec{Domains: []string{"boutique.ci", "www.boutique.ci"}, Port: 8080, Middlewares: middlewares{
		Labels:      map[string]string{"traefik.http.middlewares.navirack-boutique-https.redirectscheme.scheme": "https"},
		Chain:       []string{"navirack-boutique-https"},
		Maintenance: &maintenanceSpec{Allow: []string{"203.0.113.7", "2001:db8::/32"}},
	}}
	y := string(siteRoutes(c, "boutique", r))
	for _, want := range []string{
		`"navirack-boutique-maintenance-http":`, `"navirack-boutique-maintenance-https":`,
		"(Host(`boutique.ci`) || Host(`www.boutique.ci`)) && !(ClientIP(`203.0.113.7`) || ((ClientIP(`173.245.48.0/20`) ||", "ClientIP(`2c0f:f248::/32`)) && Header(`Cf-Connecting-Ip`, `203.0.113.7`)) || ClientIP(`2001:db8::/32`))",
		`"priority": "90000"`, `"service": "navirack-boutique-maintenance"`,
		`"middlewares": ["navirack-boutique-https","navirack-boutique-maintenance-path"]`,
		`"path": "/m/boutique"`, `{"url":"http://navirack-maintenance:8080"}`,
	} {
		if !strings.Contains(y, want) {
			t.Errorf("missing %s in\n%s", want, y)
		}
	}
	// The site's own routers are still there for the allowed addresses.
	if !strings.Contains(y, `"navirack-boutique-https":`) || !strings.Contains(y, `"service": "navirack-boutique@docker"`) {
		t.Fatal("site routers must stay")
	}
	r.Middlewares.Maintenance = nil
	if strings.Contains(string(siteRoutes(c, "boutique", r)), "maintenance") {
		t.Fatal("no maintenance: no maintenance router")
	}
}

func TestCheckMaintenance(t *testing.T) {
	for _, m := range []*maintenanceSpec{
		{Allow: []string{"not-an-ip"}}, {Allow: []string{"1.2.3.4`) || Host(`x"}}, {Title: strings.Repeat("x", 121)},
		{Message: "a\x00b"}, {Lang: "fr\"><script>"},
	} {
		if _, err := checkMaintenance(m); err == nil {
			t.Fatalf("%+v must be refused", m)
		}
	}
	m, err := checkMaintenance(&maintenanceSpec{Message: " Retour à 14 h.\nMerci ", Allow: []string{" 10.0.0.0/8 "}})
	if err != nil || m.Lang != "fr" || m.Allow[0] != "10.0.0.0/8" || m.Message != "Retour à 14 h.\nMerci" {
		t.Fatalf("%+v %v", m, err)
	}
}

func TestMaintenancePageEscapes(t *testing.T) {
	p := string(maintenancePage(&maintenanceSpec{Title: "<script>alert(1)</script>", Message: "Ligne 1\nLigne 2\n\n<b>gras</b>", Lang: "fr"}))
	if strings.Contains(p, "<script>alert") || strings.Contains(p, "<b>gras") {
		t.Fatal("page must escape every text")
	}
	if !strings.Contains(p, "Ligne 1<br>Ligne 2") || !strings.Contains(p, `<meta name="robots" content="noindex">`) {
		t.Fatal(p)
	}
	if !strings.Contains(string(maintenancePage(&maintenanceSpec{Lang: "fr"})), "Site en maintenance") {
		t.Fatal("default title")
	}
}

func TestSyncMaintenanceStartsAndStopsThePageServer(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	grace := maintenanceGrace
	maintenanceGrace = 0
	t.Cleanup(func() { maintenanceGrace = grace })
	running := false
	fr.docker = func(c Cmd) (Result, bool) {
		switch {
		case c.Args[0] == "inspect" && contains(c.Args, maintenanceContainer):
			if running {
				return Result{Stdout: []byte("true||running|0\n")}, true
			}
			return Result{ExitCode: 1}, true
		case c.Args[0] == "run" && contains(c.Args, maintenanceContainer):
			for _, want := range []string{"--read-only", "--cap-drop"} {
				if !contains(c.Args, want) {
					t.Errorf("page server must run with %s", want)
				}
			}
			running = true
			return Result{}, true
		case c.Args[0] == "rm" && contains(c.Args, maintenanceContainer):
			running = false
			return Result{}, true
		}
		return Result{}, false
	}
	if err := a.syncMaintenance("boutique", &maintenanceSpec{Title: "Bientôt", Lang: "fr"}); err != nil {
		t.Fatal(err)
	}
	if !running {
		t.Fatal("page server not started")
	}
	b, err := os.ReadFile(filepath.Join(a.maintenanceDir(), "pages", "boutique.html"))
	if err != nil || !strings.Contains(string(b), "Bientôt") {
		t.Fatal("page not written")
	}
	conf, _ := os.ReadFile(filepath.Join(a.maintenanceDir(), "default.conf"))
	if !strings.Contains(string(conf), "return 503") || !strings.Contains(string(conf), "Retry-After") {
		t.Fatal(string(conf))
	}
	if err := a.syncMaintenance("vitrine", &maintenanceSpec{Lang: "fr"}); err != nil {
		t.Fatal(err)
	}
	if err := a.syncMaintenance("boutique", nil); err != nil || !running {
		t.Fatal("another site is still in maintenance: the server stays")
	}
	// The proxy still sends visitors to the page for a moment, and a site back in maintenance meanwhile keeps it.
	page := filepath.Join(a.maintenanceDir(), "pages", "vitrine.html")
	maintenanceGrace = time.Hour
	if err := a.syncMaintenance("vitrine", nil); err != nil || !running {
		t.Fatal("the page server must stay until the proxy has its new routes")
	}
	maintenanceGrace = 0
	if a.endMaintenance(page, time.Unix(1, 0)); !running {
		t.Fatal("the page was written again: it stays")
	}
	if err := a.syncMaintenance("vitrine", nil); err != nil || running {
		t.Fatal("last site out of maintenance: the server is removed")
	}
}
