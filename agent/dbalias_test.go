package main

import (
	"strings"
	"testing"
)

func joinedCalls(fr *fakeRunner) []string {
	out := make([]string, 0, len(fr.calls))
	for _, c := range fr.calls {
		out = append(out, c.Name+" "+strings.Join(c.Args, " "))
	}
	return out
}

func indexOf(calls []string, prefix string) int {
	for i, c := range calls {
		if strings.HasPrefix(c, prefix) {
			return i
		}
	}
	return -1
}

func TestAttachDatabaseAliasAddsAConnectionOnThePrivateNetwork(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "container" && c.Args[1] == "inspect" {
			return Result{Stdout: []byte("navirack-mariadb\n")}, true
		}
		return Result{}, false
	}
	a.attachDatabaseAlias("boutique")
	calls := joinedCalls(fr)
	if indexOf(calls, "docker network connect --alias db.svc.internal navirack_net_boutique navirack-mariadb") < 0 {
		t.Fatalf("the shared MariaDB must answer as db.svc.internal on the site's network: %v", calls)
	}
	for _, c := range calls {
		if strings.Contains(c, "network disconnect") {
			t.Fatalf("attaching must never disconnect a running database: %v", calls)
		}
	}
}

func TestAttachDatabaseAliasWithoutSharedMariaDBDoesNothing(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "container" && c.Args[1] == "inspect" {
			return Result{ExitCode: 1}, true
		}
		return Result{}, false
	}
	a.attachDatabaseAlias("boutique")
	if indexOf(joinedCalls(fr), "docker network connect") >= 0 {
		t.Fatal("no MariaDB container: nothing to connect")
	}
	a.cfg.MariaDB = ""
	fr.calls = nil
	a.attachDatabaseAlias("boutique")
	a.detachDatabaseAlias("boutique")
	if len(fr.calls) != 0 {
		t.Fatalf("no MariaDB configured: no docker call expected, got %v", joinedCalls(fr))
	}
}

func TestRemovingASiteDetachesTheDatabaseBeforeRemovingItsNetwork(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = func(c Cmd) (Result, bool) {
		if len(c.Args) >= 2 && (c.Args[0] == "network" || c.Args[0] == "volume") && c.Args[1] == "inspect" {
			return Result{Stdout: []byte("true\n")}, true
		}
		return Result{}, false
	}
	if err := a.engineAction("boutique", "remove"); err != nil {
		t.Fatal(err)
	}
	calls := joinedCalls(fr)
	detach := indexOf(calls, "docker network disconnect -f navirack_net_boutique navirack-mariadb")
	rm := indexOf(calls, "docker network rm navirack_net_boutique")
	if detach < 0 || rm < 0 || detach > rm {
		t.Fatalf("the database must be detached before the network is removed (detach %d, rm %d): %v", detach, rm, calls)
	}
}
