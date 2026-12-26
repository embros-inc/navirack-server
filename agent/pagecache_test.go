package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestPageCacheForgetScript(t *testing.T) {
	dir := t.TempDir()
	script := strings.Replace(pageCacheForget, "/tmp/navirack-page-cache", filepath.Join(dir, "c"), 1)
	run := func() {
		if out, err := exec.Command("sh", "-c", script).CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
	}
	run() // a site without a page cache: nothing is made
	if _, err := os.Stat(filepath.Join(dir, "c")); err == nil {
		t.Error("a folder was made for a site without a page cache")
	}
	_ = os.Mkdir(filepath.Join(dir, "c"), 0o700)
	run()
	b, _ := os.ReadFile(filepath.Join(dir, "c", "changed"))
	at, err := strconv.ParseFloat(strings.TrimSpace(string(b)), 64)
	if now := float64(time.Now().UnixMicro()) / 1e6; err != nil || at > now+5 || at < now-5 { // either way: the clock of a machine may be set back in between
		t.Errorf("time of the change: %q", b)
	}
}
