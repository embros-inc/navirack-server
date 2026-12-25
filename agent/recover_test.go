package main

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// swapDocker answers what finishSwaps asks on top of the fake engine: the list of containers and their image.
func swapDocker(d *fakeDocker) func(Cmd) (Result, bool) {
	return func(c Cmd) (Result, bool) {
		if c.Args[0] == "ps" {
			names := []string{}
			for n := range d.containers {
				names = append(names, n)
			}
			return Result{Stdout: []byte(strings.Join(names, "\n"))}, true
		}
		if c.Args[0] == "inspect" && strings.Contains(strings.Join(c.Args, " "), "{{.Config.Image}}") {
			return Result{Stdout: []byte(d.containers[c.Args[len(c.Args)-1]]["image"] + "\n")}, true
		}
		return d.handle(c)
	}
}

func siteCt(image, status string) map[string]string {
	return map[string]string{"managed": "true", "env": "boutique", "status": status, "image": image}
}

func TestDeploymentCutShortDuringTheSwitchIsFinished(t *testing.T) {
	const old, img = "navirack-site/boutique:j1764400001-aaaaaa", "navirack-site/boutique:j1764400002-bbbbbb"
	for name, current := range map[string]map[string]string{"stopped": siteCt(old, "exited"), "already removed": nil} {
		t.Run(name, func(t *testing.T) {
			a, fr, _ := newTestAgent(t)
			d := &fakeDocker{containers: map[string]map[string]string{"navirack-boutique-next": siteCt(img, "running")}}
			if current != nil {
				d.containers["navirack-boutique"] = current
			}
			fr.docker = swapDocker(d)
			jobs := filepath.Join(a.engineDir("boutique"), "jobs")
			os.MkdirAll(jobs, 0o700)
			spec, _ := json.Marshal(runSpec{Image: img})
			os.WriteFile(filepath.Join(a.engineDir("boutique"), "spec.json"), spec, 0o600)
			job, _ := json.Marshal(jobView{Status: "running", Image: img})
			os.WriteFile(filepath.Join(jobs, "j1764400002-bbbbbb.json"), job, 0o600)

			if got := a.finishSwaps(); len(got) != 1 {
				t.Fatalf("%v", got)
			}
			if ct := d.containers["navirack-boutique"]; ct == nil || ct["image"] != img || ct["status"] != "running" || len(d.containers) != 1 {
				t.Fatalf("after the restart: %v", d.containers)
			}
			if v, err := a.engineJob("boutique", "j1764400002-bbbbbb"); err != nil || v.Status != "succeeded" {
				t.Fatalf("job: %v %v", v, err)
			}
		})
	}
}

func TestDeploymentCutShortBeforeTheSwitchLeavesTheCurrentVersion(t *testing.T) {
	const old, img = "navirack-site/boutique:j1764400001-aaaaaa", "navirack-site/boutique:j1764400002-bbbbbb"
	a, fr, _ := newTestAgent(t)
	d := &fakeDocker{containers: map[string]map[string]string{
		"navirack-boutique": siteCt(old, "running"), "navirack-boutique-next": siteCt(img, "running"),
		// An environment called "next": not a container of "atelier".
		"navirack-atelier-next": {"managed": "true", "env": "atelier-next", "status": "running", "image": old},
	}}
	fr.docker = swapDocker(d)
	os.MkdirAll(a.engineDir("boutique"), 0o700)
	spec, _ := json.Marshal(runSpec{Image: old})
	os.WriteFile(filepath.Join(a.engineDir("boutique"), "spec.json"), spec, 0o600)
	a.finishSwaps()
	if d.containers["navirack-boutique"]["image"] != old || d.containers["navirack-boutique-next"] != nil || d.containers["navirack-atelier-next"] == nil {
		t.Fatalf("after the restart: %v", d.containers)
	}
}

func TestFailedDeploymentKeepsTheFormerVariables(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	d := &fakeDocker{containers: map[string]map[string]string{}}
	fr.docker = d.handle
	a.engine().sleep = func(time.Duration) {}
	a.engine().probe = func(url, host string) (int, error) { return 500, nil }
	a.cfg.Engine.HealthTimeout = time.Millisecond
	a.writeEnv("boutique", map[string]string{"KEY": "former"})
	res, err := a.engineDeploy("boutique", validSpec())
	if err != nil {
		t.Fatal(err)
	}
	if v := waitJob(t, a, "boutique", res.JobID); v.Status != "failed" {
		t.Fatalf("%v", v)
	}
	if b, _ := os.ReadFile(filepath.Join(a.engineDir("boutique"), "env")); string(b) != "KEY=former\n" {
		t.Fatalf("variables kept for the next rollback: %q", b)
	}
}

func TestLeftoversOfARunCutShortAreRemoved(t *testing.T) {
	a, _, _ := newTestAgent(t)
	t.Setenv("TMPDIR", t.TempDir())
	gone := []string{"agent/restore-1/data", "agent/restore-path-1/data", "agent/verify-1/data", "agent/staging/import-boutique/x", "engine/boutique/build-1/src"}
	kept := []string{"agent/restic-cache/x", "agent/quarantine/x", "engine/boutique/jobs", "backups/restic/default"}
	for _, p := range append(append([]string{}, gone...), kept...) {
		os.MkdirAll(filepath.Join(a.cfg.DataDir, p), 0o700)
	}
	dump := filepath.Join(os.TempDir(), "navirack-dump-1.sql")
	os.WriteFile(dump, nil, 0o600)
	a.removeLeftovers()
	for _, p := range gone {
		if _, err := os.Stat(filepath.Join(a.cfg.DataDir, p)); err == nil {
			t.Errorf("%s is still there", p)
		}
	}
	for _, p := range kept {
		if _, err := os.Stat(filepath.Join(a.cfg.DataDir, p)); err != nil {
			t.Errorf("%s was removed", p)
		}
	}
	if _, err := os.Stat(dump); err == nil {
		t.Error("the database dump is still there")
	}
}

func TestStopLetsTheCallInProgressFinish(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	started, finished := make(chan struct{}), false
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		time.Sleep(200 * time.Millisecond)
		finished = true
	})}
	stop, done := make(chan os.Signal, 1), make(chan error, 1)
	go func() { done <- serveUntil(srv, func() error { return srv.Serve(ln) }, stop, 5*time.Second) }()
	go http.Get("http://" + ln.Addr().String())
	<-started
	stop <- os.Interrupt
	if err := <-done; err != nil || !finished {
		t.Fatalf("stopped before the end of the call: %v %v", finished, err)
	}
}

func TestSiteWritesWaitForEachOther(t *testing.T) {
	var l siteLocks
	release := l.lock("a", "", "b")
	other := l.lock("c") // another site is not held
	other()
	got := make(chan struct{})
	go func() { l.lock("b", "a")(); close(got) }()
	select {
	case <-got:
		t.Fatal("two writes at once on a site")
	case <-time.After(50 * time.Millisecond):
	}
	release()
	<-got
}

func TestReplacingFilesIsRefusedWhenTheDiskCannotHoldThem(t *testing.T) {
	src, vol := t.TempDir(), t.TempDir()
	if err := roomToReplace(src, vol); err != nil {
		t.Fatal(err)
	}
	f, _ := os.Create(filepath.Join(src, "huge")) // sparse: its size, not its blocks
	if err := f.Truncate(1 << 43); err != nil {
		t.Skip(err)
	}
	f.Close()
	if err := roomToReplace(src, vol); err == nil || !strings.Contains(err.Error(), "not touched") {
		t.Fatalf("%v", err)
	}
}
