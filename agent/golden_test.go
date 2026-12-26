package main

import (
	"flag"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// Golden files freeze what the engine generates for a site: container arguments, labels, proxy routes
// and database arguments. Any change shows up as a diff to review, which is how the multi-server
// groundwork (placements, stable database addresses) proves that a one-server site keeps exactly the
// same configuration. Update on purpose only: go test -run Golden -update
var updateGolden = flag.Bool("update", false, "rewrite the golden files")

type goldenSite struct {
	name     string
	cfg      EngineConfig
	spec     runSpec
	rootUser bool
}

func goldenSites() []goldenSite {
	files := EngineConfig{RoutesDir: "/data/proxy/dynamic"}.withDefaults()
	coolify := EngineConfig{ProxyMode: "coolify", CoolifyNetwork: "coolify"}.withDefaults()
	https := middlewares{
		Labels: map[string]string{
			"traefik.http.middlewares.navirack-boutique-https.redirectscheme.scheme":                        "https",
			"traefik.http.middlewares.navirack-boutique-noindex.headers.customresponseheaders.X-Robots-Tag": "noindex, nofollow",
		},
		Chain: []string{"navirack-boutique-noindex", "navirack-boutique-https"},
	}
	return []goldenSite{
		{name: "wordpress", cfg: files, spec: runSpec{Image: "navirack-site/boutique:j1764400000-abcdef", Domains: []string{"boutique.ci", "www.boutique.ci"},
			CPU: 1, MemoryMb: 512, Port: 8080, VolumePath: "/var/www/html", HealthPath: "/", Middlewares: https, RuntimeTag: "navirack/php:8.3.12-apache"}},
		{name: "node-sleeping", cfg: files, spec: runSpec{Image: "navirack-site/boutique:j1764400001-123456", Domains: []string{"api.boutique.ci"},
			CPU: 0.5, MemoryMb: 256, Port: 3000, VolumePath: "/app/data", HealthPath: "/health", SleepAfterMin: 30}},
		{name: "static-no-domain", cfg: files, spec: runSpec{Image: "navirack-site/boutique:j1764400002-abcdef", CPU: 0.25, MemoryMb: 128, Port: 80, VolumePath: "/usr/share/nginx/html", HealthPath: "/"}},
		{name: "dockerfile-root-user", cfg: files, rootUser: true, spec: runSpec{Image: "navirack-site/boutique:j1764400003-abcdef", Domains: []string{"boutique.ci"},
			CPU: 2, MemoryMb: 1024, Port: 8000, VolumePath: "/data", HealthPath: "/"}},
		{name: "coolify-proxy", cfg: coolify, spec: runSpec{Image: "navirack-site/boutique:j1764400004-abcdef", Domains: []string{"boutique.ci"},
			CPU: 1, MemoryMb: 512, Port: 8080, VolumePath: "/var/www/html", HealthPath: "/", Middlewares: https}},
	}
}

func renderGolden(g goldenSite) string {
	var b strings.Builder
	b.WriteString("## docker create\n")
	for _, a := range siteCreateArgs(g.cfg, "boutique", "navirack-boutique-next", g.spec.Image, "navirack_vol_boutique", "/d/env", "/d/labels", g.spec, g.rootUser) {
		b.WriteString(a + "\n")
	}
	b.WriteString("\n## labels\n")
	labels := siteLabels(g.cfg, "boutique", g.spec)
	keys := make([]string, 0, len(labels))
	for k := range labels {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		b.WriteString(k + "=" + labels[k] + "\n")
	}
	b.WriteString("\n## routes\n")
	if r := siteRoutes(g.cfg, "boutique", g.spec, g.spec.Domains...); r != nil {
		b.Write(r)
	} else {
		b.WriteString("(none)\n")
	}
	b.WriteString("\n## build\n")
	name, args := buildArgs(g.cfg, "boutique", g.spec.Image, "/ctx")
	b.WriteString(name + " " + strings.Join(args, " ") + "\n")
	return b.String()
}

func checkGolden(t *testing.T, file, got string) {
	t.Helper()
	path := filepath.Join("testdata", "golden", file)
	if *updateGolden {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(got), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run go test -run Golden -update to create it)", err)
	}
	if string(want) != got {
		t.Errorf("%s changed. If the change is intended, run go test -run Golden -update and review the diff.\n--- want\n%s\n--- got\n%s", path, want, got)
	}
}

func TestGoldenSiteConfiguration(t *testing.T) {
	for _, g := range goldenSites() {
		t.Run(g.name, func(t *testing.T) { checkGolden(t, "site-"+g.name+".txt", renderGolden(g)) })
	}
}

func TestGoldenDatabaseConfiguration(t *testing.T) {
	c := EngineConfig{}.withDefaults()
	for _, kind := range []string{"redis", "postgresql"} {
		t.Run(kind, func(t *testing.T) {
			checkGolden(t, "db-"+kind+".txt", strings.Join(dbRunArgs(c, "boutique", kind, 256, "/d/db.env"), "\n")+"\n")
		})
	}
}
