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
		return Result{ExitCode: 1, Stdout: []byte(vol2 + "/evil.php: Php.Webshell-1 FOUND\n")}
	}}
	a.run = cr
	res, err := a.scanMalwareMany([]string{"boutique", "blog", "absent"})
	if err != nil {
		t.Fatal(err)
	}
	if len(cr.scans) != 1 || !contains(cr.scans[0], vol) || !contains(cr.scans[0], vol2) {
		t.Fatalf("one run over both volumes expected: %v", cr.scans)
	}
	if len(res.Results["boutique"]) != 0 || len(res.Results["blog"]) != 1 || res.Results["blog"][0].Path != "/evil.php" {
		t.Fatalf("%+v", res.Results)
	}
	if res.Skipped["absent"] == "" {
		t.Fatalf("a missing volume is reported, not fatal: %+v", res.Skipped)
	}
}

func TestScanMalwareClearErrors(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	withClamscan(t, false)
	if _, err := a.scanMalware("boutique"); err != errNoClamAV {
		t.Fatalf("missing ClamAV: %v", err)
	}
	withClamscan(t, true)
	for _, c := range []struct {
		r    Result
		want string
	}{
		{Result{ExitCode: 2, Stderr: []byte("LibClamAV Error: cli_loaddbdir(): No supported database files found in /var/lib/clamav")}, "no signatures"},
		{Result{ExitCode: -1}, "not enough memory"},
		{Result{ExitCode: 2, Stderr: []byte("Can't access file")}, "clamscan: Can't access file"},
	} {
		a.run = &clamRunner{fakeRunner: fr, clam: func(Cmd) Result { return c.r }}
		if _, err := a.scanMalware("boutique"); err == nil || !strings.Contains(err.Error(), c.want) {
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
