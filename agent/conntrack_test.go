package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestConnectionTable(t *testing.T) {
	old := procSys
	defer func() { procSys = old }()
	procSys = t.TempDir()
	dir := filepath.Join(procSys, "net/netfilter")
	if err := applyTracked(100_000, true); err != nil || trackedWarning() != "" {
		t.Error("a system without the table must be left alone")
	}
	os.MkdirAll(dir, 0o755)
	put := func(n, v string) { os.WriteFile(filepath.Join(dir, n), []byte(v+"\n"), 0o644) }
	is := func(n, want string) {
		t.Helper()
		if b, _ := os.ReadFile(filepath.Join(dir, n)); strings.TrimSpace(string(b)) != want {
			t.Errorf("%s = %s, want %s", n, b, want)
		}
	}
	put("nf_conntrack_max", "65536")
	put("nf_conntrack_buckets", "65536")
	want := autoCapacity(capacityHost{CPUs: 4, MemoryMb: 16000}).TrackedConns
	if want != 1_600_000 {
		t.Errorf("16 GB: %d", want)
	}
	applyTracked(want, true)
	is("nf_conntrack_max", "1600000")
	is("nf_conntrack_buckets", "400000")
	applyTracked(200_000, true)
	is("nf_conntrack_max", "1600000") // larger than the automatic value: kept
	applyTracked(200_000, false)
	is("nf_conntrack_max", "200000") // chosen on the page
	put("nf_conntrack_count", "150000")
	if trackedWarning() != "" {
		t.Error("warned too early")
	}
	put("nf_conntrack_count", "190000")
	if trackedWarning() == "" {
		t.Error("no warning on a table nearly full")
	}
}
