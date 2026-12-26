package main

import (
	"bufio"
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

// hostInfo: the machine's live resources, for the panel's server page. The panel reads them itself
// for its own host (Node's os module); a secondary server answers through this call.
type hostInfo struct {
	Hostname   string     `json:"hostname"`
	CPUs       int        `json:"cpus"`
	Load       [3]float64 `json:"load"`
	MemTotalMB int        `json:"mem_total_mb"`
	MemFreeMB  int        `json:"mem_free_mb"`
	UptimeH    int        `json:"uptime_h"`
	Disk       *diskInfo  `json:"disk"`
	// DNS servers of the machine, as last checked by the agent (resolver.go).
	DNS []dnsServerState `json:"dns"`
}

type diskInfo struct {
	TotalGB int `json:"total_gb"`
	FreeGB  int `json:"free_gb"`
}

var procRoot = "/proc" // overridden in tests
var diskPath = "/"     // overridden in tests

func (a *Agent) hostInfo() (hostInfo, error) {
	h := hostInfo{CPUs: runtime.NumCPU(), DNS: a.resolver().state()}
	h.Hostname, _ = os.Hostname()
	if b, err := os.ReadFile(filepath.Join(procRoot, "loadavg")); err == nil {
		h.Load = parseLoadavg(b)
	}
	if b, err := os.ReadFile(filepath.Join(procRoot, "meminfo")); err == nil {
		h.MemTotalMB, h.MemFreeMB = parseMeminfo(b)
	}
	if b, err := os.ReadFile(filepath.Join(procRoot, "uptime")); err == nil {
		if f := strings.Fields(string(b)); len(f) > 0 {
			if s, err := strconv.ParseFloat(f[0], 64); err == nil {
				h.UptimeH = int(s/3600 + 0.5)
			}
		}
	}
	var st syscall.Statfs_t
	if err := syscall.Statfs(diskPath, &st); err == nil {
		bs := uint64(st.Bsize)
		h.Disk = &diskInfo{TotalGB: int(st.Blocks * bs / 1e9), FreeGB: int(st.Bavail * bs / 1e9)}
	}
	return h, nil
}

// parseLoadavg reads "0.12 0.34 0.56 1/234 5678", rounded to two decimals like the panel.
func parseLoadavg(b []byte) [3]float64 {
	var l [3]float64
	f := strings.Fields(string(b))
	for i := 0; i < 3 && i < len(f); i++ {
		if v, err := strconv.ParseFloat(f[i], 64); err == nil {
			l[i] = float64(int(v*100+0.5)) / 100
		}
	}
	return l
}

// parseMeminfo returns MemTotal and MemAvailable in MiB (MemFree when MemAvailable is missing).
func parseMeminfo(b []byte) (total, free int) {
	vals := map[string]int{}
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		k, v, ok := strings.Cut(sc.Text(), ":")
		if !ok {
			continue
		}
		if f := strings.Fields(v); len(f) > 0 {
			if n, err := strconv.Atoi(f[0]); err == nil {
				vals[k] = n // kB
			}
		}
	}
	free = vals["MemAvailable"]
	if _, ok := vals["MemAvailable"]; !ok {
		free = vals["MemFree"]
	}
	return vals["MemTotal"] / 1024, free / 1024
}
