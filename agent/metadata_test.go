package main

import (
	"io"
	"os/exec"
	"strings"
	"testing"
)

func TestMetadataGuardScript(t *testing.T) {
	s := metadataScript()
	for _, want := range []string{"table inet navirack_egress", "hook forward", "169.254.169.254", "100.100.100.200", "fd00:ec2::254", "counter drop"} {
		if !strings.Contains(s, want) {
			t.Fatalf("missing %q in\n%s", want, s)
		}
	}
	// The providers' resolvers and time servers in 169.254.0.0/16 stay reachable.
	if strings.Contains(s, "169.254.0.0/16") || strings.Contains(s, "169.254.169.253") {
		t.Fatal("blocks too much")
	}
	// Checked by nft itself when it is there (root, a kernel with nftables).
	if _, err := exec.LookPath("nft"); err == nil {
		cmd := exec.Command("nft", "-c", "-f", "-")
		cmd.Stdin = strings.NewReader(s)
		if out, err := cmd.CombinedOutput(); err != nil && !strings.Contains(string(out), "Operation not permitted") {
			t.Fatalf("nft refuses the script: %v %s", err, out)
		}
	}
}

func TestMetadataGuardAppliedAndTurnedOff(t *testing.T) {
	a, _, _ := newTestAgent(t)
	old := lookPath
	lookPath = func(string) (string, error) { return "/usr/sbin/nft", nil }
	t.Cleanup(func() { lookPath = old })
	var got []string
	a.run = runFunc(func(c Cmd) (Result, error) {
		if c.Name == "nft" && c.Stdin != nil {
			b, _ := io.ReadAll(c.Stdin)
			got = append(got, string(b))
		}
		return Result{}, nil
	})
	if err := a.guardMetadata(); err != nil || len(got) != 1 || !strings.Contains(got[0], "169.254.169.254") {
		t.Fatalf("%v %q", err, got)
	}
	t.Setenv("AGENT_METADATA_ALLOW", "1")
	if err := a.guardMetadata(); err != nil || len(got) != 2 || strings.Contains(got[1], "169.254.169.254") || !strings.Contains(got[1], "delete table inet navirack_egress") {
		t.Fatalf("%v %q", err, got)
	}
}

// runFunc: a Runner from a function, for tests.
type runFunc func(Cmd) (Result, error)

func (f runFunc) Run(c Cmd) (Result, error) { return f(c) }
