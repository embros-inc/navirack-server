package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// What the shell of a site may do is decided by these options: none may go missing.
func TestSiteTerminalContainer(t *testing.T) {
	a, _, _ := newTestAgent(t)
	x := termArgs{Session: "0123456789abcdef01234567", EnvSlug: "kone-vitrine"}
	args := siteTermArgs(a.cfg, x, siteTermSpec{cid: "c1", image: "sha256:abc", user: "33:33", workdir: "/var/www/html", envFile: "/data/env", wp: "/data/tools/wp-1"})
	line := strings.Join(args, " ")
	for _, want := range []string{"run --rm -i -t --name navirack_term_0123456789abcdef01234567", "--volumes-from c1", "--network container:c1", "--user 33:33",
		"--cap-drop ALL", "--security-opt no-new-privileges", "--memory 512m", "--pids-limit 256", "--pull never", "navirack.role=terminal",
		"--env-file /data/env", "dst=/usr/local/bin/wp,readonly", "--entrypoint sh sha256:abc -c"} {
		if !strings.Contains(line, want) {
			t.Errorf("missing %q in %s", want, line)
		}
	}
	for _, never := range []string{"--privileged", "docker.sock", "--publish", " -p ", "--pid ", "--cap-add"} {
		if strings.Contains(line, never) {
			t.Errorf("%q in %s", never, line)
		}
	}
	// Its container is never taken for the site's.
	if id := pickContainer("t1\t"+siteTermName(x.Session)+"\tterminal\t\n", x.EnvSlug); id != "" {
		t.Errorf("terminal taken for the site: %s", id)
	}
}

func TestSiteTerminalNeedsARunningSite(t *testing.T) {
	a, f, _ := newTestAgent(t)
	f.docker = func(c Cmd) (Result, bool) { return Result{}, c.Args[0] == "ps" }
	if err := a.openSiteTerm(termArgs{Session: "0123456789abcdef01234567", EnvSlug: "kone-vitrine"}); err != errSiteNotRunning {
		t.Fatal(err)
	}
	if err := a.openSiteTerm(termArgs{Session: "0123456789abcdef01234567", EnvSlug: "../etc"}); err == nil {
		t.Fatal("invalid slug accepted")
	}
}

// A folder owned by root never makes the terminal run as root.
func TestSiteTerminalOwner(t *testing.T) {
	a, f, _ := newTestAgent(t)
	a.cfg.SiteUID = 33
	dir := t.TempDir()
	f.volume = map[string]string{a.volumeName("s"): dir}
	if os.Geteuid() != 0 {
		t.Skip("needs root to change owners")
	}
	if got := a.siteOwner("s"); got != "33:33" {
		t.Fatal(got)
	}
	if err := os.Chown(dir, 1000, 1000); err != nil {
		t.Fatal(err)
	}
	if got := a.siteOwner("s"); got != "1000:1000" {
		t.Fatal(got)
	}
}

// Containers left by a former agent are removed; those of an open session are kept.
func TestSweepSiteTerminals(t *testing.T) {
	a, f, _ := newTestAgent(t)
	kept, lost := "aaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbb"
	termsMu.Lock()
	terms[kept] = &hostTerm{site: "s", seen: time.Now()}
	termsMu.Unlock()
	defer func() { termsMu.Lock(); delete(terms, kept); termsMu.Unlock() }()
	var removed []string
	f.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "rm" {
			removed = append(removed, c.Args[2])
			return Result{}, true
		}
		return Result{Stdout: []byte(siteTermName(kept) + "\n" + siteTermName(lost) + "\n")}, c.Args[0] == "ps"
	}
	a.sweepSiteTerms()
	if len(removed) != 1 || removed[0] != siteTermName(lost) {
		t.Fatal(removed)
	}
}

func TestWpProgramIsTakenOnce(t *testing.T) {
	a, f, _ := newTestAgent(t)
	copies := 0
	f.docker = func(c Cmd) (Result, bool) {
		switch c.Args[0] {
		case "image":
			return Result{Stdout: []byte("sha256:0123456789abcdef\n")}, true
		case "cp":
			copies++
			os.WriteFile(c.Args[3], []byte("phar"), 0o600)
		}
		return Result{}, true
	}
	want := filepath.Join(a.cfg.DataDir, "tools", "wp-0123456789ab")
	for i := 0; i < 2; i++ {
		if got := a.wpProgram(); got != want {
			t.Fatal(got)
		}
	}
	if fi, _ := os.Stat(want); copies != 1 || fi.Mode().Perm() != 0o755 {
		t.Fatal(copies, fi.Mode())
	}
}

// Only a folder still owned by root is handed over, by a container that sees the site alone.
func TestOwnStaticFolder(t *testing.T) {
	a, f, _ := newTestAgent(t)
	a.cfg.SiteUID = 33
	if os.Geteuid() != 0 {
		t.Skip("needs root to change owners")
	}
	dir := t.TempDir()
	f.volume = map[string]string{a.volumeName("s"): dir}
	var runs []string
	f.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "run" {
			runs = append(runs, strings.Join(c.Args, " "))
			return Result{}, true
		}
		return Result{}, false
	}
	a.ownStaticFolder("s", "c1", "sha256:abc")
	if len(runs) != 1 || !strings.Contains(runs[0], "--volumes-from c1 --network none") || !strings.Contains(runs[0], "--cap-drop ALL") || !strings.Contains(runs[0], "chown -h 33:33") {
		t.Fatal(runs)
	}
	if err := os.Chown(dir, 33, 33); err != nil {
		t.Fatal(err)
	}
	a.ownStaticFolder("s", "c1", "sha256:abc")
	if len(runs) != 1 {
		t.Fatal(runs)
	}
}
