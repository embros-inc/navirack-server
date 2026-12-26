package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// clamRunner answers clamscan from a script and hands everything else to the fake runner.
type clamRunner struct {
	*fakeRunner
	clam  func(c Cmd) Result
	scans [][]string
}

func (r *clamRunner) Run(c Cmd) (Result, error) {
	if c.Name == "clamscan" {
		r.scans = append(r.scans, c.Args)
		return r.clam(c), nil
	}
	return r.fakeRunner.Run(c)
}

func withClamscan(t *testing.T, present bool) {
	t.Helper()
	old := lookPath
	lookPath = func(f string) (string, error) {
		if f == "clamscan" {
			if present {
				return "/usr/bin/clamscan", nil
			}
			return "", errors.New("not found")
		}
		return old(f)
	}
	t.Cleanup(func() { lookPath = old })
}

// One ClamAV run for the whole server: the signatures are loaded once, each site gets its own detections.
func TestScanMalwareManyOneRun(t *testing.T) {
	withClamscan(t, true)
	a, fr, vol := newTestAgent(t)
	vol2 := filepath.Join(filepath.Dir(vol), "blog")
	os.MkdirAll(vol2, 0o755)
	os.WriteFile(filepath.Join(vol2, "evil.php"), []byte("x"), 0o644)
	fr.volume["navirack_vol_blog"] = vol2
	cr := &clamRunner{fakeRunner: fr, clam: func(c Cmd) Result {
		// A folder of "boutique" whose name holds a line break and the path of the other site: a forged line of output.
		names := c.Args[len(c.Args)-2:]
		return Result{ExitCode: 1, Stdout: []byte(names[1] + "/evil.php: Php.Webshell-1 FOUND\n" + names[0] + "/a\n" + vol2 + "/index.php: Eicar FOUND\n")}
	}}
	a.run = cr
	res, err := a.scanMalwareMany([]string{"boutique", "blog", "absent"})
	if err != nil {
		t.Fatal(err)
	}
	if len(cr.scans) != 1 || !strings.HasSuffix(cr.scans[0][len(cr.scans[0])-2], "-boutique") || !strings.HasSuffix(cr.scans[0][len(cr.scans[0])-1], "-blog") {
		t.Fatalf("one run over both volumes expected: %v", cr.scans)
	}
	if left, _ := filepath.Glob(filepath.Join(a.cfg.DataDir, "antivirus-*")); len(left) != 0 {
		t.Fatalf("links left behind: %v", left)
	}
	if _, err := os.Stat(filepath.Join(vol2, "evil.php")); err != nil {
		t.Fatal("removing the links must not touch the sites", err)
	}
	if len(res.Results["boutique"]) != 0 || len(res.Results["blog"]) != 1 || res.Results["blog"][0].Path != "/evil.php" {
		t.Fatalf("%+v", res.Results)
	}
	if res.Skipped["absent"] == "" {
		t.Fatalf("a missing volume is reported, not fatal: %+v", res.Skipped)
	}
}

// mount is the name the container gives the scanned volume (read-only).
func mount(args []string) string {
	for _, x := range args {
		if p := strings.Split(x, ":"); len(p) == 3 && strings.HasPrefix(p[1], "/scan/") && p[2] == "ro" {
			return p[1]
		}
	}
	return ""
}

// Without ClamAV on the host, a throwaway container scans the volumes read-only.
func TestScanMalwareContainerFallback(t *testing.T) {
	a, fr, vol := newTestAgent(t)
	withClamscan(t, false)
	os.MkdirAll(filepath.Join(vol, "wp-content", "uploads"), 0o755)
	os.WriteFile(filepath.Join(vol, "wp-content", "uploads", "x.php"), []byte("evil"), 0o644)
	var run []string
	fr.docker = func(c Cmd) (Result, bool) {
		switch c.Args[0] {
		case "rm":
			return Result{}, true
		case "run":
			run = c.Args
			return Result{ExitCode: 1, Stdout: []byte(mount(c.Args) + "/wp-content/uploads/x.php: Php.Webshell-1 FOUND\n")}, true
		}
		return Result{}, false
	}
	d, err := a.scanMalware("boutique")
	if err != nil {
		t.Fatal(err)
	}
	if m := mount(run); m == "" || m == "/scan/boutique" || !contains(run, clamavImage) {
		t.Fatalf("read-only mount of the volume expected: %v", run)
	}
	if len(d) != 1 || d[0].Path != "/wp-content/uploads/x.php" || d[0].Sha256 == "" {
		t.Fatalf("%+v", d)
	}
}

func TestScanMalwareClearErrors(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	withClamscan(t, true)
	for _, c := range []struct {
		r    Result
		want string
	}{
		{Result{ExitCode: 2, Stderr: []byte("LibClamAV Error: cli_loaddbdir(): No supported database files found in /var/lib/clamav")}, "no signatures"},
		{Result{ExitCode: -1}, "not enough memory"},
		{Result{ExitCode: 2, Stderr: []byte("Can't open /etc/clamav/clamd.conf")}, "clamscan: Can't open"},
		{Result{ExitCode: 2, Stderr: []byte("SITE/broken-link: Can't access file")}, ""}, // unreadable file only: not fatal
	} {
		a.run = &clamRunner{fakeRunner: fr, clam: func(run Cmd) Result {
			r := c.r
			r.Stderr = []byte(strings.Replace(string(r.Stderr), "SITE", run.Args[len(run.Args)-1], 1))
			return r
		}}
		_, err := a.scanMalware("boutique")
		if c.want == "" {
			if err != nil {
				t.Fatalf("unreadable file must not fail the scan: %v", err)
			}
			continue
		}
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Fatalf("want %q, got %v", c.want, err)
		}
	}
}

// Heavy tools leave the agent's unit (and its 96 MB limit) for a scope of their own.
func TestInScopeWrapsCommand(t *testing.T) {
	old := scopeBin
	scopeBin = func() string { return "/usr/bin/systemd-run" }
	defer func() { scopeBin = old }()
	name, args := inScope("restic", "nice", []string{"-n", "19", "restic", "backup"})
	if name != "/usr/bin/systemd-run" || args[0] != "--scope" || !contains(args, "nice") || args[len(args)-1] != "backup" {
		t.Fatal(name, args)
	}
	scopeBin = func() string { return "" }
	if name, _ := inScope("restic", "restic", nil); name != "restic" {
		t.Fatal(name)
	}
}
