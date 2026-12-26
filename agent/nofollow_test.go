package main

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestReadFileNoFollowRefusesSymlinkAndPipe(t *testing.T) {
	dir := t.TempDir()
	secret := filepath.Join(dir, "host-secret")
	if err := os.WriteFile(secret, []byte("root only"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "wp-config.php")
	if err := os.Symlink(secret, link); err != nil {
		t.Fatal(err)
	}
	if _, err := readFileNoFollow(link); err == nil {
		t.Fatal("a symbolic link must not be read")
	}
	pipe := filepath.Join(dir, "pipe")
	if err := syscall.Mkfifo(pipe, 0o600); err != nil {
		t.Skip("mkfifo unavailable:", err)
	}
	if _, err := readFileNoFollow(pipe); err == nil {
		t.Fatal("a named pipe must not be read")
	}
}

func TestWriteFileNoFollowNeverWritesThroughSymlink(t *testing.T) {
	dir := t.TempDir()
	secret := filepath.Join(dir, "host-file")
	if err := os.WriteFile(secret, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "wp-config.php")
	if err := os.Symlink(secret, link); err != nil {
		t.Fatal(err)
	}
	if err := writeFileNoFollow(link, []byte("overwritten"), 0o640); err == nil {
		t.Fatal("writing through a symbolic link must fail")
	}
	if b, _ := os.ReadFile(secret); string(b) != "original" {
		t.Fatalf("the link target was changed: %q", b)
	}
	regular := filepath.Join(dir, "regular.php")
	if err := writeFileNoFollow(regular, []byte("<?php"), 0o640); err != nil {
		t.Fatal(err)
	}
	if b, err := readFileNoFollow(regular); err != nil || string(b) != "<?php" {
		t.Fatalf("regular file round trip: %q %v", b, err)
	}
}

func TestWPConfigApplyRefusesSymlinkedConfig(t *testing.T) {
	a, _, vol := newTestAgent(t)
	secret := filepath.Join(t.TempDir(), "shadow")
	if err := os.WriteFile(secret, []byte("define('DB_PASSWORD', 'host');"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(filepath.Join(vol, "wp-config.php"))
	if err := os.Symlink(secret, filepath.Join(vol, "wp-config.php")); err != nil {
		t.Fatal(err)
	}
	_, err := a.wpConfigApply("boutique", []wpConfigChange{{Name: "WP_DEBUG", Type: "constant", Value: "true", Raw: true}})
	if err == nil || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("a symlinked wp-config.php must be refused before anything runs, got %v", err)
	}
}
