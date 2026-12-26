package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const showOut = `Id=docker.service
Description=Docker Application Container Engine
LoadState=loaded
ActiveState=active
SubState=running
UnitFileState=enabled

Id=crowdsec.service
Description=
LoadState=not-found
ActiveState=inactive
SubState=dead
UnitFileState=

Id=fail2ban.service
Description=Fail2Ban Service
LoadState=loaded
ActiveState=failed
SubState=failed
UnitFileState=enabled
`

func TestParseSystemctlShow(t *testing.T) {
	l := parseSystemctlShow([]byte(showOut))
	if len(l) != 2 || l[0].Unit != "docker.service" || !l[0].Protected || l[0].Sub != "running" || l[1].Unit != "fail2ban.service" || l[1].Protected || l[1].Active != "failed" {
		t.Fatalf("%+v", l)
	}
}

func TestHostServiceActionGuards(t *testing.T) {
	a, _, _ := newTestAgent(t)
	var calls [][]string
	a.run = runFunc(func(c Cmd) (Result, error) {
		calls = append(calls, append([]string{c.Name}, c.Args...))
		if len(c.Args) > 0 && c.Args[0] == "show" {
			return Result{Stdout: []byte("Id=fail2ban.service\nLoadState=loaded\nActiveState=inactive\nSubState=dead\nUnitFileState=disabled\n")}, nil
		}
		return Result{}, nil
	})
	for _, tc := range []struct{ unit, action string }{
		{"docker.service", "stop"}, {"ssh.service", "disable"}, {"navirack-agent.service", "stop"},
		{"evil.service", "start"}, {"../../etc/x", "restart"}, {"fail2ban.service", "mask"},
	} {
		if _, err := a.hostServiceAction(tc.unit, tc.action); err == nil {
			t.Fatalf("%s %s accepted", tc.unit, tc.action)
		}
	}
	if len(calls) != 0 {
		t.Fatalf("refused actions still ran: %v", calls)
	}
	s, err := a.hostServiceAction("fail2ban.service", "disable")
	if err != nil || s.Enabled != "disabled" || strings.Join(calls[0], " ") != "systemctl disable --now fail2ban.service" {
		t.Fatalf("%+v %v %v", s, err, calls)
	}
	if _, err := a.hostServiceAction("docker.service", "restart"); err != nil {
		t.Fatal(err)
	}
}

func TestValidateHost(t *testing.T) {
	a, _, _ := newTestAgent(t)
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "meminfo"), []byte("MemTotal:        1024000 kB\nSwapTotal:             0 kB\n"), 0o644)
	oldProc, oldStat, oldLook := procRoot, statfsPct, lookPath
	procRoot = dir
	statfsPct = func(string) (float64, error) { return 85, nil }
	lookPath = func(f string) (string, error) {
		if f == "restic" {
			return "", os.ErrNotExist
		}
		return "/usr/bin/" + f, nil
	}
	t.Cleanup(func() { procRoot, statfsPct, lookPath = oldProc, oldStat, oldLook })
	a.run = runFunc(func(c Cmd) (Result, error) {
		switch {
		case c.Name == "docker" && c.Args[0] == "version":
			return Result{Stdout: []byte("27.3.1\n")}, nil
		case c.Name == "docker":
			return Result{ExitCode: 1}, nil
		case c.Name == "timedatectl":
			return Result{Stdout: []byte("no\n")}, nil
		case c.Name == "ss":
			return Result{Stdout: []byte("LISTEN 0 4096 0.0.0.0:443 0.0.0.0:*\nLISTEN 0 4096 0.0.0.0:22 0.0.0.0:*\n")}, nil
		case c.Name == "systemctl":
			return Result{Stdout: []byte("Id=docker.service\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\n\nId=ssh.service\nLoadState=loaded\nActiveState=inactive\nSubState=dead\nUnitFileState=enabled\n")}, nil
		}
		return Result{}, nil
	})
	checks, err := a.validateHost()
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]string{}
	for _, c := range checks {
		got[c.ID] = c.Status
	}
	want := map[string]string{"docker": "ok", "compose": "warn", "nftables": "ok", "restic": "fail", "disk": "warn", "memory": "warn", "swap": "warn",
		"time": "warn", "port-80": "fail", "port-443": "ok", "service-ssh": "fail"}
	for k, v := range want {
		if got[k] != v {
			t.Fatalf("%s: %q, want %q (%v)", k, got[k], v, got)
		}
	}
}
