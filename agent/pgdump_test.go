package main

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The one-click PostgreSQL of a site is part of its backups: dumped (even when the site is stopped), then put back
// after a check of the dump.
func TestBackupRestoreSitePostgres(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, fr, _ := newTestAgent(t)
	a.engine().sleep = func(time.Duration) {}
	name, present, broken := dbContainer("boutique", "postgresql"), true, false
	var steps []string
	restored := ""
	fr.docker = func(c Cmd) (Result, bool) {
		x := strings.Join(c.Args, " ")
		switch {
		case c.Args[0] == "inspect" && c.Args[len(c.Args)-1] == name:
			if !present {
				return Result{ExitCode: 1}, true
			}
			return Result{Stdout: []byte("true|boutique|exited|0\n")}, true
		case x == "start "+name, strings.HasPrefix(x, "stop ") && strings.HasSuffix(x, name):
			steps = append(steps, c.Args[0])
			return Result{}, true
		case strings.Contains(x, name+" pg_isready"):
			return Result{}, true
		case strings.Contains(x, name+" pg_dump"):
			io.WriteString(c.Stdout, "PGDMP-v1")
			return Result{}, true
		case strings.Contains(x, name+" pg_restore -f /dev/null"):
			if broken {
				return Result{ExitCode: 1, Stderr: []byte("unexpected end of file")}, true
			}
			steps = append(steps, "check")
			return Result{}, true
		case strings.Contains(x, name+" psql"):
			steps = append(steps, strings.Fields(c.Args[len(c.Args)-1])[0])
			return Result{}, true
		case strings.Contains(x, name+" pg_restore"):
			b, _ := io.ReadAll(c.Stdin)
			restored = string(b)
			return Result{}, true
		}
		return Result{}, false
	}
	snap, err := a.backup("boutique", "navirack_boutique", nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(steps, " "); got != "start stop" {
		t.Fatalf("a stopped database must be started for the dump, then stopped again: %s", got)
	}
	if l, err := a.snapshotList(snap.SnapshotRef, "/", nil); err != nil || len(l) == 0 || l[0].Name == pgDumpName {
		t.Fatalf("site files not listed: %v %v", l, err)
	}
	// A restore test reads the dump in full and writes nothing.
	steps = nil
	if _, err := a.verifyBackup("boutique", snap.SnapshotRef, false, nil); err == nil || !strings.Contains(err.Error(), "incomplete") {
		t.Fatalf("MariaDB dump without its end marker: %v", err)
	}
	fr.sql["navirack_boutique"] = sampleDump
	whole, err := a.backup("boutique", "navirack_boutique", nil)
	if err != nil {
		t.Fatal(err)
	}
	steps = nil
	if _, err := a.verifyBackup("boutique", whole.SnapshotRef, false, nil); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(steps, " "); got != "start check stop" {
		t.Fatalf("restore test: %s", got)
	}
	broken = true
	if _, err := a.verifyBackup("boutique", whole.SnapshotRef, false, nil); err == nil || !strings.Contains(err.Error(), "PostgreSQL") {
		t.Fatalf("an unreadable PostgreSQL dump must fail the test: %v", err)
	}
	broken, steps = false, nil
	if err := a.restore("boutique", snap.SnapshotRef, "navirack_boutique", "navirack_boutique", "pw", false, nil); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(steps, " "); got != "start check DROP CREATE stop" || restored != "PGDMP-v1" {
		t.Fatalf("restore: %s, content %q", got, restored)
	}
	steps, broken = nil, true
	if err := a.restore("boutique", snap.SnapshotRef, "", "", "", false, nil); err == nil || strings.Contains(strings.Join(steps, " "), "DROP") {
		t.Fatalf("an unreadable dump must leave the database as it was: %v %v", err, steps)
	}
	broken, present = false, false
	if err := a.restore("boutique", snap.SnapshotRef, "", "", "", false, nil); err == nil || !strings.Contains(err.Error(), "PostgreSQL") {
		t.Fatalf("a site without its PostgreSQL database must say so: %v", err)
	}
}

// A lock left by a restic killed half way never blocks the next backups nor the cleaning.
func TestStaleResticLockIsRemoved(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, _, _ := newTestAgent(t)
	snap, err := a.backup("boutique", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	tg, _ := a.defaultTarget()
	// A backup reading its standard input holds its lock; it is killed there.
	c := exec.Command("restic", "backup", "--stdin")
	c.Env = append(os.Environ(), a.resticEnv(tg)...)
	in, _ := c.StdinPipe()
	defer in.Close()
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	locks := filepath.Join(tg.Repository, "locks")
	for i := 0; i < 200; i++ {
		if des, _ := os.ReadDir(locks); len(des) > 0 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	_ = c.Process.Kill()
	_ = c.Wait()
	if des, _ := os.ReadDir(locks); len(des) == 0 {
		t.Fatal("the killed restic left no lock: nothing tested")
	}
	if err := a.forget([]string{snap.SnapshotRef}, nil); err != nil {
		t.Fatalf("stale lock blocks the cleaning: %v", err)
	}
}
