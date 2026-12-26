package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// What a stop of the agent (update, reboot, power cut) may leave half done, and how the next start puts it right.

// stopGrace is how long a stop waits for the calls in progress (a restore, a copy…). Below systemd's default
// TimeoutStopSec (90 s), after which everything is killed.
const stopGrace = 75 * time.Second

// serveUntil serves until stop, then takes no new call and lets those in progress finish within grace.
func serveUntil(srv *http.Server, serve func() error, stop <-chan os.Signal, grace time.Duration) error {
	drained := make(chan struct{})
	go func() {
		defer close(drained)
		<-stop
		ctx, cancel := context.WithTimeout(context.Background(), grace)
		defer cancel()
		if srv.Shutdown(ctx) != nil {
			_ = srv.Close()
		}
	}()
	err := serve()
	if err == http.ErrServerClosed {
		<-drained
		return nil
	}
	return err
}

// siteWrites are the calls that replace a site's files or database, or need them to stay still. One at a time per site:
// a panel that restarted meanwhile may ask for the next one while the agent is still at the previous one.
var siteWrites = map[string]bool{"backup": true, "restore": true, "restorePath": true, "importSite": true, "importCheck": true, "importForget": true, "checkDatabase": true, "loadDatabase": true, "syncEnvironment": true, "wpUpdate": true, "installApp": true,
	"movePull": true, "moveDatabase": true, "moveSettle": true}

type siteLocks struct {
	mu sync.Mutex
	m  map[string]*sync.Mutex
}

// lock takes the locks of these sites, always in the same order, and returns the function that releases them.
func (l *siteLocks) lock(slugs ...string) func() {
	slices.Sort(slugs)
	held := []*sync.Mutex{}
	for _, s := range slices.Compact(slugs) {
		if s == "" {
			continue
		}
		l.mu.Lock()
		if l.m == nil {
			l.m = map[string]*sync.Mutex{}
		}
		if l.m[s] == nil {
			l.m[s] = &sync.Mutex{}
		}
		m := l.m[s]
		l.mu.Unlock()
		m.Lock()
		held = append(held, m)
	}
	return func() {
		for _, m := range held {
			m.Unlock()
		}
	}
}

// recoverStart runs once, before the first call is served.
func (a *Agent) recoverStart() {
	for _, p := range a.removeLeftovers() {
		log.Printf("left by a run cut short, removed: %s", p)
	}
	for _, s := range a.finishSwaps() {
		log.Print(s)
	}
}

// removeLeftovers deletes the working copies of the runs that were cut short: whole sites, which filled the disk.
func (a *Agent) removeLeftovers() []string {
	removed := []string{}
	work := filepath.Join(a.cfg.DataDir, "agent")
	for _, pattern := range []string{
		filepath.Join(work, "restore-*"), // restore, restorePath
		filepath.Join(work, "verify-*"),
		filepath.Join(work, "staging", "*"),
		filepath.Join(a.cfg.DataDir, "engine", "*", "build-*"),
		filepath.Join(os.TempDir(), "navirack-dump-*.sql"),
		filepath.Join(os.TempDir(), "navirack-sync-*.sql"),
	} {
		found, _ := filepath.Glob(pattern)
		for _, p := range found {
			if os.RemoveAll(p) == nil {
				removed = append(removed, p)
			}
		}
	}
	return removed
}

// finishSwaps settles the deployments cut short while two containers of a site existed. swap records the new version
// (spec.json) just before it stops the current container: a "-next" of that version takes its place, any other one is
// removed (it would serve visitors beside the current version for good).
func (a *Agent) finishSwaps() []string {
	done := []string{}
	a.unpinRoutes() // first: it needs no Docker, and the containers may have started again with other addresses
	out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "-a", "--filter", "label=" + labelManaged + "=true", "--format", "{{.Names}}"}, Timeout: 30 * time.Second})
	if err != nil {
		return done
	}
	for _, next := range strings.Fields(string(out)) {
		slug, ok := strings.CutPrefix(next, "navirack-")
		if !ok || !strings.HasSuffix(slug, "-next") {
			continue
		}
		slug = strings.TrimSuffix(slug, "-next")
		if st, err := a.inspectContainer(next); err != nil || !st.Exists || !st.Managed || st.Env != slug {
			continue // the environment itself may be called "next"
		}
		img, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "--type", "container", "-f", "{{.Config.Image}}", next}, Timeout: 20 * time.Second})
		if err != nil {
			continue
		}
		var r runSpec
		if raw, err := os.ReadFile(filepath.Join(a.engineDir(slug), "spec.json")); err == nil {
			_ = json.Unmarshal(raw, &r)
		}
		if r.Image == "" || r.Image != strings.TrimSpace(string(img)) {
			if _, err := a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", next}, Timeout: time.Minute}); err == nil {
				done = append(done, "deployment of "+slug+" cut short: its container was removed, the current version stays online")
			}
			continue
		}
		if err := a.takePlace(slug); err != nil {
			log.Printf("deployment of %s cut short, not finished: %v", slug, err)
			continue
		}
		_, _ = a.must(Cmd{Name: "docker", Args: []string{"start", containerName(slug)}, Timeout: 2 * time.Minute})
		a.closeJob(slug, r.Image)
		done = append(done, "deployment of "+slug+" cut short during the switch: finished, the new version is online")
	}
	return done
}

// unpinRoutes gives back to the Docker service the routes a stop left on one container's address: that address changes
// when the container starts again.
func (a *Agent) unpinRoutes() {
	c := a.ecfg()
	if !c.fileRoutes() {
		return
	}
	files, _ := filepath.Glob(filepath.Join(c.RoutesDir, "site-*.yml"))
	for _, f := range files {
		slug := strings.TrimSuffix(strings.TrimPrefix(filepath.Base(f), "site-"), ".yml")
		b, err := os.ReadFile(f)
		if err != nil || !strings.Contains(string(b), `"service": "navirack-`+slug+switchSuffix+`"`) {
			continue
		}
		var r runSpec
		raw, err := os.ReadFile(filepath.Join(a.engineDir(slug), "spec.json"))
		if err == nil {
			err = json.Unmarshal(raw, &r)
		}
		if err == nil {
			err = a.writeRoutes(slug, r)
		}
		if err != nil {
			log.Printf("routes of %s still on one address: %v", slug, err)
		}
	}
}

// closeJob records as succeeded the deployment of this image that the stop left "running".
func (a *Agent) closeJob(slug, image string) {
	files, _ := filepath.Glob(filepath.Join(a.engineDir(slug), "jobs", "*.json"))
	for _, f := range files {
		var v jobView
		raw, err := os.ReadFile(f)
		if err != nil || json.Unmarshal(raw, &v) != nil || v.Status != "running" || v.Image != image {
			continue
		}
		v.Status = "succeeded"
		v.Logs = append(v.Logs, "Bascule du trafic terminée au redémarrage de l'agent")
		b, _ := json.Marshal(v)
		_ = os.WriteFile(f, b, 0o600)
	}
}
