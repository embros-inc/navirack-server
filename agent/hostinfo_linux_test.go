package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestHostInfo(t *testing.T) {
	dir := t.TempDir()
	write := func(name, s string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("loadavg", "0.125 1.5 2 1/234 5678\n")
	write("meminfo", "MemTotal:        8048640 kB\nMemFree:          100000 kB\nMemAvailable:    4024320 kB\n")
	write("uptime", "7380.55 12000.00\n")
	oldProc, oldDisk := procRoot, diskPath
	procRoot, diskPath = dir, dir
	defer func() { procRoot, diskPath = oldProc, oldDisk }()

	h, err := (&Agent{}).hostInfo()
	if err != nil {
		t.Fatal(err)
	}
	if h.Load != [3]float64{0.13, 1.5, 2} {
		t.Errorf("load = %v", h.Load)
	}
	if h.MemTotalMB != 7860 || h.MemFreeMB != 3930 {
		t.Errorf("mem = %d / %d", h.MemFreeMB, h.MemTotalMB)
	}
	if h.UptimeH != 2 {
		t.Errorf("uptime = %d", h.UptimeH)
	}
	if h.CPUs < 1 || h.Disk == nil {
		t.Errorf("cpus = %d, disk = %v", h.CPUs, h.Disk)
	}
}

func TestParseMeminfoWithoutAvailable(t *testing.T) {
	total, free := parseMeminfo([]byte("MemTotal: 2048000 kB\nMemFree: 1024000 kB\n"))
	if total != 2000 || free != 1000 {
		t.Errorf("got %d / %d", free, total)
	}
}
