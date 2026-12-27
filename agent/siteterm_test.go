package main

import (
	"os"
	"os/exec"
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

// The files are handed over by the agent alone: no program of the site's image runs for it, and links are not followed.
func TestOwnStaticFolder(t *testing.T) {
	a, f, _ := newTestAgent(t)
	a.cfg.SiteUID = 33
	if os.Geteuid() != 0 {
		t.Skip("needs root to change owners")
	}
	dir, outside := t.TempDir(), t.TempDir()
	f.volume = map[string]string{a.volumeName("s"): dir}
	secret := filepath.Join(outside, "secret")
	os.WriteFile(secret, []byte("x"), 0o600)
	os.MkdirAll(filepath.Join(dir, "a", "b"), 0o755)
	os.WriteFile(filepath.Join(dir, "a", "b", "index.html"), []byte("x"), 0o644)
	// Made by the file manager: the outer folder is the site's, the one inside is not.
	os.Chown(filepath.Join(dir, "a"), 33, 33)
	os.Symlink(outside, filepath.Join(dir, "folder-link"))
	os.Symlink(secret, filepath.Join(dir, "file-link"))
	f.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "run" {
			t.Errorf("a container was started: %v", c.Args)
		}
		return Result{}, false
	}
	owner := func(p string) int {
		fi, err := os.Lstat(p)
		if err != nil {
			t.Fatal(err)
		}
		u, _ := ownerOf(fi)
		return u
	}
	a.ownStaticFolder("s")
	for _, p := range []string{".", "a", "a/b", "a/b/index.html", "folder-link", "file-link"} {
		if u := owner(filepath.Join(dir, p)); u != 33 {
			t.Errorf("%s belongs to %d", p, u)
		}
	}
	for _, p := range []string{outside, secret} {
		if u := owner(p); u != 0 {
			t.Errorf("%s, outside the site, was given to %d", p, u)
		}
	}
	// Already the site's: left as it is.
	os.WriteFile(filepath.Join(dir, "later"), nil, 0o644)
	a.ownStaticFolder("s")
	if u := owner(filepath.Join(dir, "later")); u != 0 {
		t.Fatal(u)
	}
}

func startSleep(t *testing.T, id, site string) *hostTerm {
	t.Helper()
	if err := startTerm(termArgs{Session: id, Cols: 80, Rows: 24}, exec.Command("sleep", "60"), site, nil, nil); err != nil {
		t.Skip("no terminal here: ", err)
	}
	termsMu.Lock()
	defer termsMu.Unlock()
	return terms[id]
}

func ended(x *hostTerm) bool {
	select {
	case <-x.done:
		return true
	case <-time.After(5 * time.Second):
		return false
	}
}

// A session nobody reads any more is really ended, not only forgotten.
func TestIdleTerminalIsStopped(t *testing.T) {
	x := startSleep(t, "cccccccccccccccccccccccc", "s")
	x.mu.Lock()
	x.seen = time.Now().Add(-2 * termIdle)
	x.mu.Unlock()
	termsMu.Lock()
	reapTermsLocked()
	termsMu.Unlock()
	if !ended(x) {
		t.Fatal("its command still runs")
	}
}

// Stopping or replacing a site ends its terminals only, removes containers without a session, and lets none in meanwhile.
func TestCloseSiteTerminals(t *testing.T) {
	a, f, _ := newTestAgent(t)
	mine, other := startSleep(t, "dddddddddddddddddddddddd", "s"), startSleep(t, "eeeeeeeeeeeeeeeeeeeeeeee", "other")
	defer closeHostTerm("eeeeeeeeeeeeeeeeeeeeeeee")
	orphan := siteTermName("ffffffffffffffffffffffff")
	left := orphan + "\n"
	f.docker = func(c Cmd) (Result, bool) {
		switch c.Args[0] {
		case "ps":
			for _, x := range c.Args {
				if strings.Contains(x, roleTerminal) {
					return Result{Stdout: []byte(left)}, true
				}
			}
			return Result{Stdout: []byte("c1\t" + containerName("s") + "\t\t\n")}, true
		case "inspect":
			return Result{Stdout: []byte("sha256:abc\t/app\n")}, true
		case "rm":
			if c.Args[2] == orphan {
				left = ""
			}
			return Result{}, true
		}
		return Result{}, true
	}
	reopen := a.closeSiteTerms("s")
	if !ended(mine) || left != "" {
		t.Fatal("something of the site is still open", left)
	}
	select {
	case <-other.done:
		t.Fatal("the terminal of another site was closed")
	default:
	}
	x := termArgs{Session: "abababababababababababab", EnvSlug: "s"}
	if err := a.openSiteTerm(x); err != errSiteChanging {
		t.Fatal(err)
	}
	reopen()
	if len(siteClosing) != 0 {
		t.Fatal(siteClosing)
	}
	// Prepared before the site changed, ready after: refused as well.
	inspect := f.docker
	f.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "inspect" {
			f.docker = inspect
			a.closeSiteTerms("s")()
		}
		return inspect(c)
	}
	if err := a.openSiteTerm(x); err != errSiteChanging {
		t.Fatal(err)
	}
}
