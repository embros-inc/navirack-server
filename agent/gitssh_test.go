package main

import (
	"strings"
	"testing"
)

// The keys are asked at the address that was checked, and stored under the host's own name.
func TestGitHostKeysScanTheCheckedAddress(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	r := &keyscanRunner{fakeRunner: fr}
	a.run = r
	t.Setenv("AGENT_SSRF_ALLOW", "")
	if _, err := a.gitHostKeys("localhost.localdomain", 22); err == nil {
		t.Fatal("a private address was scanned")
	}
	if len(r.args) != 0 {
		t.Fatalf("scan started: %v", r.args)
	}
	t.Setenv("AGENT_SSRF_ALLOW", "127.0.0.0/8")
	for port, name := range map[int]string{22: "127.0.0.1 ", 2222: "[127.0.0.1]:2222 "} {
		keys, err := a.gitHostKeys("127.0.0.1", port)
		if err != nil {
			t.Fatal(err)
		}
		if r.args[len(r.args)-1] != "127.0.0.1" || len(keys) != 1 || !strings.HasPrefix(keys[0], name+"ssh-ed25519 ") {
			t.Fatalf("%v %v", r.args, keys)
		}
	}
}

type keyscanRunner struct {
	*fakeRunner
	args []string
}

func (r *keyscanRunner) Run(c Cmd) (Result, error) {
	if c.Name != "ssh-keyscan" {
		return r.fakeRunner.Run(c)
	}
	r.args = c.Args
	return Result{Stdout: []byte("# banner\n[10.9.9.9]:2222 ssh-ed25519 AAAAC3Nza\n")}, nil
}
