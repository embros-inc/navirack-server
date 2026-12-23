package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHealthCheckAsksTheSiteItself(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = func(c Cmd) (Result, bool) {
		all := strings.Join(c.Args, " ")
		switch {
		case c.Args[0] == "ps":
			return Result{Stdout: []byte("c1\n")}, true
		case strings.Contains(all, ".State.Running"):
			return Result{Stdout: []byte("true \n")}, true
		case strings.Contains(all, ".NetworkSettings.Networks"):
			return Result{Stdout: []byte("172.18.0.9\n")}, true
		}
		return Result{}, false
	}
	e := a.engine()
	e.sleep = func(time.Duration) {}
	var answers []int
	probes := 0
	e.probe = func(url, host string) (int, error) {
		if url != "http://172.18.0.9:8080/" || host != "boutique.ci" {
			t.Fatalf("probe %s %s", url, host)
		}
		code := answers[min(probes, len(answers)-1)]
		probes++
		if code == 0 {
			return 0, errors.New("refused")
		}
		return code, nil
	}
	check := func(want bool, codes ...int) {
		t.Helper()
		answers, probes = codes, 0
		if ok, err := a.healthCheck("boutique"); err != nil || ok != want {
			t.Fatalf("codes %v: %v %v", codes, ok, err)
		}
	}
	// Not deployed by this engine: its state is all there is.
	check(true, 500)
	os.WriteFile(filepath.Join(a.engineDirMust("boutique"), "spec.json"), []byte(`{"port":8080,"healthPath":"/","domains":["boutique.ci"]}`), 0o600)
	check(true, 200)
	check(true, 301)
	check(true, 0, 502, 200) // restarting
	check(false, 500)
	check(false, 0)
}

func TestWordPressUpdateUsesThePackageTheSiteIsOffered(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	var updates []string
	fr.docker = func(c Cmd) (Result, bool) {
		all := strings.Join(c.Args, " ")
		switch {
		case c.Args[0] == "ps":
			return Result{Stdout: []byte("c1\n")}, true
		case strings.Contains(all, "plugin list"):
			return Result{Stdout: []byte(`[{"name":"pro","version":"1.0","update_version":"2.0","update_package":"https://vendor.test/pro.zip"},{"name":"expired","version":"1.0","update_version":"3.0","update_package":""}]`)}, true
		case strings.Contains(all, "theme list"):
			return Result{Stdout: []byte("[]")}, true
		case strings.Contains(all, "core version"):
			return Result{Stdout: []byte("6.8\n")}, true
		case strings.Contains(all, "check-update"):
			return Result{}, true
		case strings.Contains(all, "plugin update"):
			updates = append(updates, all[strings.Index(all, "plugin update"):])
			return Result{}, true
		}
		return Result{}, false
	}
	av, err := a.wpAvailableUpdates("boutique")
	if err != nil || len(av) != 1 || av[0].Slug != "pro" || av[0].Latest != "2.0" {
		t.Fatalf("%v %v", av, err)
	}
	for _, v := range []string{"2.0", "1.5"} {
		if err := a.wpUpdate("boutique", "plugin", "pro", v); err != nil {
			t.Fatal(err)
		}
	}
	if len(updates) != 2 || strings.Contains(updates[0], "--version") || !strings.Contains(updates[1], "--version=1.5") {
		t.Fatalf("%q", updates)
	}
}
