package main

import (
	"strings"
	"testing"
)

func TestReclaimedMb(t *testing.T) {
	cases := map[string]float64{
		"Deleted Images:\nsha256:abc\n\nTotal reclaimed space: 1.5GB": round1(1.5e9 / 1048576),
		"Total reclaimed space: 0B":                                   0,
		"Total reclaimed space: 512kB":                                round1(512e3 / 1048576),
		"Total:\treclaimed nothing":                                   0,
		"Total reclaimed space: 2.5 MB":                               round1(2.5e6 / 1048576),
	}
	for in, want := range cases {
		if got := reclaimedMb(in); got != want {
			t.Errorf("%q: got %v want %v", in, got, want)
		}
	}
}

func withDisk(t *testing.T, pcts ...float64) {
	t.Helper()
	old := statfsPct
	i := 0
	statfsPct = func(string) (float64, error) {
		v := pcts[len(pcts)-1]
		if i < len(pcts) {
			v = pcts[i]
		}
		i++
		return v, nil
	}
	t.Cleanup(func() { statfsPct = old })
}

func TestDockerCleanupSkipsBelowThreshold(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	withDisk(t, 40)
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "info" {
			return Result{Stdout: []byte("/var/lib/docker\n")}, true
		}
		return Result{}, false
	}
	r, err := a.dockerCleanup(80, 24)
	if err != nil || !r.Skipped || r.DiskPctBefore != 40 {
		t.Fatalf("%+v %v", r, err)
	}
	for _, c := range fr.calls {
		if c.Name == "docker" && (c.Args[0] == "image" || c.Args[0] == "builder" || c.Args[0] == "container") {
			t.Fatalf("pruned below the threshold: %v", c.Args)
		}
	}
}

func TestDockerCleanupNeverPrunesTaggedImagesOrVolumes(t *testing.T) {
	a, fr := diskTest(t, quickAnswers(false), oneDisk)
	a.cfg.Engine.Builder = ""
	withDisk(t, 91, 70)
	fr.docker = func(c Cmd) (Result, bool) {
		switch c.Args[0] {
		case "info":
			return Result{Stdout: []byte("/var/lib/docker\n")}, true
		case "image":
			return Result{Stdout: []byte("Total reclaimed space: 1GB\n")}, true
		case "builder":
			return Result{Stdout: []byte("Total reclaimed space: 500MB\n")}, true
		case "container":
			return Result{ExitCode: 1, Stderr: []byte("daemon busy")}, true
		}
		return Result{}, false
	}
	r, err := a.dockerCleanup(80, 48)
	if err != nil || r.Skipped || r.DiskPctBefore != 91 || r.DiskPctAfter != 70 {
		t.Fatalf("%+v %v", r, err)
	}
	if want := round1(1e9/1048576 + 500e6/1048576); r.ReclaimedMb != want {
		t.Fatalf("reclaimed %v, want %v", r.ReclaimedMb, want)
	}
	if !strings.Contains(strings.Join(r.Steps, ";"), "daemon busy") {
		t.Fatalf("a failed step must be reported: %v", r.Steps)
	}
	for _, c := range fr.calls {
		if c.Name != "docker" {
			continue
		}
		j := strings.Join(c.Args, " ")
		if contains(c.Args, "-a") || contains(c.Args, "--all") || strings.HasPrefix(j, "volume prune") || strings.HasPrefix(j, "system prune") {
			t.Fatalf("cleanup must never remove tagged images or volumes: %s", j)
		}
		if c.Args[0] == "builder" && !contains(c.Args, "until=48h") {
			t.Fatalf("build cache window not applied: %s", j)
		}
		if c.Args[0] == "container" && !contains(c.Args, "label=managed-by=navirack-agent") {
			t.Fatalf("container prune must only touch tool containers: %s", j)
		}
	}
}

func volumeDocker(inUse string) func(c Cmd) (Result, bool) {
	return func(c Cmd) (Result, bool) {
		a := c.Args
		switch {
		case a[0] == "volume" && a[1] == "ls":
			return Result{Stdout: []byte("navirack_vol_old\nnavirack_vol_live\n")}, true
		case a[0] == "ps" && contains(a, "{{.Mounts}}"):
			return Result{Stdout: []byte(inUse + "\n")}, true
		case a[0] == "volume" && a[1] == "inspect" && strings.Contains(strings.Join(a, " "), labelEnv+`"}}|`):
			slug := strings.TrimPrefix(a[len(a)-1], "navirack_vol_")
			return Result{Stdout: []byte(slug + "||2026-12-01T00:00:00Z\n")}, true
		case a[0] == "volume" && a[1] == "inspect":
			return Result{Stdout: []byte("true\n")}, true
		case a[0] == "volume" && a[1] == "rm":
			return Result{}, true
		}
		return Result{}, false
	}
}

func TestDockerVolumesAndRemoval(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = volumeDocker("navirack_vol_live,other")
	vols, err := a.dockerVolumes()
	if err != nil || len(vols) != 2 {
		t.Fatalf("%+v %v", vols, err)
	}
	if vols[0].Env != "old" || vols[0].InUse || !vols[1].InUse {
		t.Fatalf("%+v", vols)
	}
	if err := a.dockerVolumeRemove("navirack_vol_live"); err == nil {
		t.Fatal("a mounted volume must not be removed")
	}
	if err := a.dockerVolumeRemove("../etc"); err == nil {
		t.Fatal("invalid name accepted")
	}
	if err := a.dockerVolumeRemove("navirack_vol_old"); err != nil {
		t.Fatal(err)
	}
	last := fr.calls[len(fr.calls)-1]
	if strings.Join(last.Args, " ") != "volume rm navirack_vol_old" {
		t.Fatalf("%v", last.Args)
	}
}

func TestDockerVolumeRemoveRefusesForeignVolumes(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "volume" && c.Args[1] == "inspect" {
			return Result{Stdout: []byte("\n")}, true
		}
		return Result{}, false
	}
	if err := a.dockerVolumeRemove("postgres_data"); err == nil || !strings.Contains(err.Error(), "not created by Navirack") {
		t.Fatalf("%v", err)
	}
}

func TestDockerVolumesFailsClosedWithoutMounts(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "volume" && c.Args[1] == "ls" {
			return Result{Stdout: []byte("navirack_vol_old\n")}, true
		}
		if c.Args[0] == "ps" {
			return Result{ExitCode: 1}, true
		}
		return Result{}, false
	}
	if _, err := a.dockerVolumes(); err == nil {
		t.Fatal("without the mount list every volume would look unused")
	}
}

func TestEnvContainersSumsUsage(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = func(c Cmd) (Result, bool) {
		x := c.Args
		switch {
		case x[0] == "ps" && contains(x, "-q"):
			return Result{Stdout: []byte("c1\nc2\n")}, true
		case x[0] == "inspect":
			return Result{Stdout: []byte("/boutique-app|app\n/boutique-db|db\n")}, true
		case x[0] == "stats":
			return Result{Stdout: []byte(`{"Name":"boutique-app","CPUPerc":"12.5%","MemUsage":"100MiB / 512MiB","NetIO":"2MB / 1MB","BlockIO":"0B / 0B"}` + "\n" +
				`{"Name":"boutique-db","CPUPerc":"3%","MemUsage":"50MiB / 256MiB","NetIO":"1MB / 2MB","BlockIO":"1MB / 4MB"}` + "\n")}, true
		case x[0] == "volume" && x[1] == "inspect":
			return Result{ExitCode: 1}, true
		}
		return Result{}, false
	}
	u, err := a.usage("boutique")
	if err != nil {
		t.Fatal(err)
	}
	if len(u.Containers) != 2 || u.Containers[1].Role != "db" || u.CPUPct != 15.5 || u.MemMb != 150 {
		t.Fatalf("%+v", u)
	}
	if want := round1(3e6 / 1048576); u.NetRxMb != want || u.NetTxMb != want {
		t.Fatalf("net %v/%v want %v", u.NetRxMb, u.NetTxMb, want)
	}
	if _, err := a.envContainers("../x"); err == nil {
		t.Fatal("invalid slug accepted")
	}
}
