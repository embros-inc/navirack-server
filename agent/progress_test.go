package main

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

func TestProgressOfALongCall(t *testing.T) {
	var b progressBook
	if p := b.get("a"); p.Phase != "" || p.Percent != nil {
		t.Fatalf("nothing under way: %+v", p)
	}
	r := b.reader("a", "database", bytes.NewReader(make([]byte, 1000)), 1000)
	if _, err := io.CopyN(io.Discard, r, 500); err != nil {
		t.Fatal(err)
	}
	if p := b.get("a"); p.Phase != "database" || p.Percent == nil || *p.Percent != 50 {
		t.Fatalf("half read: %+v", p)
	}
	b.at("a", "addresses", -1)
	raw, _ := json.Marshal(b.get("a"))
	if string(raw) != `{"phase":"addresses","percent":null}` {
		t.Fatalf("unknown percentage: %s", raw)
	}
	b.end("a")
	if p := b.get("a"); p.Phase != "" {
		t.Fatalf("not forgotten: %+v", p)
	}
}

func TestResticOutputLeavesProgressOut(t *testing.T) {
	var told []int
	o := &resticOutput{tell: func(p int) { told = append(told, p) }}
	for _, part := range []string{`{"message_type":"status","perc`, "ent_done\":0.42}\n{\"message_type\":\"status\",\"percent_done\":1}\n", `{"message_type":"summary","snapshot_id":"abc"}`} {
		if _, err := o.Write([]byte(part)); err != nil {
			t.Fatal(err)
		}
	}
	if len(told) != 2 || told[0] != 42 || told[1] != 100 {
		t.Fatalf("told: %v", told)
	}
	if r, err := parseSummary(o.bytes()); err != nil || r.SnapshotRef != "abc" || bytes.Contains(o.kept.Bytes(), []byte("status")) {
		t.Fatalf("summary: %+v %v %s", r, err, o.kept.Bytes())
	}
}

// With the restic of the machine: it does tell its progress, and the snapshot is still read.
func TestResticTellsItsProgress(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	d := t.TempDir()
	src := filepath.Join(d, "src")
	_ = os.Mkdir(src, 0o755)
	block := make([]byte, 1<<20)
	f, _ := os.Create(filepath.Join(src, "big"))
	for i := 0; i < 500; i++ {
		_, _ = rand.Read(block)
		_, _ = f.Write(block)
	}
	f.Close()
	a := &Agent{cfg: &Config{DataDir: d}, run: execRunner{}}
	tg := &Target{Provider: "local", Repository: filepath.Join(d, "repo"), RepoPassword: "x"}
	if _, err := a.restic(tg, time.Minute, "init"); err != nil {
		t.Fatal(err)
	}
	told, start := 0, time.Now()
	out, err := a.resticTold(tg, time.Minute, func(int) { told++ }, "backup", "--json", src)
	if err != nil {
		t.Fatal(err)
	}
	if r, err := parseSummary(out); err != nil || r.SnapshotRef == "" {
		t.Fatalf("snapshot: %+v %v", r, err)
	}
	if took := time.Since(start); told == 0 && took < 1500*time.Millisecond {
		t.Skipf("over in %s, before the first progress line", took)
	}
	if told == 0 {
		t.Fatal("restic told no progress")
	}
}
