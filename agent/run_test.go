package main

import "testing"

// Heavy tools leave the agent's unit (and its 96 MB limit) for a scope of their own.
func TestInScopeWrapsCommand(t *testing.T) {
	old := scopeBin
	defer func() { scopeBin = old }()
	scopeBin = func() string { return "/usr/bin/systemd-run" }
	name, args := inScope("restic", "nice", []string{"-n", "19", "restic", "backup"})
	if name != "/usr/bin/systemd-run" || args[0] != "--scope" || args[len(args)-1] != "backup" {
		t.Fatal(name, args)
	}
	scopeBin = func() string { return "" }
	if name, _ := inScope("restic", "restic", nil); name != "restic" {
		t.Fatal(name)
	}
}
