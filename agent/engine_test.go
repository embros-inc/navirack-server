package main

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestSiteLabelsNativeProxy(t *testing.T) {
	c := EngineConfig{}.withDefaults()
	r := runSpec{Domains: []string{"boutique.ci", "www.boutique.ci", "boutique.localhost"}, Port: 8080,
		Middlewares: middlewares{Labels: map[string]string{"traefik.http.middlewares.navirack-boutique-https.redirectscheme.scheme": "https"},
			Chain: []string{"navirack-waf@file", "navirack-boutique-https", "navirack-boutique-hsts"}}}
	l := siteLabels(c, "boutique", r)
	want := map[string]string{
		"navirack.managed": "true", "navirack.env": "boutique", "navirack.role": "site", "traefik.enable": "true",
		"traefik.docker.network": "navirack-edge",
		"traefik.http.services.navirack-boutique.loadbalancer.server.port":       "8080",
		"traefik.http.routers.navirack-boutique-http.rule":                       "Host(`boutique.ci`) || Host(`www.boutique.ci`) || Host(`boutique.localhost`)",
		"traefik.http.routers.navirack-boutique-http.entrypoints":                "web",
		"traefik.http.routers.navirack-boutique-http.middlewares":                "navirack-waf@file,navirack-boutique-https,navirack-boutique-hsts,navirack-boutique-retry",
		"traefik.http.routers.navirack-boutique-https.rule":                      "Host(`boutique.ci`) || Host(`www.boutique.ci`)",
		"traefik.http.routers.navirack-boutique-https.entrypoints":               "websecure",
		"traefik.http.routers.navirack-boutique-https.tls":                       "true",
		"traefik.http.routers.navirack-boutique-https.tls.certresolver":          "navirackle",
		"traefik.http.routers.navirack-boutique-https.middlewares":               "navirack-waf@file,navirack-boutique-hsts,navirack-boutique-retry",
		"traefik.http.middlewares.navirack-boutique-https.redirectscheme.scheme": "https",
	}
	for k, v := range want {
		if l[k] != v {
			t.Errorf("%s = %q, want %q", k, l[k], v)
		}
	}
}

func TestSiteLabelsInterconnectAndNoDomain(t *testing.T) {
	c := EngineConfig{ProxyMode: "coolify"}.withDefaults()
	l := siteLabels(c, "vitrine", runSpec{Domains: []string{"vitrine.ci"}, Port: 3000})
	if l["traefik.docker.network"] != "coolify" || l["traefik.http.routers.navirack-vitrine-https.entrypoints"] != "https" ||
		l["traefik.http.routers.navirack-vitrine-http.entrypoints"] != "http" || l["traefik.http.routers.navirack-vitrine-https.tls.certresolver"] != "letsencrypt" {
		t.Fatalf("interconnection labels: %v", l)
	}
	if l["coolify.managed"] != "false" {
		t.Fatal("next to Coolify a site container says it is not Coolify's (its image label would say otherwise)")
	}
	if l["traefik.http.routers.navirack-vitrine-http.middlewares"] != "navirack-vitrine-retry" {
		t.Fatal("no chain: the deployment retry alone")
	}
	if n := extraNetworks(c); len(n) != 2 || n[0] != "navirack-edge" || n[1] != "coolify" {
		t.Fatalf("networks %v", n)
	}
	l = siteLabels(EngineConfig{}.withDefaults(), "vitrine", runSpec{Port: 3000})
	if l["traefik.enable"] != "false" || l["traefik.http.routers.navirack-vitrine-http.rule"] != "" {
		t.Fatalf("no domain: not routed: %v", l)
	}
}

func validSpec() engineSpec {
	return engineSpec{Dockerfile: "FROM php:8.3-apache\nUSER www-data\n", Env: map[string]string{"DB_PASSWORD": "S3cret-value-xyz", "PORT": "8080"},
		Domains: []string{"boutique.ci"}, CPU: 1, MemoryMb: 512, Port: 8080, VolumePath: "/var/www/html", HealthPath: "/",
		Files: []engineFile{{Path: "/usr/local/etc/php/conf.d/99-navirack.ini", Content: "memory_limit = 256M\n"}, {Path: "navirack/nginx.conf", Content: "server {}\n"}}}
}

func TestSpecValidationRefusesInjection(t *testing.T) {
	if _, err := (func() *engineSpec { s := validSpec(); return &s })().validate(EngineConfig{}.withDefaults(), "boutique", "/var/www/html"); err != nil {
		t.Fatal(err)
	}
	cases := map[string]func(s *engineSpec){
		"router injected through a middleware label": func(s *engineSpec) {
			s.Middlewares.Labels = map[string]string{"traefik.http.routers.evil.rule": "Host(`banque.ci`)"}
		},
		"another environment's middleware": func(s *engineSpec) {
			s.Middlewares.Labels = map[string]string{"traefik.http.middlewares.navirack-autre-auth.basicauth.users": "x"}
		},
		"foreign chain item":  func(s *engineSpec) { s.Middlewares.Chain = []string{"admin-auth@file"} },
		"invalid domain":      func(s *engineSpec) { s.Domains = []string{"boutique.ci`) || Host(`banque.ci"} },
		"invalid env key":     func(s *engineSpec) { s.Env = map[string]string{"BAD KEY": "x"} },
		"multi-line value":    func(s *engineSpec) { s.Env = map[string]string{"K": "a\nOTHER=b"} },
		"git option":          func(s *engineSpec) { s.Git = &gitSource{Repo: "--upload-pack=touch /tmp/x", Ref: "main"} },
		"git ref option":      func(s *engineSpec) { s.Git = &gitSource{Repo: "https://github.com/a/b.git", Ref: "--output=/x"} },
		"file escaping":       func(s *engineSpec) { s.Files = []engineFile{{Path: "../../etc/cron.d/x", Content: "x"}} },
		"volume on root":      func(s *engineSpec) { s.VolumePath = "/" },
		"volume traversal":    func(s *engineSpec) { s.VolumePath = "/var/../etc" },
		"empty Dockerfile":    func(s *engineSpec) { s.Dockerfile = " " },
		"memory out of range": func(s *engineSpec) { s.MemoryMb = 10 },
	}
	for name, mut := range cases {
		s := validSpec()
		mut(&s)
		if _, err := s.validate(EngineConfig{}.withDefaults(), "boutique", "/var/www/html"); err == nil {
			t.Errorf("%s: should be refused", name)
		}
	}
}

func TestSiteCreateArgsAreConfined(t *testing.T) {
	c := EngineConfig{}.withDefaults()
	r := runSpec{CPU: 0.5, MemoryMb: 512, Port: 8080, VolumePath: "/var/www/html"}
	args := strings.Join(siteCreateArgs(c, "boutique", "navirack-boutique-next", "navirack-site/boutique:j1764400000-abcdef", "navirack_vol_boutique", "/d/env", "/d/labels", r, false), " ")
	for _, want := range []string{"--name navirack-boutique-next", "--env-file /d/env", "--label-file /d/labels", "--restart unless-stopped",
		"--cpu-period 500000 --cpu-quota 250000", "--memory 512m", "--memory-swap 512m", "--pids-limit 512", "--cap-drop ALL", "--security-opt no-new-privileges",
		"--mount type=volume,src=navirack_vol_boutique,dst=/var/www/html", "--network navirack_net_boutique", "--log-opt max-size=10m"} {
		if !strings.Contains(args, want) {
			t.Errorf("missing %q in %s", want, args)
		}
	}
	for _, never := range []string{"--privileged", "docker.sock", " -p ", "--publish", "--cap-add", "--network host", "--pid "} {
		if strings.Contains(args, never) {
			t.Errorf("%q must not appear: %s", never, args)
		}
	}
	root := strings.Join(siteCreateArgs(c, "s", "n", "i", "v", "e", "l", r, true), " ")
	if !strings.Contains(root, "--cap-drop ALL --cap-add CHOWN") || strings.Contains(root, "SYS_ADMIN") || strings.Contains(root, "NET_RAW") {
		t.Fatalf("root image capabilities: %s", root)
	}
}

func TestBuildAndGitArgs(t *testing.T) {
	name, args := buildArgs(EngineConfig{}.withDefaults(), "boutique", "navirack-site/boutique:j1", "/ctx")
	if name != "docker" || args[0] != "build" || !contains(args, "--label") || args[len(args)-1] != "/ctx" || !contains(args, "/ctx/Dockerfile.navirack") {
		t.Fatalf("%v", args)
	}
	_, args = buildArgs(EngineConfig{Builder: "navirack-builder"}.withDefaults(), "boutique", "navirack-site/boutique:j1", "/ctx")
	if strings.Join(args[:5], " ") != "buildx build --builder navirack-builder --load" {
		t.Fatalf("%v", args)
	}
	if contains(args, "coolify.managed=true") {
		t.Fatalf("no Coolify label without Coolify: %v", args)
	}
	_, args = buildArgs(EngineConfig{ProxyMode: "coolify"}.withDefaults(), "boutique", "navirack-site/boutique:j1", "/ctx")
	if !contains(args, "coolify.managed=true") || args[len(args)-1] != "/ctx" {
		t.Fatalf("next to Coolify the image is kept from its nightly cleanup: %v", args)
	}
	hard := gitHTTPSHardening("https://token@github.com/a/b.git", []net.IP{net.ParseIP("140.82.114.4")})
	g := gitFetchArgs("/ctx", "https://token@github.com/a/b.git", "v1.2", hard)
	if strings.Join(g[1], " ") != "-C /ctx -c protocol.file.allow=never -c http.followRedirects=false -c http.curloptResolve=github.com:443:140.82.114.4 fetch -q --depth 1 -- https://token@github.com/a/b.git v1.2" {
		t.Fatalf("%v", g[1])
	}
	if ssh := gitHTTPSHardening("git@github.com:a/b.git", nil); strings.Join(ssh, " ") != "-c http.followRedirects=false" {
		t.Fatalf("%v", ssh)
	}
}

func TestDbRunArgsKeepThePasswordOff(t *testing.T) {
	c := EngineConfig{}.withDefaults()
	for _, kind := range []string{"redis", "postgresql"} {
		args := strings.Join(dbRunArgs(c, "boutique", kind, 128, "/d/db.env"), " ")
		for _, want := range []string{"--name navirackdb-" + kind + "-boutique", "--label navirack.managed=true", "--label navirack.role=db", "--env-file /d/db.env",
			"--network navirack_net_boutique", "--network-alias navirackdb-" + kind + "-boutique", "--memory 128m", "--cap-drop ALL", "no-new-privileges"} {
			if !strings.Contains(args, want) {
				t.Errorf("%s: missing %q in %s", kind, want, args)
			}
		}
		if strings.Contains(args, " -p ") || strings.Contains(args, "--privileged") || strings.Contains(args, "requirepass ") && !strings.Contains(args, "$REDIS_PASSWORD") {
			t.Errorf("%s: %s", kind, args)
		}
	}
}

func TestPickContainer(t *testing.T) {
	out := "s1\tnavirack-boutique-sftp\t\tawa\nd1\tnavirackdb-redis-boutique\tdb\t\nn1\tnavirack-boutique-next\tsite\t\nm1\tnavirack-boutique\tsite\t\n"
	if id := pickContainer(out, "boutique"); id != "m1" {
		t.Fatalf("native container expected, got %s", id)
	}
	if id := pickContainer("s1\tx\t\tawa\nc1\tabc-uuid-123\t\t\n", "boutique"); id != "c1" {
		t.Fatalf("Coolify-created container expected, got %s", id)
	}
	if id := pickContainer("n1\tnavirack-boutique-next\tsite\t\n", "boutique"); id != "n1" {
		t.Fatalf("next container as a last resort, got %s", id)
	}
	if id := pickContainer("abc123\n", "boutique"); id != "abc123" {
		t.Fatalf("plain id, got %s", id)
	}
	if id := pickContainer("d1\tnavirackdb-postgresql-boutique\tdb\t\n", "boutique"); id != "" {
		t.Fatalf("a database is never the site: %s", id)
	}
}

func TestImagesToPrune(t *testing.T) {
	tags := []string{"j1764400001-aaaaaa", "j1764400005-bbbbbb", "j1764400003-cccccc", "j1764400004-dddddd", "latest"}
	got := imagesToPrune(tags, "navirack-site/x:j1764400001-aaaaaa", 2)
	if strings.Join(got, ",") != "j1764400003-cccccc" {
		t.Fatalf("keeps the 2 latest and the image in use: %v", got)
	}
}

// fakeDocker simulates the containers of one server for the deployment flow.
type fakeDocker struct {
	mu         sync.Mutex
	containers map[string]map[string]string // name -> fields (managed, env, status)
	images     []string
	healthy    bool
	// imageLabels: labels every image carries, as JSON.
	imageLabels string
	// releaseExit: exit code of `docker start -a` (the release command); execs: commands run with `docker exec`.
	releaseExit int
	execs       []string
}

func (d *fakeDocker) handle(c Cmd) (Result, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	a := c.Args
	ok := Result{}
	switch {
	case a[0] == "inspect" && strings.Contains(a[2], "navirack.managed"):
		ct, found := d.containers[a[3]]
		if !found {
			return Result{ExitCode: 1, Stderr: []byte("No such object")}, true
		}
		return Result{Stdout: []byte(ct["managed"] + "|" + ct["env"] + "|" + ct["status"] + "|0\n")}, true
	case a[0] == "inspect" && strings.Contains(a[2], "traefik.http.routers."):
		ct, found := d.containers[a[3]]
		if !found {
			return Result{ExitCode: 1, Stderr: []byte("No such object")}, true
		}
		return Result{Stdout: []byte(ct["httprule"] + "\n")}, true
	case a[0] == "inspect" && strings.Contains(a[2], "IPAddress"):
		return Result{Stdout: []byte("172.30.0.5\n")}, true
	case a[0] == "network" || a[0] == "volume":
		if a[1] == "inspect" && strings.Contains(strings.Join(a, " "), "Labels") {
			return Result{Stdout: []byte("true\n")}, true
		}
		return ok, true
	case a[0] == "build":
		d.images = append(d.images, a[contains2(a, "-t")+1])
		if c.Stdout != nil {
			c.Stdout.Write([]byte("#1 [internal] load build definition\n#2 DONE 0.1s\n"))
		}
		return ok, true
	case a[0] == "image" && a[1] == "inspect" && strings.Contains(a[3], "Labels"):
		if d.imageLabels == "" {
			return Result{Stdout: []byte("null\n")}, true
		}
		return Result{Stdout: []byte(d.imageLabels + "\n")}, true
	case a[0] == "image" && a[1] == "inspect":
		return Result{Stdout: []byte("www-data\n")}, true
	case a[0] == "create":
		labels := map[string]string{}
		lf := a[contains2(a, "--label-file")+1]
		b, _ := os.ReadFile(lf)
		for _, l := range strings.Split(string(b), "\n") {
			if k, v, ok := strings.Cut(l, "="); ok {
				labels[k] = v
			}
		}
		d.containers[a[contains2(a, "--name")+1]] = map[string]string{"managed": labels["navirack.managed"], "env": labels["navirack.env"], "status": "created",
			"httprule": labels["traefik.http.routers.navirack-"+labels["navirack.env"]+"-http.rule"]}
		return ok, true
	case a[0] == "start" && a[1] == "-a":
		if c.Stdout != nil {
			c.Stdout.Write([]byte("Migrating: 2026_12_19_create_orders\n"))
		}
		d.containers[a[2]]["status"] = "exited"
		return Result{ExitCode: d.releaseExit}, true
	case a[0] == "start":
		d.containers[a[1]]["status"] = "running"
		return ok, true
	case a[0] == "exec" && contains(a, "sh"):
		d.execs = append(d.execs, a[1]+": "+a[len(a)-1])
		return ok, true
	case a[0] == "stop":
		d.containers[a[len(a)-1]]["status"] = "exited"
		return ok, true
	case a[0] == "rm":
		delete(d.containers, a[len(a)-1])
		return ok, true
	case a[0] == "rename":
		d.containers[a[2]] = d.containers[a[1]]
		delete(d.containers, a[1])
		return ok, true
	case a[0] == "logs":
		return Result{Stdout: []byte("fatal: cannot bind\n")}, true
	case a[0] == "image" && a[1] == "ls":
		var tags []string
		for _, im := range d.images {
			tags = append(tags, im[strings.LastIndex(im, ":")+1:])
		}
		return Result{Stdout: []byte(strings.Join(tags, "\n") + "\n")}, true
	case a[0] == "image" && a[1] == "rm":
		return ok, true
	case a[0] == "ps":
		return ok, true
	}
	return Result{}, false
}

func contains2(a []string, s string) int {
	for i, x := range a {
		if x == s {
			return i
		}
	}
	return -1
}

func waitJob(t *testing.T, a *Agent, slug, id string) jobView {
	t.Helper()
	for i := 0; i < 500; i++ {
		v, err := a.engineJob(slug, id)
		if err != nil {
			t.Fatal(err)
		}
		if v.Status != "queued" && v.Status != "running" {
			return v
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("job did not finish")
	return jobView{}
}

func TestDeploySwapsAndKeepsSecretsOffTheCommandLine(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	d := &fakeDocker{containers: map[string]map[string]string{
		"navirack-boutique": {"managed": "true", "env": "boutique", "status": "running"}, // previous version
	}, images: []string{"navirack-site/boutique:j1764400001-aaaaaa", "navirack-site/boutique:j1764400002-aaaaaa", "navirack-site/boutique:j1764400003-aaaaaa"}}
	fr.docker = d.handle
	a.engine().probe = func(url, host string) (int, error) { return 200, nil }
	a.engine().sleep = func(time.Duration) {}
	res, err := a.engineDeploy("boutique", validSpec())
	if err != nil {
		t.Fatal(err)
	}
	v := waitJob(t, a, "boutique", res.JobID)
	if v.Status != "succeeded" {
		t.Fatalf("%s: %v", v.Status, v.Logs)
	}
	if !strings.Contains(strings.Join(v.Logs, "\n"), "load build definition") || !strings.Contains(strings.Join(v.Logs, "\n"), "Bascule du trafic terminée") {
		t.Fatalf("logs: %v", v.Logs)
	}
	if ct := d.containers["navirack-boutique"]; ct == nil || ct["status"] != "running" || d.containers["navirack-boutique-next"] != nil {
		t.Fatalf("after swap: %v", d.containers)
	}
	var built bool
	for _, c := range fr.calls {
		joined := c.Name + " " + strings.Join(c.Args, " ")
		if strings.Contains(joined, "S3cret-value-xyz") {
			t.Fatalf("secret on a command line: %s", joined)
		}
		if c.Name == "docker" && c.Args[0] == "build" {
			built = true
			if !c.Background {
				t.Fatal("docker build must run in the low-priority background class")
			}
		}
	}
	if !built {
		t.Fatal("no build")
	}
	envFile := filepath.Join(a.cfg.DataDir, "engine", "boutique", "env")
	st, err := os.Stat(envFile)
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("env file: %v %v", st, err)
	}
	if b, _ := os.ReadFile(envFile); !strings.Contains(string(b), "DB_PASSWORD=S3cret-value-xyz\n") {
		t.Fatalf("env file content: %s", b)
	}
	if b, _ := os.ReadFile(filepath.Join(a.cfg.DataDir, "engine", "boutique", "labels")); !strings.Contains(string(b), "navirack.managed=true\n") {
		t.Fatalf("labels: %s", b)
	}
	var pruned []string
	for _, c := range fr.calls {
		if c.Name == "docker" && len(c.Args) > 2 && c.Args[0] == "image" && c.Args[1] == "rm" {
			pruned = append(pruned, c.Args[2])
		}
	}
	if len(pruned) != 1 || pruned[0] != "navirack-site/boutique:j1764400001-aaaaaa" {
		t.Fatalf("pruned %v", pruned)
	}

	// Rollback to a kept image: same settings, no build.
	before := len(fr.calls)
	rb, err := a.engineRollback("boutique", "navirack-site/boutique:j1764400003-aaaaaa")
	if err != nil {
		t.Fatal(err)
	}
	if v := waitJob(t, a, "boutique", rb.JobID); v.Status != "succeeded" || v.Image != "navirack-site/boutique:j1764400003-aaaaaa" {
		t.Fatalf("rollback: %+v", v)
	}
	for _, c := range fr.calls[before:] {
		if c.Name == "docker" && c.Args[0] == "build" {
			t.Fatal("a rollback does not build")
		}
	}
	if _, err := a.engineRollback("boutique", "navirack/php:8.3.12-apache"); err == nil {
		t.Fatal("an image not built by the engine is refused")
	}
}

func TestFailedHealthKeepsThePreviousVersion(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	d := &fakeDocker{containers: map[string]map[string]string{"navirack-boutique": {"managed": "true", "env": "boutique", "status": "running"}}}
	fr.docker = d.handle
	a.cfg.Engine.HealthTimeout = time.Millisecond
	a.engine().probe = func(url, host string) (int, error) { return 502, nil }
	a.engine().sleep = func(time.Duration) { time.Sleep(2 * time.Millisecond) }
	res, err := a.engineDeploy("boutique", validSpec())
	if err != nil {
		t.Fatal(err)
	}
	v := waitJob(t, a, "boutique", res.JobID)
	if v.Status != "failed" || !strings.Contains(strings.Join(v.Logs, "\n"), "contrôle de santé") {
		t.Fatalf("%s %v", v.Status, v.Logs)
	}
	if d.containers["navirack-boutique-next"] != nil || d.containers["navirack-boutique"]["status"] != "running" {
		t.Fatalf("previous version must stay online: %v", d.containers)
	}
}

// A project's own Dockerfile may carry any LABEL: Traefik would obey them (another customer's domain, the panel's).
func TestImageLabelsCannotTakeADomain(t *testing.T) {
	for labels, ok := range map[string]bool{
		`{"traefik.http.routers.z.rule":"Host(` + "`victim.ci`" + `)","traefik.http.routers.z.priority":"2000000000"}`: false,
		`{"Traefik.HTTP.Routers.z.Rule":"x"}`:                 false,
		`{"navirack.env":"victim","navirack.managed":"true"}`: false,
		`{"gsm.env":"victim","gsm.role":"site"}`:              false,
		`{"navirack.role":"site"}`:                            false,
		`{"gsm.env":"boutique","gsm.managed":"true"}`:         true,
		`{"coolify.applicationId":"3"}`:                       false,
		`{"caddy_0":"victime.ci"}`:                            false,
		`{"navirack.env":"boutique","navirack.managed":"true","coolify.managed":"true","org.opencontainers.image.source":"x","traefiker":"x"}`: true,
	} {
		a, fr, _ := newTestAgent(t)
		d := &fakeDocker{imageLabels: labels, containers: map[string]map[string]string{"navirack-boutique": {"managed": "true", "env": "boutique", "status": "running"}}}
		fr.docker = d.handle
		a.engine().probe = func(url, host string) (int, error) { return 200, nil }
		a.engine().sleep = func(time.Duration) {}
		res, err := a.engineDeploy("boutique", validSpec())
		if err != nil {
			t.Fatal(err)
		}
		v := waitJob(t, a, "boutique", res.JobID)
		if (v.Status == "succeeded") != ok {
			t.Fatalf("%s: %s %v", labels, v.Status, v.Logs)
		}
		if !ok && (d.containers["navirack-boutique-next"] != nil || d.containers["navirack-boutique"]["status"] != "running" || !strings.Contains(strings.Join(v.Logs, "\n"), "réservées")) {
			t.Fatalf("%s: the previous version must stay online, and the reason be said: %v %v", labels, d.containers, v.Logs)
		}
	}
}

func TestIsolationRefusesForeignContainers(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	d := &fakeDocker{containers: map[string]map[string]string{
		"navirack-boutique":         {"managed": "", "env": "", "status": "running"}, // same name, not created by Navirack
		"navirackdb-redis-boutique": {"managed": "true", "env": "autre", "status": "running"},
	}}
	fr.docker = d.handle
	for _, act := range []string{"start", "stop", "restart", "remove"} {
		if err := a.engineAction("boutique", act); err == nil || !strings.Contains(err.Error(), "isolation") {
			t.Errorf("%s: %v", act, err)
		}
	}
	if _, err := a.engineDeploy("boutique", validSpec()); err == nil {
		t.Error("deploy over a foreign container must be refused")
	}
	if s, _ := a.engineStatus("boutique"); s != "unknown" {
		t.Errorf("status of a foreign container: %s", s)
	}
	if _, err := a.engineDbCreate("boutique", "redis", "AbcdefGhijklmnop1234", 128); err == nil {
		t.Error("a database container of another environment must be refused")
	}
	if err := a.engineDbRemove("boutique", "redis"); err == nil {
		t.Error("removing a database of another environment must be refused")
	}
	for _, c := range fr.calls {
		if c.Name == "docker" && (c.Args[0] == "stop" || c.Args[0] == "rm" || c.Args[0] == "start" || c.Args[0] == "restart") {
			t.Fatalf("touched a foreign container: %v", c.Args)
		}
	}
}

func TestDbCreateWritesAPrivateEnvFile(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	d := &fakeDocker{containers: map[string]map[string]string{}}
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "run" {
			return Result{Stdout: []byte("cid\n")}, true
		}
		return d.handle(c)
	}
	r, err := a.engineDbCreate("boutique", "postgresql", "AbcdefGhijklmnop1234", 256)
	if err != nil || r.Host != "navirackdb-postgresql-boutique" || r.Ref != r.Host {
		t.Fatal(r, err)
	}
	f := filepath.Join(a.cfg.DataDir, "engine", "boutique", "db-postgresql.env")
	if st, err := os.Stat(f); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatal(st, err)
	}
	for _, c := range fr.calls {
		if strings.Contains(strings.Join(c.Args, " "), "AbcdefGhijklmnop1234") {
			t.Fatalf("password on the command line: %v", c.Args)
		}
	}
	if _, err := a.engineDbCreate("boutique", "redis", "short", 128); err == nil {
		t.Fatal("weak password refused")
	}
}

func TestJobLogKeepsTailWhenTruncated(t *testing.T) {
	j := &job{Status: "running"}
	total := maxJobLines + maxTailLines + 50
	for i := 0; i < total; i++ {
		j.log("ligne %d", i)
	}
	if v := j.view(); len(v.Logs) != maxJobLines+1 {
		t.Fatalf("while running: %d lines, want head + marker (%d)", len(v.Logs), maxJobLines+1)
	}
	j.mu.Lock()
	j.Status = "failed"
	j.flushTailLocked()
	j.mu.Unlock()
	logs := j.view().Logs
	if last := logs[len(logs)-1]; last != fmt.Sprintf("ligne %d", total-1) {
		t.Fatalf("last line = %q, want the end of the build", last)
	}
	if want := maxJobLines + 1 + 1 + maxTailLines; len(logs) != want {
		t.Fatalf("%d lines, want %d", len(logs), want)
	}
}

func TestProjectDockerfile(t *testing.T) {
	for _, bad := range []string{"", "/etc/passwd", "../Dockerfile", "a/../../b", "Dockerfile.navirack", "a//b", "-f", "a b"} {
		if _, err := projectDockerfilePath(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
	for _, good := range []string{"Dockerfile", "docker/Dockerfile.prod", "api/Dockerfile"} {
		if _, err := projectDockerfilePath(good); err != nil {
			t.Errorf("%q refused: %v", good, err)
		}
	}
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "docker"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dir, "Dockerfile"), []byte("FROM alpine\n"), 0o644)
	if df, err := readProjectDockerfile(dir, "Dockerfile"); err != nil || df != "FROM alpine\n" {
		t.Fatalf("read: %q %v", df, err)
	}
	// A link (to a file outside the repository, or through a linked folder) is refused.
	outside := filepath.Join(t.TempDir(), "secret")
	_ = os.WriteFile(outside, []byte("FROM evil\n"), 0o644)
	_ = os.Symlink(outside, filepath.Join(dir, "Linked"))
	if _, err := readProjectDockerfile(dir, "Linked"); err == nil {
		t.Fatal("symlink accepted")
	}
	_ = os.Symlink(filepath.Dir(outside), filepath.Join(dir, "out"))
	if _, err := readProjectDockerfile(dir, "out/secret"); err == nil {
		t.Fatal("linked folder accepted")
	}
	if _, err := readProjectDockerfile(dir, "missing/Dockerfile"); err == nil {
		t.Fatal("missing file accepted")
	}
	s := engineSpec{ProjectDockerfile: "Dockerfile", Port: 8080, CPU: 1, MemoryMb: 256}
	if _, err := s.validate(EngineConfig{}.withDefaults(), "app", ""); err == nil || !strings.Contains(err.Error(), "git") {
		t.Fatalf("project Dockerfile without git: %v", err)
	}
}

func TestGitDeployKeyValidation(t *testing.T) {
	base := func() engineSpec {
		s := validSpec()
		s.Git = &gitSource{Repo: "git@github.com:a/b.git", Ref: "main",
			SSHKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----", KnownHosts: "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"}
		return s
	}
	if s := base(); true {
		if _, err := s.validate(EngineConfig{}.withDefaults(), "boutique", "/var/www/html"); err != nil {
			t.Fatalf("valid deploy key refused: %v", err)
		}
	}
	cases := map[string]func(s *engineSpec){
		"https with key":     func(s *engineSpec) { s.Git.Repo = "https://github.com/a/b.git" },
		"not an ssh key":     func(s *engineSpec) { s.Git.SSHKey = "-----BEGIN RSA PRIVATE KEY-----\nx" },
		"no known hosts":     func(s *engineSpec) { s.Git.KnownHosts = " " },
		"control characters": func(s *engineSpec) { s.Git.KnownHosts = "github.com ssh-ed25519 AAAA\r\x00" },
	}
	for name, mutate := range cases {
		s := base()
		mutate(&s)
		if _, err := s.validate(EngineConfig{}.withDefaults(), "boutique", "/var/www/html"); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestGitSSHEnvWritesPrivateFilesAndCleansUp(t *testing.T) {
	env, cleanup, err := gitSSHEnv(&gitSource{Repo: "git@github.com:a/b.git", Ref: "main", SSHKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----", KnownHosts: "github.com ssh-ed25519 AAAA"})
	if err != nil {
		t.Fatal(err)
	}
	var cmd string
	for _, e := range env {
		if strings.HasPrefix(e, "GIT_SSH_COMMAND=") {
			cmd = e
		}
	}
	if !strings.Contains(cmd, "StrictHostKeyChecking=yes") || !strings.Contains(cmd, "IdentitiesOnly=yes") {
		t.Fatalf("ssh command: %q", cmd)
	}
	key := strings.Fields(strings.SplitN(cmd, "-i ", 2)[1])[0]
	st, err := os.Stat(key)
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("key file: %v %v", st, err)
	}
	cleanup()
	if _, err := os.Stat(key); !os.IsNotExist(err) {
		t.Fatal("key left on disk")
	}
	// Without a key: no prompt, and an ssh address still connects only through the guarded dialer.
	if env, _, _ := gitSSHEnv(&gitSource{Repo: "https://x/y", Ref: "main"}); len(env) != 3 || !strings.Contains(env[2], "ProxyCommand=") || !strings.Contains(env[2], " git-dial %h %p") {
		t.Fatalf("https env: %v", env)
	}
}

func TestReleaseCommandRunsBeforeTrafficMovesAndStopsAFailedDeploy(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	d := &fakeDocker{containers: map[string]map[string]string{
		"navirack-boutique": {"managed": "true", "env": "boutique", "status": "running"},
	}}
	fr.docker = d.handle
	a.engine().probe = func(url, host string) (int, error) { return 200, nil }
	a.engine().sleep = func(time.Duration) {}
	spec := validSpec()
	spec.ReleaseCommand = "php artisan migrate --force"
	spec.PostDeployCommand = "php artisan cache:clear"
	res, err := a.engineDeploy("boutique", spec)
	if err != nil {
		t.Fatal(err)
	}
	v := waitJob(t, a, "boutique", res.JobID)
	logs := strings.Join(v.Logs, "\n")
	if v.Status != "succeeded" || !strings.Contains(logs, "Migrating: 2026_12_19_create_orders") {
		t.Fatalf("%s: %v", v.Status, v.Logs)
	}
	var release []string
	for _, c := range fr.calls {
		if c.Name == "docker" && c.Args[0] == "create" && contains(c.Args, "navirack-boutique-release") {
			release = c.Args
		}
	}
	if release == nil || contains(release, "--label-file") || contains(release, "--network-alias") || !contains(release, "no-new-privileges") || release[len(release)-1] != "php artisan migrate --force" {
		t.Fatalf("release container: %v", release)
	}
	if d.containers["navirack-boutique-release"] != nil {
		t.Fatal("release container left behind")
	}
	if len(d.execs) != 1 || d.execs[0] != "navirack-boutique: php artisan cache:clear" {
		t.Fatalf("post-deploy: %v", d.execs)
	}
	if b, _ := os.ReadFile(filepath.Join(a.cfg.DataDir, "engine", "boutique", "spec.json")); strings.Contains(string(b), "migrate") {
		t.Fatalf("deploy commands kept in spec.json: %s", b)
	}

	// A failing release command: the deployment fails, the running version is untouched.
	d.releaseExit = 1
	d.execs = nil
	res, err = a.engineDeploy("boutique", spec)
	if err != nil {
		t.Fatal(err)
	}
	if v := waitJob(t, a, "boutique", res.JobID); v.Status != "failed" || !strings.Contains(strings.Join(v.Logs, "\n"), "la version en ligne reste en place") {
		t.Fatalf("%s: %v", v.Status, v.Logs)
	}
	if ct := d.containers["navirack-boutique"]; ct == nil || ct["status"] != "running" || d.containers["navirack-boutique-next"] != nil || len(d.execs) != 0 {
		t.Fatalf("after failed release: %v %v", d.containers, d.execs)
	}
}

func TestDeployCommandsAreChecked(t *testing.T) {
	s := validSpec()
	s.ReleaseCommand = "echo a\r\nrm -rf /"
	if _, err := s.validate(EngineConfig{}.withDefaults(), "boutique", "/var/www/html"); err == nil {
		t.Fatal("carriage return accepted")
	}
	s.ReleaseCommand = strings.Repeat("x", maxDeployCommand+1)
	if _, err := s.validate(EngineConfig{}.withDefaults(), "boutique", "/var/www/html"); err == nil {
		t.Fatal("too long accepted")
	}
}
