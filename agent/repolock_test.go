package main

import (
	"errors"
	"os/exec"
	"sync/atomic"
	"testing"
	"time"
)

// lockRunner stands for restic: it records whether a command that needs the repository for itself ran beside another one.
type lockRunner struct {
	Runner
	shared, exclusive, clash, most atomic.Int32
}

func (r *lockRunner) Run(c Cmd) (Result, error) {
	alone := false
	for _, x := range c.Args {
		alone = alone || x == "forget" || x == "check"
	}
	if len(c.Args) == 1 && c.Args[0] == "version" {
		return Result{Stdout: []byte("restic 0.14.0 compiled with go1.19 on linux/amd64\n")}, nil
	}
	if alone {
		if r.exclusive.Add(1) > 1 || r.shared.Load() > 0 {
			r.clash.Add(1)
		}
		defer r.exclusive.Add(-1)
	} else {
		if n := r.shared.Add(1); n > r.most.Load() {
			r.most.Store(n)
		}
		if r.exclusive.Load() > 0 {
			r.clash.Add(1)
		}
		defer r.shared.Add(-1)
	}
	time.Sleep(10 * time.Millisecond)
	return Result{}, nil
}

func TestRepositoryHeldForPrune(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	r := &lockRunner{Runner: fr}
	poll, wait := repositoryPoll, repositoryWait
	defer func() { repositoryPoll, repositoryWait = poll, wait }()
	repositoryPoll = time.Millisecond
	a.run = r
	tg := &Target{Repository: "s3:https://s3.test/b/navirack", RepoPassword: "x"}
	done := make(chan error)
	commands := []string{"backup", "restore", "forget", "backup", "check", "ls", "restore", "forget", "backup"}
	for i := 0; i < 3; i++ {
		for _, c := range commands {
			go func() { _, err := a.restic(tg, time.Minute, c, "x"); done <- err }()
		}
	}
	for range 3 * len(commands) {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if n := r.clash.Load(); n > 0 {
		t.Fatalf("%d commands ran beside a prune or a check", n)
	}
	if r.most.Load() < 2 {
		t.Fatal("backups and restores must be able to run together")
	}
	// A prune that cannot start gives up, and never holds a restore meanwhile.
	backup, _ := a.holdRepository(tg, "backup")
	repositoryWait = map[string]time.Duration{"forget": 300 * time.Millisecond}
	pruned := make(chan error)
	go func() { _, err := a.restic(tg, time.Minute, "forget", "x"); pruned <- err }()
	time.Sleep(20 * time.Millisecond)
	started := time.Now()
	if _, err := a.restic(tg, time.Minute, "restore", "x"); err != nil || time.Since(started) > 150*time.Millisecond {
		t.Fatalf("restore held by a waiting prune: %v, %v", time.Since(started), err)
	}
	if err := <-pruned; !errors.Is(err, errRepositoryBusy) {
		t.Fatalf("prune beside a backup: %v", err)
	}
	backup()
	if _, err := a.restic(tg, time.Minute, "forget", "x"); err != nil {
		t.Fatal(err)
	}
	if got := a.waitForLock("backup"); got != nil {
		t.Fatalf("restic 0.14 has no --retry-lock, got %v", got)
	}
}

func TestResticWaitsForOtherServers(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, _, _ := newTestAgent(t)
	tg, err := a.target(nil)
	if err != nil {
		t.Fatal(err)
	}
	// The option is accepted before every command by this version of restic (or left out).
	for _, c := range [][]string{{"snapshots", "--json"}, {"check"}} {
		if _, err := a.restic(tg, time.Minute, c...); err != nil {
			t.Fatalf("%v: %v", c, err)
		}
	}
}
