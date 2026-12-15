package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func withScanEnv(t *testing.T, host bool, free int) {
	t.Helper()
	h, f := hostClamscan, freeMemMb
	hostClamscan = func() bool { return host }
	freeMemMb = func() int { return free }
	t.Cleanup(func() { hostClamscan, freeMemMb = h, f })
}

func TestScanManyInOneContainer(t *testing.T) {
	withScanEnv(t, false, 4000)
	a, fr, vol := newTestAgent(t)
	vol2 := filepath.Join(a.cfg.DataDir, "volumes", "blog")
	os.MkdirAll(filepath.Join(vol2, "wp-content", "uploads"), 0o755)
	os.WriteFile(filepath.Join(vol2, "wp-content", "uploads", "x.php"), []byte("evil"), 0o644)
	fr.volume["navirack_vol_blog"] = vol2
	runs := 0
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] != "run" {
			return Result{}, c.Args[0] == "rm"
		}
		runs++
		j := strings.Join(c.Args, " ")
		for _, want := range []string{vol + ":/scan/boutique:ro", vol2 + ":/scan/blog:ro", "navirack-clamav-db:/var/lib/clamav", "--cpus 1", "FRESH=1"} {
			if !strings.Contains(j, want) {
				t.Fatalf("missing %q in %s", want, j)
			}
		}
		return Result{ExitCode: 1, Stdout: []byte("/scan/blog/wp-content/uploads/x.php: Php.Webshell-1 FOUND\n")}, true
	}
	rep, err := a.scanMalwareMany([]string{"boutique", "blog", "ghost", "blog"})
	if err != nil {
		t.Fatal(err)
	}
	if runs != 1 || rep.Engine != "container" {
		t.Fatalf("runs=%d engine=%s", runs, rep.Engine)
	}
	if len(rep.Detections["boutique"]) != 0 || len(rep.Detections["blog"]) != 1 || rep.Detections["blog"][0].Path != "/wp-content/uploads/x.php" || len(rep.Detections["blog"][0].Sha256) != 64 {
		t.Fatalf("%+v", rep.Detections)
	}
	if rep.Skipped["ghost"] == "" {
		t.Fatal("a site without volume is reported as skipped")
	}
	// Signatures refreshed: no freshclam on the next run.
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "run" && strings.Contains(strings.Join(c.Args, " "), "FRESH=1") {
			t.Fatal("freshclam must not run again within the interval")
		}
		return Result{}, c.Args[0] == "run" || c.Args[0] == "rm"
	}
	if _, err := a.scanMalware("boutique"); err != nil {
		t.Fatal(err)
	}
}

func TestScanRefusedWithoutMemory(t *testing.T) {
	withScanEnv(t, false, 500)
	a, _, _ := newTestAgent(t)
	if _, err := a.scanMalware("boutique"); err == nil || !strings.Contains(err.Error(), "free memory") {
		t.Fatal(err)
	}
}

func TestScanHostClamscanErrors(t *testing.T) {
	withScanEnv(t, true, 0)
	a, fr, vol := newTestAgent(t)
	var got Cmd
	res := Result{ExitCode: 2, Stderr: []byte("LibClamAV Error: cli_loaddbdir(): No supported database files found in /var/lib/clamav\nERROR: Can't open file or directory\n")}
	a.run = runnerFunc(func(c Cmd) (Result, error) {
		if c.Name == "clamscan" || strings.HasSuffix(c.Name, "systemd-run") {
			got = c
			return res, nil
		}
		return fr.Run(c)
	})
	if _, err := a.scanMalware("boutique"); err == nil || !strings.Contains(err.Error(), "No supported database") {
		t.Fatal(err)
	}
	if !got.Background || got.Args[len(got.Args)-1] != vol {
		t.Fatalf("%+v", got)
	}
	// Only an unreadable file: the scan still counts.
	res = Result{ExitCode: 2, Stderr: []byte("LibClamAV Warning: x\nERROR: Can't open file " + vol + "/locked.php\n")}
	if _, err := a.scanMalware("boutique"); err != nil {
		t.Fatal(err)
	}
	res = Result{ExitCode: 137}
	if _, err := a.scanMalware("boutique"); err == nil || !strings.Contains(err.Error(), "memory") {
		t.Fatal(err)
	}
}

type runnerFunc func(Cmd) (Result, error)

func (f runnerFunc) Run(c Cmd) (Result, error) { return f(c) }
