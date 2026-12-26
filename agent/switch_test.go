package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRoutesLeaveTheContainerBeforeItStops(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	a.cfg.Engine.RoutesDir = t.TempDir()
	d := &fakeDocker{containers: map[string]map[string]string{
		"navirack-boutique": siteCt("old", "running"), "navirack-boutique-next": siteCt("new", "running"),
	}}
	file := filepath.Join(a.cfg.Engine.RoutesDir, "site-boutique.yml")
	waited, atStop := time.Duration(0), ""
	a.engine().sleep = func(w time.Duration) { waited += w }
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "stop" {
			b, _ := os.ReadFile(file)
			atStop = string(b)
			if waited < routesSettle {
				t.Errorf("stopped %v after the routes moved", waited)
			}
		}
		if c.Args[0] == "inspect" && strings.Contains(strings.Join(c.Args, " "), ".IPAddress") {
			return Result{Stdout: []byte("172.19.0.9\n")}, true
		}
		return d.handle(c)
	}
	r := runSpec{Image: "new", Port: 8080, Domains: []string{"boutique.ci"}}
	r.Middlewares.BlockSensitive = true
	if err := a.switchTo("boutique", r); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(atStop, "http://172.19.0.9:8080") || strings.Contains(atStop, "navirack-boutique@docker") {
		t.Fatalf("routes when the former container stops:\n%s", atStop)
	}
	b, _ := os.ReadFile(file)
	if strings.Contains(string(b), switchSuffix) || !strings.Contains(string(b), "navirack-boutique@docker") {
		t.Fatalf("routes after the switch:\n%s", b)
	}
	if waited < 2*routesSettle {
		t.Fatalf("back to the Docker service after %v", waited)
	}
	if d.containers["navirack-boutique"]["image"] != "new" || d.containers["navirack-boutique-next"] != nil {
		t.Fatalf("containers: %v", d.containers)
	}
}

func TestRoutesOfASwitchCutShortFollowDockerAgain(t *testing.T) {
	a, _, _ := newTestAgent(t)
	a.cfg.Engine.RoutesDir = t.TempDir()
	r := runSpec{Image: "new", Port: 8080, Domains: []string{"boutique.ci"}}
	os.MkdirAll(a.engineDir("boutique"), 0o700)
	spec, _ := json.Marshal(r)
	os.WriteFile(filepath.Join(a.engineDir("boutique"), "spec.json"), spec, 0o600)
	r.pinnedTo = "http://172.19.0.9:8080"
	if err := a.writeRoutes("boutique", r); err != nil {
		t.Fatal(err)
	}
	a.unpinRoutes()
	b, _ := os.ReadFile(filepath.Join(a.cfg.Engine.RoutesDir, "site-boutique.yml"))
	if strings.Contains(string(b), "172.19.0.9") || !strings.Contains(string(b), "navirack-boutique@docker") {
		t.Fatalf("%s", b)
	}
}

func TestRoutesOfASwitchCutShortDoNotWaitForDocker(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	a.cfg.Engine.RoutesDir = t.TempDir()
	r := runSpec{Image: "new", Port: 8080, Domains: []string{"boutique.ci"}}
	os.MkdirAll(a.engineDir("boutique"), 0o700)
	spec, _ := json.Marshal(r)
	os.WriteFile(filepath.Join(a.engineDir("boutique"), "spec.json"), spec, 0o600)
	r.pinnedTo = "http://172.19.0.9:8080"
	if err := a.writeRoutes("boutique", r); err != nil {
		t.Fatal(err)
	}
	fr.docker = func(Cmd) (Result, bool) {
		return Result{ExitCode: 1, Stderr: []byte("Cannot connect to the Docker daemon")}, true
	}
	a.finishSwaps()
	if b, _ := os.ReadFile(filepath.Join(a.cfg.Engine.RoutesDir, "site-boutique.yml")); strings.Contains(string(b), "172.19.0.9") {
		t.Fatalf("still on one address:\n%s", b)
	}
}

// Removed while its new version takes over: no route may come back for a site that is gone.
func TestRemovedDuringTheSwitch(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	a.cfg.Engine.RoutesDir = t.TempDir()
	d := &fakeDocker{containers: map[string]map[string]string{
		"navirack-boutique": siteCt("old", "running"), "navirack-boutique-next": siteCt("new", "running"),
	}}
	var mu sync.Mutex
	fr.docker = func(c Cmd) (Result, bool) {
		mu.Lock()
		defer mu.Unlock()
		if c.Args[0] == "inspect" && strings.Contains(strings.Join(c.Args, " "), ".IPAddress") {
			return Result{Stdout: []byte("172.19.0.9\n")}, true
		}
		return d.handle(c)
	}
	e, removed := a.engine(), make(chan error, 1)
	first := true
	e.sleep = func(time.Duration) {
		if first {
			first = false
			go func() { removed <- a.engineAction("boutique", "remove") }()
			time.Sleep(100 * time.Millisecond)
		}
	}
	e.routesMu.Lock() // as at the end of a deployment
	err := a.switchTo("boutique", runSpec{Image: "new", Port: 8080, Domains: []string{"boutique.ci"}})
	e.routesMu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	if err := <-removed; err != nil {
		t.Fatal(err)
	}
	if fileExists(filepath.Join(a.cfg.Engine.RoutesDir, "site-boutique.yml")) || len(d.containers) != 0 {
		t.Fatalf("left behind: %v", d.containers)
	}
}

// A site's own open_basedir forbids the script loaded before each page. With PHP's errors shown to visitors, that fatal
// error is an answer 200: the health check alone would put the broken version online.
func TestSiteThatForbidsNavirackScriptStaysOnItsVersion(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	d := &fakeDocker{containers: map[string]map[string]string{"navirack-boutique": siteCt("old", "running")}}
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "logs" {
			return Result{Stderr: []byte("PHP Warning:  Unknown: open_basedir restriction in effect. File(/usr/local/navirack/prepend/prepend.php) is not within the allowed path(s): (/var/www/html)\n")}, true
		}
		return d.handle(c)
	}
	a.engine().probe = func(string, string) (int, error) { return 200, nil }
	a.engine().sleep = func(time.Duration) {}
	res, err := a.engineDeploy("boutique", validSpec())
	if err != nil {
		t.Fatal(err)
	}
	v := waitJob(t, a, "boutique", res.JobID)
	if v.Status != "failed" || !strings.Contains(strings.Join(v.Logs, "\n"), "/usr/local/navirack") {
		t.Fatalf("%s: %v", v.Status, v.Logs)
	}
	if d.containers["navirack-boutique"]["image"] != "old" || d.containers["navirack-boutique-next"] != nil {
		t.Fatalf("containers: %v", d.containers)
	}
}

func TestRemovedDuringTheBuild(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	a.cfg.Engine.RoutesDir = t.TempDir()
	d := &fakeDocker{containers: map[string]map[string]string{"navirack-boutique": siteCt("old", "running")}}
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "build" {
			if err := a.engineAction("boutique", "remove"); err != nil {
				t.Error(err)
			}
		}
		return d.handle(c)
	}
	a.engine().probe = func(string, string) (int, error) { return 200, nil }
	a.engine().sleep = func(time.Duration) {}
	res, err := a.engineDeploy("boutique", validSpec())
	if err != nil {
		t.Fatal(err)
	}
	if v := waitJob(t, a, "boutique", res.JobID); v.Status == "succeeded" || len(d.containers) != 0 || fileExists(filepath.Join(a.cfg.Engine.RoutesDir, "site-boutique.yml")) {
		t.Fatalf("%s: %v", v.Status, d.containers)
	}
}
