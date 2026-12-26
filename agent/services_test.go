package main

import (
	"net/netip"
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
	args := strings.Join(svcRunArgs(EngineConfig{DNS: []string{"9.9.9.9"}}, "svc-umami-ab12cd", s.Containers[0], "/x/db.env", "/x/db.labels", true), " ")
	for _, want := range []string{"--name naviracksvc-svc-umami-ab12cd-db", "--network navirack_svc_svc-umami-ab12cd", "--network-alias db",
		"--mount type=volume,src=naviracksvc_svc-umami-ab12cd_pgdata,dst=/var/lib/postgresql/data", "--cap-drop ALL", "--cap-add NET_BIND_SERVICE",
		"no-new-privileges", "--memory 256m", "--dns 9.9.9.9", "--env-file /x/db.env"} {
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
	networks   []string          // arguments of each network creation
	mounts     []string          // arguments of each run
	labels     map[string]string // image -> labels, as docker prints them
	volumes    string            // the folders every image declares, as docker prints them
	pulling    chan struct{}     // when set, a download lasts until it is cancelled
	removed    []string
	fail       string // commands starting with this fail, as when Docker is slow or a volume is in use
	noNetwork  bool   // the site was never deployed: its network does not exist until created
}

func (d *svcDocker) handle(c Cmd) (Result, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	a := c.Args
	if d.fail != "" && strings.HasPrefix(strings.Join(a, " "), d.fail) {
		return Result{ExitCode: 1, Stderr: []byte("refused")}, true
	}
	if site := a[len(a)-1]; d.noNetwork && strings.HasPrefix(site, "navirack_net_") {
		if a[1] == "inspect" {
			return Result{ExitCode: 1}, true
		}
		d.noNetwork = a[1] != "create"
	}
	switch {
	case a[0] == "pull" && d.pulling != nil:
		d.mu.Unlock()
		close(d.pulling)
		<-c.Cancel
		d.mu.Lock()
		return Result{ExitCode: 1}, true
	case a[0] == "image" && a[1] == "rm", a[0] == "volume" && a[1] == "rm", a[0] == "network" && a[1] == "rm":
		d.removed = append(d.removed, a[0]+" "+a[2])
		return Result{}, true
	case a[0] == "volume" && a[1] == "ls":
		return Result{Stdout: []byte("vol1\n")}, true
	case a[0] == "ps":
		names := []string{}
		for n := range d.containers {
			names = append(names, n)
		}
		return Result{Stdout: []byte(strings.Join(names, "\n"))}, true
	case a[0] == "inspect" && strings.Contains(a[2], "Config.Image"):
		return Result{Stdout: []byte("postgres:17-alpine\n")}, true
	case a[0] == "image" && strings.Contains(a[3], "Labels"):
		if l := d.labels[a[4]]; l != "" {
			return Result{Stdout: []byte(l)}, true
		}
		return Result{Stdout: []byte("null\n")}, true
	case a[0] == "image" && strings.Contains(a[3], "Volumes"):
		return Result{Stdout: []byte(d.volumes + "\n")}, true
	case a[0] == "network" && a[1] == "create":
		d.networks = append(d.networks, strings.Join(a, " "))
		return Result{}, true
	case a[0] == "pull", a[0] == "volume":
		if a[0] == "volume" && a[1] == "inspect" && strings.Contains(strings.Join(a, " "), "Labels") {
			return Result{Stdout: []byte("svc-umami-ab12cd\n")}, true
		}
		return Result{}, true
	case a[0] == "network" && a[1] == "ls" && contains2(a, "--filter") > 0:
		return Result{Stdout: []byte("net1\n")}, true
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
	case a[0] == "image" && a[1] == "inspect":
		return Result{Stdout: []byte("\n")}, true
	case a[0] == "inspect":
		ct, ok := d.containers[a[3]]
		if !ok {
			return Result{ExitCode: 1}, true
		}
		return Result{Stdout: []byte(ct["managed"] + "|" + ct["svc"] + "|" + ct["status"] + "|0\n")}, true
	case a[0] == "run":
		d.mounts = append(d.mounts, strings.Join(a, " "))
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

// An image's LABEL lines are the container's labels too: one of them could claim the panel's own address.
func TestSvcRefusesImagesThatRouteThemselves(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	d := &svcDocker{containers: map[string]map[string]string{}, labels: map[string]string{"postgres:17-alpine": `{"Traefik.http.routers.x.rule":"Host(` + "`panel`" + `)","maintainer":"x"}`}}
	fr.docker = d.handle
	res, err := a.engineSvcApply("svc-umami-ab12cd", validSvc())
	if err != nil {
		t.Fatal(err)
	}
	v := waitJob(t, a, "svc-umami-ab12cd", res.JobID)
	if v.Status != "failed" || !strings.Contains(strings.Join(v.Logs, "\n"), "Traefik.http.routers.x.rule") || len(d.containers) != 0 {
		t.Fatalf("%s %v %v", v.Status, v.Logs, d.containers)
	}
	if l := svcLabels(EngineConfig{}.withDefaults(), "svc-x", validSvc().Containers[0], nil); l["com.docker.compose.project"] != "" {
		t.Fatal(l)
	}
}

func TestSvcKeepsTheFoldersTheImageDeclares(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	d := &svcDocker{containers: map[string]map[string]string{}, volumes: `{"/var/lib/postgresql/data":{},"/config":{}}`}
	fr.docker = d.handle
	a.engine().sleep = func(time.Duration) {}
	res, _ := a.engineSvcApply("svc-umami-ab12cd", validSvc())
	if v := waitJob(t, a, "svc-umami-ab12cd", res.JobID); v.Status != "succeeded" {
		t.Fatal(v.Logs)
	}
	if strings.Count(d.mounts[0], "dst=/var/lib/postgresql/data") != 1 || !strings.Contains(d.mounts[0], "src=naviracksvc_svc-umami-ab12cd_image-") || !strings.Contains(d.mounts[0], "dst=/config") {
		t.Fatal(d.mounts[0])
	}
}

// Removing a service being installed stops the installation first: nothing it was about to create is left running.
func TestSvcRemovalStopsTheInstallation(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	d := &svcDocker{containers: map[string]map[string]string{}, pulling: make(chan struct{})}
	fr.docker = d.handle
	res, err := a.engineSvcApply("svc-umami-ab12cd", validSvc())
	if err != nil {
		t.Fatal(err)
	}
	<-d.pulling
	// A build of a site does not wait for it.
	built := make(chan struct{})
	a.startJob("boutique", newJobID(), "", func(*job) error { close(built); return nil })
	select {
	case <-built:
	case <-time.After(5 * time.Second):
		t.Fatal("the build waits for the service")
	}
	if err := a.engineSvcAction("svc-umami-ab12cd", "purge"); err != nil {
		t.Fatal(err)
	}
	if len(d.containers) != 0 {
		t.Fatal(d.containers)
	}
	a.engine().mu.Lock()
	j := a.engine().jobs[res.JobID]
	a.engine().mu.Unlock()
	if s := j.view().Status; s != "cancelled" {
		t.Fatal(s)
	}
}

// Whatever could not be removed is said, so that the panel keeps the service and its removal can be tried again.
func TestSvcRemovalSaysWhatStays(t *testing.T) {
	for _, fail := range []string{"ps", "rm", "volume ls", "volume rm", "network rm"} {
		a, fr, _ := newTestAgent(t)
		d := &svcDocker{containers: map[string]map[string]string{"naviracksvc-svc-umami-ab12cd-db": {}}, fail: fail}
		fr.docker = d.handle
		if a.engineSvcAction("svc-umami-ab12cd", "purge") == nil {
			t.Errorf("%s failed without a word", fail)
		}
	}
	a, fr, _ := newTestAgent(t)
	fr.docker = (&svcDocker{containers: map[string]map[string]string{}}).handle
	if a.engineSvcAction("svc-umami-ab12cd", "start") == nil {
		t.Error("a service without containers was started")
	}
}

// A service ready before the first deployment of its site: the network of the site is created, not waited for.
func TestSvcConnectsASiteNotDeployedYet(t *testing.T) {
	apply := func(d *svcDocker) (string, string) {
		a, fr, _ := newTestAgent(t)
		d.containers = map[string]map[string]string{}
		fr.docker = d.handle
		a.engine().sleep = func(time.Duration) {}
		res, err := a.engineSvcApply("svc-umami-ab12cd", validSvc())
		if err != nil {
			t.Fatal(err)
		}
		v := waitJob(t, a, "svc-umami-ab12cd", res.JobID)
		return v.Status, strings.Join(v.Logs, "\n")
	}
	d := &svcDocker{noNetwork: true}
	if s, l := apply(d); s != "succeeded" || !strings.Contains(strings.Join(d.networks, "\n"), "navirack.env=boutique navirack_net_boutique") {
		t.Fatal(s, l, d.networks)
	}
	if s, l := apply(&svcDocker{fail: "network connect --alias"}); s != "failed" || !strings.Contains(l, "boutique") {
		t.Fatal(s, l)
	}
}

func TestFreeSubnet(t *testing.T) {
	pool := netip.MustParsePrefix("10.213.0.0/16")
	used := []netip.Prefix{netip.MustParsePrefix("10.213.0.0/28"), netip.MustParsePrefix("10.213.0.32/28"), netip.MustParsePrefix("172.17.0.0/16")}
	if s := freeSubnet(pool, used); s != "10.213.0.16/28" {
		t.Fatal(s)
	}
	// A VPN over the whole range: Docker chooses.
	r := parseRoutes("Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\t\neth0\t00000000\t0100A8C0\t0003\t0\t0\t0\t00000000\t0\neth0\t0000000A\t0\t1\t0\t0\t0\t000000FF\t0\n")
	if len(r) != 1 || r[0].String() != "10.0.0.0/8" || freeSubnet(pool, r) != "" {
		t.Fatal(r)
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

// A service that opens after a transfer uses the images of its copy, and is checked at once by a Docker that can.
func TestSvcOpensWithTheImagesOfItsCopy(t *testing.T) {
	for _, x := range []struct {
		docker             string
		here, early, pulls bool
	}{{"29.1.0", true, true, false}, {"24.0.7", true, false, false}, {"25.0.0", false, true, true}} {
		a, fr, _ := newTestAgent(t)
		a.engine().sleep = func(time.Duration) {}
		d := &svcDocker{containers: map[string]map[string]string{}, volumes: "{}"}
		var mu sync.Mutex
		var ran, pulled, dropped int
		fr.docker = func(c Cmd) (Result, bool) {
			mu.Lock()
			defer mu.Unlock()
			line := strings.Join(c.Args, " ")
			switch {
			case c.Args[0] == "version":
				return Result{Stdout: []byte(x.docker + "\n")}, true
			case strings.HasPrefix(line, "image inspect -f {{.Id}} ") && !x.here:
				return Result{ExitCode: 1}, true
			case strings.HasPrefix(line, "image rm "):
				dropped++
			case c.Args[0] == "pull":
				pulled++
			case strings.Contains(line, "--health-start-interval 2s"):
				ran++
				c.Args = append([]string{"run"}, c.Args[5:]...)
			}
			return d.handle(c)
		}
		spec := validSvc()
		spec.LocalImages = true
		res, err := a.engineSvcApply("svc-umami-ab12cd", spec)
		if err != nil {
			t.Fatal(err)
		}
		if v := waitJob(t, a, "svc-umami-ab12cd", res.JobID); v.Status != "succeeded" || len(d.containers) != 2 {
			t.Fatalf("%s %q", v.Status, v.Logs)
		}
		if (ran == 2) != x.early || (pulled == 2) != x.pulls || ran%2+pulled%2 != 0 {
			t.Fatalf("%+v: %d started with early checks, %d downloads", x, ran, pulled)
		}
		if err := a.engineSvcAction("svc-umami-ab12cd", "hold"); err != nil || len(d.containers) != 0 || dropped != 0 {
			t.Fatalf("%v %v %d", err, d.containers, dropped)
		}
	}
}
