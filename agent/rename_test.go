package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

// renameDocker simulates a server installed before the rename: containers with their labels, volumes as folders,
// networks with their members. Copies (cp) really run, so the files are checked after the move.
type renameDocker struct {
	mu         sync.Mutex
	root       string
	containers map[string]*fakeCtr
	volumes    map[string]map[string]string // name → labels
	networks   map[string]map[string]bool   // name → members
	netLabels  map[string]map[string]string
	images     map[string]bool
	runSh      string
}

type fakeCtr struct {
	labels   map[string]string
	status   string
	networks map[string]bool
	aliases  []string
}

var labelKeyRe = regexp.MustCompile(`index \.Config\.Labels "([^"]+)"`)

func newRenameDocker(t *testing.T) *renameDocker {
	return &renameDocker{root: t.TempDir(), containers: map[string]*fakeCtr{}, volumes: map[string]map[string]string{},
		networks: map[string]map[string]bool{}, netLabels: map[string]map[string]string{}, images: map[string]bool{}}
}

func (d *renameDocker) vol(name string) string { return filepath.Join(d.root, "volumes", name) }

func (d *renameDocker) addVolume(name string, labels map[string]string, files map[string]string) {
	d.volumes[name] = labels
	os.MkdirAll(d.vol(name), 0o755)
	for f, c := range files {
		os.MkdirAll(filepath.Dir(filepath.Join(d.vol(name), f)), 0o755)
		os.WriteFile(filepath.Join(d.vol(name), f), []byte(c), 0o644)
	}
}

func (d *renameDocker) Run(c Cmd) (Result, error) {
	if c.Name == "cp" {
		out, err := exec.Command("cp", c.Args...).CombinedOutput()
		if err != nil {
			return Result{ExitCode: 1, Stderr: out}, nil
		}
		return Result{}, nil
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if c.Name == "sh" { // proxy/run.sh: starts navirack-proxy
		b, _ := os.ReadFile(c.Args[0])
		d.runSh = string(b)
		d.containers["navirack-proxy"] = &fakeCtr{labels: map[string]string{"navirack.managed": "true", "navirack.role": "proxy"}, status: "running", networks: map[string]bool{"navirack-edge": true}}
		d.networks["navirack-edge"]["navirack-proxy"] = true
		return Result{}, nil
	}
	a := c.Args
	no := Result{ExitCode: 1, Stderr: []byte("No such object")}
	last := a[len(a)-1]
	switch {
	case a[0] == "container" && a[1] == "inspect":
		if _, ok := d.containers[last]; ok {
			return Result{Stdout: []byte(last + "\n")}, nil
		}
		return no, nil
	case a[0] == "inspect":
		ct, ok := d.containers[last]
		if !ok {
			return no, nil
		}
		tpl := a[2]
		switch {
		case strings.Contains(tpl, "IPAddress"):
			return Result{Stdout: []byte("172.30.0.9\n")}, nil
		case strings.Contains(tpl, "HostConfig.Memory"):
			return Result{Stdout: []byte("134217728\n")}, nil
		case strings.Contains(tpl, "State.Status"):
			var f []string
			for _, m := range labelKeyRe.FindAllStringSubmatch(tpl, -1) {
				f = append(f, ct.labels[m[1]])
			}
			return Result{Stdout: []byte(strings.Join(append(f, ct.status, "0"), "|") + "\n")}, nil
		}
		return Result{Stdout: []byte("\n")}, nil
	case a[0] == "image" && a[1] == "inspect":
		if a[3] == "{{.Id}}" {
			if d.images[last] {
				return Result{Stdout: []byte(last + "\n")}, nil
			}
			return no, nil
		}
		return Result{Stdout: []byte("www-data\n")}, nil
	case a[0] == "image" && a[1] == "ls":
		var b strings.Builder
		for img := range d.images {
			if strings.HasPrefix(img, strings.TrimPrefix(a[3], "reference=")+":") {
				b.WriteString(img + "\n")
			}
		}
		return Result{Stdout: []byte(b.String())}, nil
	case a[0] == "tag":
		d.images[a[2]] = true
		return Result{}, nil
	case a[0] == "image" && a[1] == "rm":
		delete(d.images, last)
		return Result{}, nil
	case a[0] == "ps":
		var b strings.Builder
		for _, ct := range d.containers {
			if ct.labels["gsm.managed"] == "true" {
				b.WriteString(ct.labels["gsm.env"] + "\t" + ct.labels["gsm.role"] + "\n")
			}
		}
		return Result{Stdout: []byte(b.String())}, nil
	case a[0] == "volume" && a[1] == "inspect":
		l, ok := d.volumes[last]
		if !ok {
			return no, nil
		}
		switch tpl := a[3]; {
		case strings.Contains(tpl, "Mountpoint"):
			return Result{Stdout: []byte(d.vol(last) + "\n")}, nil
		case strings.Contains(tpl, "Labels"):
			return Result{Stdout: []byte(l[regexp.MustCompile(`"([^"]+)"`).FindStringSubmatch(tpl)[1]] + "\n")}, nil
		}
		return Result{Stdout: []byte(last + "\n")}, nil
	case a[0] == "volume" && a[1] == "create":
		if _, ok := d.volumes[last]; !ok {
			d.addVolume(last, map[string]string{"navirack.managed": "true"}, nil)
		}
		return Result{}, nil
	case a[0] == "volume" && a[1] == "rm":
		delete(d.volumes, last)
		os.RemoveAll(d.vol(last))
		return Result{}, nil
	case a[0] == "network" && a[1] == "inspect":
		m, ok := d.networks[last]
		if !ok {
			return no, nil
		}
		switch tpl := a[3]; {
		case strings.Contains(tpl, "Containers"):
			var n []string
			for k := range m {
				n = append(n, k)
			}
			return Result{Stdout: []byte(strings.Join(n, " ") + "\n")}, nil
		case strings.Contains(tpl, "Labels"):
			return Result{Stdout: []byte(d.netLabels[last][regexp.MustCompile(`"([^"]+)"`).FindStringSubmatch(tpl)[1]] + "\n")}, nil
		}
		return Result{Stdout: []byte(last + "\n")}, nil
	case a[0] == "network" && a[1] == "create":
		d.networks[last] = map[string]bool{}
		d.netLabels[last] = map[string]string{"navirack.managed": "true"}
		return Result{}, nil
	case a[0] == "network" && a[1] == "connect":
		net, ctr := a[len(a)-2], last
		if d.networks[net] == nil || d.containers[ctr] == nil {
			return no, nil
		}
		d.networks[net][ctr] = true
		d.containers[ctr].networks[net] = true
		if a[2] == "--alias" {
			d.containers[ctr].aliases = append(d.containers[ctr].aliases, net+":"+a[3])
		}
		return Result{}, nil
	case a[0] == "network" && a[1] == "disconnect":
		delete(d.networks[a[2]], last)
		if ct := d.containers[last]; ct != nil {
			delete(ct.networks, a[2])
		}
		return Result{}, nil
	case a[0] == "network" && a[1] == "rm":
		if len(d.networks[last]) > 0 {
			return Result{ExitCode: 1, Stderr: []byte("network has active endpoints")}, nil
		}
		delete(d.networks, last)
		return Result{}, nil
	case a[0] == "create" || a[0] == "run":
		ct := &fakeCtr{labels: map[string]string{}, status: "created", networks: map[string]bool{}}
		for i := 0; i < len(a)-1; i++ {
			switch a[i] {
			case "--label":
				k, v, _ := strings.Cut(a[i+1], "=")
				ct.labels[k] = v
			case "--label-file":
				b, _ := os.ReadFile(a[i+1])
				for _, l := range strings.Split(string(b), "\n") {
					if k, v, ok := strings.Cut(l, "="); ok {
						ct.labels[k] = v
					}
				}
			case "--network":
				ct.networks[a[i+1]] = true
			case "--mount":
				src := strings.TrimPrefix(strings.Split(a[i+1], ",")[1], "src=")
				if _, ok := d.volumes[src]; !ok {
					return Result{ExitCode: 1, Stderr: []byte("no volume " + src)}, nil
				}
			}
		}
		if a[0] == "run" {
			ct.status = "running"
		}
		d.containers[a[contains2(a, "--name")+1]] = ct
		return Result{}, nil
	case a[0] == "start":
		d.containers[last].status = "running"
		return Result{}, nil
	case a[0] == "stop":
		if ct := d.containers[last]; ct != nil {
			ct.status = "exited"
		}
		return Result{}, nil
	case a[0] == "rm":
		delete(d.containers, last)
		for _, m := range d.networks {
			delete(m, last)
		}
		return Result{}, nil
	}
	return Result{ExitCode: 1, Stderr: []byte("unexpected docker call " + strings.Join(a, " "))}, nil
}

const legacyTraefik = `# Managed by Navirack (install.sh, navirack proxy). Static configuration of gsm-proxy.
providers:
  docker:
    exposedByDefault: false
    network: gsm-edge
    constraints: "Label(` + "`gsm.managed`,`true`" + `)"
certificatesResolvers:
  gsmle:
    acme:
      storage: /acme/acme.json
`

const legacyRunSh = `#!/bin/sh
if docker inspect gsm-proxy >/dev/null 2>&1; then
  [ "$(docker inspect -f '{{index .Config.Labels "gsm.role"}}' gsm-proxy)" = proxy ] || exit 1
  docker rm -f gsm-proxy >/dev/null
fi
docker run -d --name gsm-proxy --restart unless-stopped \
  --label gsm.managed=true --label gsm.role=proxy --label managed-by=gsm \
  --network "gsm-edge" -p 80:80 -p 443:443 traefik:v3
if docker network inspect navirack >/dev/null 2>&1; then docker network connect navirack gsm-proxy >/dev/null 2>&1 || true; fi
`

// legacyServer: one site (boutique) with its PostgreSQL database, as an agent older than the rename left it.
func legacyServer(t *testing.T) (*Agent, *renameDocker) {
	t.Helper()
	data := t.TempDir()
	d := newRenameDocker(t)
	old := map[string]string{"gsm.managed": "true", "gsm.env": "boutique"}
	d.images["gsm-site/boutique:j1764400001-aaaaaa"], d.images["gsm-site/boutique:j1764300000-bbbbbb"] = true, true
	d.addVolume("gsm_vol_boutique", old, map[string]string{"index.php": "<?php echo 'boutique';", "wp-content/uploads/a.jpg": "jpeg"})
	d.addVolume("gsmdb_postgresql_boutique", old, map[string]string{"PG_VERSION": "17", "base/1/1259": "pages"})
	d.addVolume("gsm_home_boutique", nil, map[string]string{".zsh_history": "ls"})
	d.networks["gsm-edge"] = map[string]bool{"gsm-proxy": true, "gsm-boutique": true}
	d.netLabels["gsm-edge"] = map[string]string{"gsm.managed": "true"}
	d.networks["gsm_net_boutique"] = map[string]bool{"gsm-boutique": true, "gsmdb-postgresql-boutique": true}
	d.netLabels["gsm_net_boutique"] = map[string]string{"gsm.managed": "true"}
	d.containers["gsm-proxy"] = &fakeCtr{labels: map[string]string{"gsm.managed": "true", "gsm.role": "proxy"}, status: "running", networks: map[string]bool{"gsm-edge": true}}
	d.containers["navirack-mariadb"] = &fakeCtr{labels: map[string]string{}, status: "running", networks: map[string]bool{"navirack": true}}
	d.containers["gsm-boutique"] = &fakeCtr{labels: map[string]string{"gsm.managed": "true", "gsm.env": "boutique", "gsm.role": "site"}, status: "running",
		networks: map[string]bool{"gsm-edge": true, "gsm_net_boutique": true}}
	d.containers["gsmdb-postgresql-boutique"] = &fakeCtr{labels: map[string]string{"gsm.managed": "true", "gsm.env": "boutique", "gsm.role": "db"}, status: "running",
		networks: map[string]bool{"gsm_net_boutique": true}}

	eng := filepath.Join(data, "engine", "boutique")
	os.MkdirAll(eng, 0o700)
	spec := runSpec{Image: "gsm-site/boutique:j1764400001-aaaaaa", Domains: []string{"boutique.ci"}, CPU: 1, MemoryMb: 512, Port: 8080, VolumePath: "/var/www/html",
		HealthPath: "/", Middlewares: middlewares{Chain: []string{"gsm-waf@file", "gsm-boutique-auth"},
			Labels: map[string]string{"traefik.http.middlewares.gsm-boutique-auth.basicauth.users": "awa:$2a$10$x"}}}
	b, _ := json.Marshal(spec)
	os.WriteFile(filepath.Join(eng, "spec.json"), b, 0o600)
	os.WriteFile(filepath.Join(eng, "env"), []byte("DATABASE_URL=postgres://app:pw@gsmdb-postgresql-boutique:5432/app\n"), 0o600)
	os.WriteFile(filepath.Join(eng, "db-postgresql.env"), []byte("POSTGRES_PASSWORD=pw\n"), 0o600)

	proxy := filepath.Join(data, "proxy")
	os.MkdirAll(filepath.Join(proxy, "dynamic"), 0o700)
	os.MkdirAll(filepath.Join(proxy, "acme"), 0o700)
	os.WriteFile(filepath.Join(proxy, "traefik.yml"), []byte(legacyTraefik), 0o644)
	os.WriteFile(filepath.Join(proxy, "run.sh"), []byte(legacyRunSh), 0o700)
	os.WriteFile(filepath.Join(proxy, "acme", "acme.json"), []byte(`{"gsmle": {"Account": {}, "Certificates": [{"domain": {"main": "boutique.ci"}}]}}`), 0o600)
	os.WriteFile(filepath.Join(proxy, "dynamic", "gsm-waf.yaml"), []byte("http:\n  middlewares:\n    gsm-waf:\n      plugin: {}\n"), 0o600)
	os.WriteFile(filepath.Join(proxy, "dynamic", "site-boutique.yml"), []byte("http:\n  routers:\n    \"gsm-boutique-https\":\n      \"middlewares\": [\"gsm-waf@file\"]\n      \"service\": \"gsm-boutique@docker\"\n      \"tls\":\n        \"certResolver\": \"gsmle\"\n"), 0o600)
	os.WriteFile(filepath.Join(proxy, "dynamic", "navirack-panel.yml"), []byte("      tls:\n        certResolver: gsmle\n"), 0o600)
	os.WriteFile(filepath.Join(data, "agent.env"), []byte("AGENT_PROXY_MODE=navirack\nAGENT_EDGE_NETWORK=gsm-edge\n"), 0o600)

	cfg := &Config{Token: strings.Repeat("x", 32), DataDir: data, VolumePattern: "navirack_vol_{slug}", ContainerLabel: "navirack.env", MariaDB: "navirack-mariadb",
		Engine: EngineConfig{ProxyMode: "navirack", EdgeNetwork: "gsm-edge"}}
	a := &Agent{cfg: cfg, run: d}
	a.renames().rsync = func() bool { return false }
	a.engine().probe = func(url, host string) (int, error) { return 200, nil }
	a.engine().sleep = func(time.Duration) {}
	return a, d
}

func read(t *testing.T, f string) string {
	t.Helper()
	b, err := os.ReadFile(f)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestRenameMovesALegacyServerWithoutLosingAnything(t *testing.T) {
	a, d := legacyServer(t)
	data := a.cfg.DataDir
	// A call about the site before the proxy has moved is refused: nothing runs under a half-moved name.
	if _, err := a.dispatch("engineStatus", json.RawMessage(`{"envSlug":"boutique"}`)); err == nil || !strings.Contains(err.Error(), "former names") {
		t.Fatalf("call before the move: %v", err)
	}
	if err := a.renameAll(); err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"gsm-proxy", "gsm-boutique", "gsmdb-postgresql-boutique"} {
		if d.containers[n] != nil {
			t.Fatalf("%s still there", n)
		}
	}
	site, db := d.containers["navirack-boutique"], d.containers["navirackdb-postgresql-boutique"]
	if site == nil || site.status != "running" || site.labels["navirack.managed"] != "true" || site.labels["navirack.env"] != "boutique" ||
		!site.networks["navirack-edge"] || !site.networks["navirack_net_boutique"] {
		t.Fatalf("site: %+v", site)
	}
	if site.labels["traefik.http.services.navirack-boutique.loadbalancer.server.port"] != "8080" {
		t.Fatalf("labels: %v", site.labels)
	}
	if len(d.images) != 2 || !d.images["navirack-site/boutique:j1764400001-aaaaaa"] || !d.images["navirack-site/boutique:j1764300000-bbbbbb"] {
		t.Fatalf("images: %v", d.images)
	}
	if db == nil || db.status != "running" || db.labels["navirack.db"] != "postgresql" {
		t.Fatalf("db: %+v", db)
	}
	for vol, f := range map[string]string{"navirack_vol_boutique": "wp-content/uploads/a.jpg", "navirackdb_postgresql_boutique": "base/1/1259", "navirack_home_boutique": ".zsh_history"} {
		if _, err := os.Stat(filepath.Join(d.vol(vol), f)); err != nil {
			t.Fatalf("%s: %v", vol, err)
		}
	}
	for _, v := range []string{"gsm_vol_boutique", "gsmdb_postgresql_boutique", "gsm_home_boutique"} {
		if _, ok := d.volumes[v]; ok {
			t.Fatalf("former volume %s kept", v)
		}
	}
	if _, ok := d.networks["gsm-edge"]; ok {
		t.Fatal("gsm-edge kept")
	}
	if _, ok := d.networks["gsm_net_boutique"]; ok {
		t.Fatal("gsm_net_boutique kept")
	}
	if p := d.containers["navirack-proxy"]; p == nil || !p.networks["navirack-edge"] {
		t.Fatalf("proxy: %+v", p)
	}
	if !strings.Contains(strings.Join(d.containers["navirack-mariadb"].aliases, ","), "navirack-edge:mariadb") {
		t.Fatalf("mariadb aliases: %v", d.containers["navirack-mariadb"].aliases)
	}
	eng := filepath.Join(data, "engine", "boutique")
	if env := read(t, filepath.Join(eng, "env")); !strings.Contains(env, "@navirackdb-postgresql-boutique:5432") {
		t.Fatalf("env: %s", env)
	}
	var spec runSpec
	json.Unmarshal([]byte(read(t, filepath.Join(eng, "spec.json"))), &spec)
	if spec.Image != "navirack-site/boutique:j1764400001-aaaaaa" {
		t.Fatalf("image: %s", spec.Image)
	}
	if strings.Join(spec.Middlewares.Chain, ",") != "navirack-waf@file,navirack-boutique-auth" ||
		spec.Middlewares.Labels["traefik.http.middlewares.navirack-boutique-auth.basicauth.users"] == "" {
		t.Fatalf("middlewares: %+v", spec.Middlewares)
	}
	proxy := filepath.Join(data, "proxy")
	route := read(t, filepath.Join(proxy, "dynamic", "site-boutique.yml"))
	if !strings.Contains(route, `"service": "navirack-boutique@docker"`) || !strings.Contains(route, `"navirack-waf@file"`) || !strings.Contains(route, "navirackle") {
		t.Fatalf("route: %s", route)
	}
	static := read(t, filepath.Join(proxy, "traefik.yml"))
	if !strings.Contains(static, "constraints: \"Label(`navirack.managed`,`true`)\"\n") || !strings.Contains(static, "network: navirack-edge") || !strings.Contains(static, "\n  navirackle:\n") {
		t.Fatalf("traefik.yml: %s", static)
	}
	if acme := read(t, filepath.Join(proxy, "acme", "acme.json")); !strings.Contains(acme, `"navirackle":`) || !strings.Contains(acme, "boutique.ci") {
		t.Fatalf("acme: %s", acme)
	}
	if !strings.Contains(read(t, filepath.Join(proxy, "dynamic", "navirack-panel.yml")), "certResolver: navirackle") {
		t.Fatal("panel route keeps the former resolver")
	}
	if waf := read(t, filepath.Join(proxy, "dynamic", "navirack-waf.yaml")); !strings.Contains(waf, "navirack-waf:") {
		t.Fatalf("waf: %s", waf)
	}
	if _, err := os.Stat(filepath.Join(proxy, "dynamic", "gsm-waf.yaml")); err == nil {
		t.Fatal("former firewall file kept")
	}
	if strings.Contains(d.runSh, "gsm") || !strings.Contains(d.runSh, "--name navirack-proxy") || !strings.Contains(d.runSh, `--network "navirack-edge"`) {
		t.Fatalf("run.sh: %s", d.runSh)
	}
	if env := read(t, filepath.Join(data, "agent.env")); !strings.Contains(env, "AGENT_EDGE_NETWORK=navirack-edge\n") {
		t.Fatalf("agent.env: %s", env)
	}
	if st := read(t, filepath.Join(data, "engine", "rename-status.json")); !strings.Contains(st, `"pending":[]`) {
		t.Fatalf("status: %s", st)
	}
	if c := a.ecfg(); c.EdgeNetwork != "navirack-edge" || c.CertResolver != "navirackle" {
		t.Fatalf("engine settings: %+v", c)
	}
	// Calls about the site now go through as usual.
	if _, err := a.dispatch("engineStatus", json.RawMessage(`{"envSlug":"boutique"}`)); err != nil {
		t.Fatal(err)
	}
}

func TestRenameKeepsTheFormerSiteWhenTheNewOneDoesNotAnswer(t *testing.T) {
	a, d := legacyServer(t)
	a.engine().probe = func(url, host string) (int, error) { return 502, nil }
	a.cfg.Engine.HealthTimeout = time.Millisecond
	if err := a.renameAll(); err == nil {
		t.Fatal("move should fail")
	}
	if d.containers["navirack-boutique"] != nil || d.containers["navirackdb-postgresql-boutique"] != nil {
		t.Fatal("new containers left behind")
	}
	if s, db := d.containers["gsm-boutique"], d.containers["gsmdb-postgresql-boutique"]; s == nil || s.status != "running" || db == nil || db.status != "running" {
		t.Fatalf("former site not running again: %+v %+v", s, db)
	}
	for _, v := range []string{"gsm_vol_boutique", "gsmdb_postgresql_boutique"} {
		if _, err := os.Stat(filepath.Join(d.vol(v), map[string]string{"gsm_vol_boutique": "index.php", "gsmdb_postgresql_boutique": "PG_VERSION"}[v])); err != nil {
			t.Fatalf("%s touched: %v", v, err)
		}
	}
	eng := filepath.Join(a.cfg.DataDir, "engine", "boutique")
	if env := read(t, filepath.Join(eng, "env")); !strings.Contains(env, "@gsmdb-postgresql-boutique:") {
		t.Fatalf("env not restored: %s", env)
	}
	if route := read(t, filepath.Join(a.cfg.DataDir, "proxy", "dynamic", "site-boutique.yml")); !strings.Contains(route, "gsm-boutique@docker") {
		t.Fatalf("route switched: %s", route)
	}
	// The proxy accepts both labels while the site waits for another attempt; the former network stays.
	if static := read(t, filepath.Join(a.cfg.DataDir, "proxy", "traefik.yml")); !strings.Contains(static, transitionConstraint()) {
		t.Fatalf("traefik.yml: %s", static)
	}
	if !d.containers["navirack-proxy"].networks["gsm-edge"] {
		t.Fatal("proxy left the former network while a site still uses it")
	}
	if st := read(t, filepath.Join(a.cfg.DataDir, "engine", "rename-status.json")); !strings.Contains(st, `"boutique"`) {
		t.Fatalf("status: %s", st)
	}
	if _, err := a.dispatch("engineStatus", json.RawMessage(`{"envSlug":"boutique"}`)); err == nil {
		t.Fatal("call about a site that did not move")
	}
	// Next attempt, the site answers: it moves.
	a.engine().probe = func(url, host string) (int, error) { return 200, nil }
	if err := a.renameAll(); err != nil {
		t.Fatal(err)
	}
	if d.containers["navirack-boutique"] == nil || d.containers["gsm-boutique"] != nil {
		t.Fatal("second attempt")
	}
}

func TestRenameMiddlewares(t *testing.T) {
	m := renameMiddlewares("shop", middlewares{Chain: []string{"gsm-waf@file", "gsm-shop-ip", "gsm-other-ip"},
		Labels: map[string]string{"traefik.http.middlewares.gsm-shop-ip.ipallowlist.sourcerange": "1.2.3.4"}})
	if strings.Join(m.Chain, ",") != "navirack-waf@file,navirack-shop-ip,gsm-other-ip" || m.Labels["traefik.http.middlewares.navirack-shop-ip.ipallowlist.sourcerange"] != "1.2.3.4" {
		t.Fatalf("%+v", m)
	}
}
