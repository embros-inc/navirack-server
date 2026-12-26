package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// Sites from old hosts have names that are not UTF-8: a restore empties the site first, it must then bring them back.
func TestRestoreNamesNotUTF8(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, _, vol := newTestAgent(t)
	dir := filepath.Join(vol, "Cr\xe9ations")
	file := filepath.Join(dir, "\xe9t\xe9.jpg")
	os.MkdirAll(dir, 0o775)
	os.WriteFile(file, []byte("jpg"), 0o644)
	snap, err := a.backup("boutique", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	os.RemoveAll(dir)
	if err := a.restore("boutique", snap.SnapshotRef, "", "", "", false, nil); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(file); string(b) != "jpg" {
		t.Fatal("not restored")
	}
}
