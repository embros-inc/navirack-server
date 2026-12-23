package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestBrowseAndRestoreOnePath(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, _, vol := newTestAgent(t)
	os.MkdirAll(filepath.Join(vol, "wp-content", "uploads"), 0o755)
	os.WriteFile(filepath.Join(vol, "wp-content", "uploads", "logo.png"), []byte("png-v1"), 0o644)
	uploads := filepath.Join(vol, "wp-content", "uploads")
	if os.Getuid() == 0 {
		_ = os.Chown(filepath.Dir(uploads), 33, 33)
		_ = os.Chown(uploads, 33, 33)
	}
	_ = os.Chmod(uploads, 0o775)
	logo := filepath.Join(uploads, "logo.png")
	_ = os.Chmod(logo, 0o664)
	// The site writes in its folders: one that came back as root's would refuse its uploads.
	sameAccess := func(before os.FileInfo) {
		t.Helper()
		after, err := os.Stat(uploads)
		if err != nil {
			t.Fatal(err)
		}
		want, _ := ownerOf(before)
		if got, _ := ownerOf(after); got != want || after.Mode() != before.Mode() {
			t.Fatalf("uploads came back as uid %d %s, it was uid %d %s", got, after.Mode(), want, before.Mode())
		}
		if fi, err := os.Stat(logo); err != nil || fi.Mode().Perm() != 0o664 {
			t.Fatalf("logo.png came back as %v (%v), it was 0664", fi, err)
		}
	}
	access, err := os.Stat(uploads)
	if err != nil {
		t.Fatal(err)
	}
	snap, err := a.backup("boutique", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	root, err := a.snapshotList(snap.SnapshotRef, "/", nil)
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]string{}
	for _, e := range root {
		names[e.Name] = e.Type
	}
	if names["wp-content"] != "dir" || names["index.php"] != "file" || len(root) != 3 {
		t.Fatalf("root listing %+v", root)
	}
	up, _ := a.snapshotList(snap.SnapshotRef, "/wp-content/uploads", nil)
	if len(up) != 1 || up[0].Name != "logo.png" || up[0].Size != 6 {
		t.Fatalf("uploads listing %+v", up)
	}
	// Damage two things; restore only one of them.
	os.WriteFile(filepath.Join(vol, "wp-content", "uploads", "logo.png"), []byte("broken"), 0o644)
	os.WriteFile(filepath.Join(vol, "index.php"), []byte("changed"), 0o644)
	if err := a.restorePath("boutique", snap.SnapshotRef, "/wp-content/uploads/logo.png", nil); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "wp-content", "uploads", "logo.png")); string(b) != "png-v1" {
		t.Fatalf("not restored: %s", b)
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "index.php")); string(b) != "changed" {
		t.Fatal("other files must not be touched")
	}
	// A whole folder; then refusals.
	os.RemoveAll(filepath.Join(vol, "wp-content"))
	if err := a.restorePath("boutique", snap.SnapshotRef, "/wp-content", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(vol, "wp-content", "uploads", "logo.png")); err != nil {
		t.Fatal("folder not restored")
	}
	sameAccess(access)
	for _, path := range []string{"/wp-content/uploads", "/wp-content/uploads/logo.png"} { // the folder alone, then a file whose folders are gone
		os.RemoveAll(filepath.Join(vol, "wp-content"))
		if err := a.restorePath("boutique", snap.SnapshotRef, path, nil); err != nil {
			t.Fatal(err)
		}
		sameAccess(access)
	}
	if err := a.restorePath("boutique", snap.SnapshotRef, "/", nil); err == nil {
		t.Fatal("root must use the full restore")
	}
	if err := a.restorePath("boutique", snap.SnapshotRef, "/absent.txt", nil); err == nil {
		t.Fatal("missing path accepted")
	}
	if err := a.restorePath("boutique", snap.SnapshotRef, "/../../etc/passwd", nil); err == nil {
		t.Fatal("escape accepted")
	}
}
