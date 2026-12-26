package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const (
	hashA = "aa00000000000000000000000000000000000000000000000000000000000001"
	hashB = "bb00000000000000000000000000000000000000000000000000000000000002"
)

func writeMail(t *testing.T, root, hash, body string) {
	t.Helper()
	dir := filepath.Join(root, "messages", hash[:2])
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, hash+".eml.gz"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

// Real restic: a mailbox is saved, a message is deleted, then brought back alone, then with all the others.
func TestMailBackupAndRestore(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, _, _ := newTestAgent(t)
	root := filepath.Join(a.mailWorkDir(), "backups", "7")
	if _, err := a.mailBackup(7, "ama@cabinet.ci", nil); err == nil {
		t.Fatal("a mailbox without a copy cannot be saved")
	}
	writeMail(t, root, hashA, "first")
	writeMail(t, root, hashB, "second")
	if err := os.WriteFile(filepath.Join(root, "manifest.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	snap, err := a.mailBackup(7, "ama@cabinet.ci", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(root, "messages", "aa")); err != nil {
		t.Fatal(err)
	}

	one, err := a.mailRestore(snap.SnapshotRef, []string{hashA}, nil)
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(a.mailWorkDir(), one.Dir, "messages", "aa", hashA+".eml.gz"))
	if err != nil || string(got) != "first" {
		t.Fatalf("message not brought back: %q %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(a.mailWorkDir(), one.Dir, "messages", "bb")); !os.IsNotExist(err) {
		t.Fatal("only the message asked for must be brought back")
	}
	if _, err := os.Stat(filepath.Join(root, "messages", "aa")); !os.IsNotExist(err) {
		t.Fatal("the panel's copy must not change")
	}

	all, err := a.mailRestore(snap.SnapshotRef, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, h := range []string{hashA, hashB} {
		if _, err := os.Stat(filepath.Join(a.mailWorkDir(), all.Dir, "messages", h[:2], h+".eml.gz")); err != nil {
			t.Fatal(err)
		}
	}
}

func TestMailBackupRefusesOtherPaths(t *testing.T) {
	a, _, _ := newTestAgent(t)
	for _, addr := range []string{"", "a b@c.ci", "--tag=x", "a@b.ci\nx"} {
		if _, err := a.mailBackup(1, addr, nil); err == nil || !strings.Contains(err.Error(), "invalid mailbox") {
			t.Fatalf("address %q accepted: %v", addr, err)
		}
	}
	if _, err := a.mailBackup(0, "a@b.ci", nil); err == nil {
		t.Fatal("mailbox 0 accepted")
	}
	for _, h := range []string{"../../etc/passwd", "AA", hashA + "/.."} {
		if _, err := a.mailRestore("0123456789", []string{h}, nil); err == nil || !strings.Contains(err.Error(), "invalid message reference") {
			t.Fatalf("reference %q accepted: %v", h, err)
		}
	}
	if _, err := a.mailRestore("latest", nil, nil); err == nil {
		t.Fatal("only a snapshot id is accepted")
	}
}

// A backup of a site is never unpacked in the folder of the mailboxes.
func TestMailRestoreRefusesASiteBackup(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, fr, _ := newTestAgent(t)
	fr.sql["navirack_boutique"] = sampleDump
	snap, err := a.backup("boutique", "navirack_boutique", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(a.mailWorkDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := a.mailRestore(snap.SnapshotRef, nil, nil); err == nil || !strings.Contains(err.Error(), "not one of a mailbox") {
		t.Fatalf("got %v", err)
	}
}
