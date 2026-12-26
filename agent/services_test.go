package main

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func validSvc() svcSpec {
	return svcSpec{
		Containers: []svcContainer{
			{Name: "db", Image: "postgres:17-alpine", Env: map[string]string{"POSTGRES_PASSWORD": "TopSecretValue123"}, Volumes: []svcVolume{{Name: "pgdata", Path: "/var/lib/postgresql/data"}}, MemoryMb: 256},
			{Name: "app", Image: "ghcr.io/umami-software/umami:postgresql-v2.15.1", Env: map[string]string{"DATABASE_URL": "postgres://app:TopSecretValue123@db:5432/app"}},
		},
		Web:         &svcWeb{Container: "app", Port: 3000, Domains: []string{"stats.boutique.ci"}},
		Connections: []svcConnection{{EnvSlug: "boutique", Container: "app", Alias: "umami"}},
	}
}

func TestSvcValidationRefusesEscapes(t *testing.T) {
	c := EngineConfig{}.withDefaults()
	s := validSvc()
	if err := s.validate(c); err != nil {
		t.Fatal(err)
	}
	if s.Containers[1].MemoryMb != 256 || s.Containers[1].CPU != 1 {
		t.Fatalf("defaults %+v", s.Containers[1])
	}
	bad := []func(s *svcSpec){
		func(s *svcSpec) { s.Containers[0].Image = "postgres:17; rm -rf /" },
		func(s *svcSpec) { s.Containers[0].Image = "../etc" },
		func(s *svcSpec) { s.Containers[0].Name = "DB" },
		func(s *svcSpec) { s.Containers[1].Name = "db" },
		func(s *svcSpec) { s.Containers[0].Volumes[0].Path = "/" },
		func(s *svcSpec) { s.Containers[0].Volumes[0].Path = "relative/path" },
		func(s *svcSpec) { s.Containers[0].Volumes[0].Path = "/data/../etc" },
		func(s *svcSpec) { s.Containers[0].Volumes[0].Path = "/data,readonly" },
		func(s *svcSpec) { s.Containers[0].Volumes[0].Name = "/var/run/docker.sock" },
		func(s *svcSpec) { s.Containers[0].Env["BAD KEY"] = "x" },
		func(s *svcSpec) { s.Containers[0].Env["MULTI"] = "a\nLD_PRELOAD=/x" },
		func(s *svcSpec) { s.Containers[0].MemoryMb = 1 },
		func(s *svcSpec) { s.Web.Container = "ghost" },
		func(s *svcSpec) { s.Web.Port = 0 },
		func(s *svcSpec) { s.Web.Domains = []string{"*.boutique.ci"} },
		func(s *svcSpec) { s.Web.Domains = []string{"bad domain"} },
		func(s *svcSpec) { s.Connections[0].EnvSlug = "../x" },
		func(s *svcSpec) { s.Connections[0].Alias = "Bad Alias" },
		func(s *svcSpec) { s.Containers = nil },
	}
	for i, f := range bad {
		s := validSvc()
		f(&s)
		if err := s.validate(c); err == nil {
			t.Errorf("case %d accepted", i)
		}
	}
}

func TestSvcRunArgsAreConfined(t *testing.T) {
	s := validSvc()
	_ = s.validate(EngineConfig{}.withDefaults())
	args := strings.Join(svcRunArgs(EngineConfig{}, "svc-umami-ab12cd", s.Containers[0], "/x/db.env", "/x/db.labels", true), " ")
	for _, want := range []string{"--name naviracksvc-svc-umami-ab12cd-db", "--network navirack_svc_svc-umami-ab12cd", "--network-alias db",
		"--mount type=volume,src=naviracksvc_svc-umami-ab12cd_pgdata,dst=/var/lib/postgresql/data", "--cap-drop ALL", "--cap-add NET_BIND_SERVICE",
		"no-new-privileges", "--memory 256m", "--env-file /x/db.env"} {
		if !strings.Contains(args, want) {
			t.Errorf("missing %q in %s", want, args)
		}
	}
	for _, never := range []string{"-p ", "--publish", "--privileged", "docker.sock", "type=bind", "TopSecretValue123", "--network host"} {
		if strings.Contains(args, never) {
			t.Errorf("found %q in %s", never, args)
		}
	}
}

func TestSvcCapsForPlainUserImages(t *testing.T) {
	plain := strings.Join(svcCapArgs(false), " ")
	if plain != "--cap-drop ALL --cap-add NET_BIND_SERVICE --security-opt no-new-privileges" {
		t.Fatalf("plain user caps: %s", plain)
	}
	root := strings.Join(svcCapArgs(true), " ")
	for _, want := range []string{"--cap-add NET_BIND_SERVICE", "--cap-add SETUID", "--cap-add CHOWN"} {
		if !strings.Contains(root, want) {
			t.Errorf("missing %q in %s", want, root)
		}
	}
	if strings.Count(root, "NET_BIND_SERVICE") != 1 {
		t.Errorf("NET_BIND_SERVICE twice: %s", root)
	}
}

func TestSvcLabelsRouteOnlyTheWebContainer(t *testing.T) {
	c := EngineConfig{}.withDefaults()
	s := validSvc()
	app := svcLabels(c, "svc-umami-ab12cd", s.Containers[1], s.Web)
	if app["traefik.enable"] != "true" || app["traefik.http.routers.naviracksvc-svc-umami-ab12cd-https.rule"] != "Host(`stats.boutique.ci`)" ||
		app["traefik.http.services.naviracksvc-svc-umami-ab12cd.loadbalancer.server.port"] != "3000" ||
		app["traefik.http.routers.naviracksvc-svc-umami-ab12cd-https.tls.certresolver"] != "navirackle" || app["navirack.svc"] != "svc-umami-ab12cd" {
		t.Fatalf("web labels %v", app)
	}
	db := svcLabels(c, "svc-umami-ab12cd", s.Containers[0], s.Web)
	if db["traefik.enable"] != "false" || db["navirack.svc-container"] != "db" {
		t.Fatalf("db labels %v", db)
	}
}

// svcDocker simulates the Docker commands of a service apply.
type svcDocker struct {
	mu         sync.Mutex
	containers map[string]map[string]string
	connected  []string
	// imageLabels: labels every image carries, as JSON.
	imageLabels string
}

func orNull(s string) string {
	if s == "" {
		return "null"
	}
	return s
}

func (d *svcDocker) handle(c Cmd) (Result, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	a := c.Args
	switch {
	case a[0] == "pull", a[0] == "volume", a[0] == "ps":
		if a[0] == "volume" && a[1] == "inspect" && strings.Contains(strings.Join(a, " "), "Labels") {
			return Result{Stdout: []byte("svc-umami-ab12cd\n")}, true
		}
		return Result{}, true
	case a[0] == "network":
		if a[1] == "inspect" && strings.Contains(strings.Join(a, " "), "navirack.env") {
			return Result{Stdout: []byte(strings.TrimPrefix(a[len(a)-1], "navirack_net_") + "\n")}, true
		}
		if a[1] == "inspect" && strings.Contains(strings.Join(a, " "), "navirack.svc") {
			return Result{Stdout: []byte("svc-umami-ab12cd\n")}, true
		}
		if a[1] == "connect" {
			d.connected = append(d.connected, strings.Join(a[2:], " "))
		}
		return Result{}, true
	case a[0] == "image" && a[1] == "inspect" && strings.Contains(a[3], "Labels"):
		return Result{Stdout: []byte(orNull(d.imageLabels) + "\n")}, true
	case a[0] == "image" && a[1] == "inspect":
		return Result{Stdout: []byte("\n")}, true
	case a[0] == "inspect":
		ct, ok := d.containers[a[3]]
		if !ok {
			return Result{ExitCode: 1}, true
		}
		return Result{Stdout: []byte(ct["managed"] + "|" + ct["svc"] + "|" + ct["status"] + "|0\n")}, true
	case a[0] == "run":
		lf := a[contains2(a, "--label-file")+1]
		b, _ := os.ReadFile(lf)
		labels := map[string]string{}
		for _, l := range strings.Split(string(b), "\n") {
			if k, v, ok := strings.Cut(l, "="); ok {
				labels[k] = v
			}
		}
		d.containers[a[contains2(a, "--name")+1]] = map[string]string{"managed": labels["navirack.managed"], "svc": labels["navirack.svc"], "status": "running"}
		return Result{Stdout: []byte("cid\n")}, true
	case a[0] == "rm":
		delete(d.containers, a[len(a)-1])
		return Result{}, true
	}
	return Result{}, false
}

func TestSvcApplyStartsConnectsAndKeepsSecretsOff(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	d := &svcDocker{containers: map[string]map[string]string{}}
	fr.docker = d.handle
	a.engine().sleep = func(time.Duration) {}
	res, err := a.engineSvcApply("svc-umami-ab12cd", validSvc())
	if err != nil {
		t.Fatal(err)
	}
	v := waitJob(t, a, "svc-umami-ab12cd", res.JobID)
	if v.Status != "succeeded" {
		t.Fatalf("%s: %v", v.Status, v.Logs)
	}
	if len(d.containers) != 2 {
		t.Fatalf("containers %v", d.containers)
	}
	joined := strings.Join(d.connected, "\n")
	if !strings.Contains(joined, "navirack-edge naviracksvc-svc-umami-ab12cd-app") || !strings.Contains(joined, "--alias umami navirack_net_boutique naviracksvc-svc-umami-ab12cd-app") {
		t.Fatalf("connections %v", d.connected)
	}
	for _, c := range fr.calls {
		if strings.Contains(strings.Join(c.Args, " "), "TopSecretValue123") {
			t.Fatalf("secret on the command line: %v", c.Args)
		}
	}
	f := filepath.Join(a.cfg.DataDir, "services", "svc-umami-ab12cd", "db.env")
	if st, err := os.Stat(f); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatal(st, err)
	}
}

// An image that carries routing labels could take the address of another customer's site: nothing is started.
func TestSvcApplyRefusesImagesWithRoutes(t *testing.T) {
	for _, l := range []string{`{"Traefik.http.routers.x.rule":"Host(` + "`victime.ci`" + `)"}`, `{"traefik.enable":"true"}`, `{"caddy":"victime.ci"}`} {
		a, fr, _ := newTestAgent(t)
		d := &svcDocker{containers: map[string]map[string]string{}, imageLabels: l}
		fr.docker = d.handle
		a.engine().sleep = func(time.Duration) {}
		res, err := a.engineSvcApply("svc-umami-ab12cd", validSvc())
		if err != nil {
			t.Fatal(err)
		}
		v := waitJob(t, a, "svc-umami-ab12cd", res.JobID)
		if v.Status != "failed" || !strings.Contains(strings.Join(v.Logs, "\n"), "étiquette de routage") || len(d.containers) != 0 {
			t.Fatalf("%s accepted: %s %v %v", l, v.Status, v.Logs, d.containers)
		}
	}
}

func TestSvcApplyRefusesForeignContainers(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	d := &svcDocker{containers: map[string]map[string]string{"naviracksvc-svc-umami-ab12cd-db": {"managed": "", "svc": "", "status": "running"}}}
	fr.docker = d.handle
	if _, err := a.engineSvcApply("svc-umami-ab12cd", validSvc()); err == nil || !strings.Contains(err.Error(), "isolation") {
		t.Fatalf("foreign container: %v", err)
	}
	if _, err := a.engineSvcApply("boutique", validSvc()); err == nil {
		t.Fatal("a site slug is not a service slug")
	}
}
