package main

// Server upkeep the panel schedules or triggers: Docker cleanup (dangling images, old build cache, leftover tool
// containers) when the disk passes a threshold, the list of Navirack volumes so the panel can point out the ones no
// site owns any more, and the per-container figures of a site (processor, memory, network).
//
// Nothing here removes data a site can still use: images a container runs or can restart from are never dangling,
// the rollback images of each site are tagged (kept by pruneImages), and volumes are only removed one by one, on an
// explicit request, when Docker agrees no container (running or stopped) mounts them.

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type cleanupResult struct {
	Skipped       bool     `json:"skipped"`
	DiskPctBefore float64  `json:"diskPctBefore"`
	DiskPctAfter  float64  `json:"diskPctAfter"`
	ReclaimedMb   float64  `json:"reclaimedMb"`
	Steps         []string `json:"steps"`
}

// statfsPct is replaced in tests.
var statfsPct = func(path string) (float64, error) {
	var s syscall.Statfs_t
	if err := syscall.Statfs(path, &s); err != nil {
		return 0, err
	}
	total := float64(s.Blocks) * float64(s.Bsize)
	if total <= 0 {
		return 0, fmt.Errorf("empty file system")
	}
	free := float64(s.Bavail) * float64(s.Bsize)
	return round1(100 * (total - free) / total), nil
}

// dockerRootPct is the fill rate of the file system holding Docker's data (images, build cache, volumes).
func (a *Agent) dockerRootPct() (float64, error) {
	root := "/var/lib/docker"
	if out, err := a.must(Cmd{Name: "docker", Args: []string{"info", "-f", "{{.DockerRootDir}}"}, Timeout: 30 * time.Second}); err == nil {
		if p := strings.TrimSpace(string(out)); strings.HasPrefix(p, "/") {
			root = p
		}
	}
	return statfsPct(root)
}

var reclaimedRe = regexp.MustCompile(`(?i)total reclaimed space:\s*([0-9.]+\s*[kMGT]?i?B)`)

// reclaimedMb reads the "Total reclaimed space: 1.2GB" line docker prints after a prune.
func reclaimedMb(out string) float64 {
	m := reclaimedRe.FindStringSubmatch(out)
	if m == nil {
		return 0
	}
	s := strings.ReplaceAll(m[1], " ", "")
	if strings.HasSuffix(s, "TB") {
		v, _ := strconv.ParseFloat(strings.TrimSuffix(s, "TB"), 64)
		return round1(v * 1e12 / 1048576)
	}
	return parseMem(s)
}

// dockerCleanup frees Docker disk space when the disk is at least minDiskPct full (0 = always). buildCacheHours
// keeps the build cache of the last hours so the next builds stay fast.
func (a *Agent) dockerCleanup(minDiskPct, buildCacheHours int) (cleanupResult, error) {
	var r cleanupResult
	if buildCacheHours < 1 {
		buildCacheHours = 24
	}
	before, err := a.dockerRootPct()
	if err != nil {
		return r, fmt.Errorf("disk usage unavailable: %w", err)
	}
	r.DiskPctBefore = before
	if minDiskPct > 0 && before < float64(minDiskPct) {
		r.Skipped = true
		r.DiskPctAfter = before
		return r, nil
	}
	steps := []struct {
		label string
		args  []string
	}{
		// Untagged layers left by rebuilds: no container can use them.
		{"dangling images", []string{"image", "prune", "-f"}},
		// Build cache older than the window.
		{"build cache", []string{"builder", "prune", "-f", "--filter", "until=" + strconv.Itoa(buildCacheHours) + "h"}},
		// Short-lived tool containers (WP-CLI, scans…) normally remove themselves; a crash can leave some behind.
		{"stopped tool containers", []string{"container", "prune", "-f", "--filter", "label=managed-by=navirack-agent"}},
	}
	for _, s := range steps {
		out, err := a.must(Cmd{Name: "docker", Args: s.args, Timeout: 15 * time.Minute, Background: true})
		if err != nil {
			r.Steps = append(r.Steps, s.label+": "+firstLine(err.Error()))
			continue
		}
		mb := reclaimedMb(string(out))
		r.ReclaimedMb = round1(r.ReclaimedMb + mb)
		r.Steps = append(r.Steps, fmt.Sprintf("%s: %.1f MB", s.label, mb))
	}
	if after, err := a.dockerRootPct(); err == nil {
		r.DiskPctAfter = after
	}
	return r, nil
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	if len(s) > 200 {
		s = s[:200]
	}
	return s
}

type managedVolume struct {
	Name    string `json:"name"`
	Env     string `json:"env"`
	Role    string `json:"role"`
	InUse   bool   `json:"inUse"`
	Created string `json:"created"`
}

// dockerVolumes lists the volumes Navirack created, with the environment they belong to and whether any container
// (running or stopped) mounts them.
func (a *Agent) dockerVolumes() ([]managedVolume, error) {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"volume", "ls", "-q", "--filter", "label=" + labelManaged + "=true"}, Timeout: 30 * time.Second})
	if err != nil {
		return nil, err
	}
	names := strings.Fields(string(out))
	used := map[string]bool{}
	if ps, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "-a", "--format", "{{.Mounts}}"}, Timeout: 30 * time.Second}); err == nil {
		for _, line := range strings.Split(string(ps), "\n") {
			for _, m := range strings.Split(line, ",") {
				if m = strings.TrimSpace(m); m != "" {
					used[m] = true
				}
			}
		}
	} else {
		return nil, err // without it every volume would look unused
	}
	list := []managedVolume{}
	for _, n := range names {
		v := managedVolume{Name: n, InUse: used[n]}
		if info, err := a.must(Cmd{Name: "docker", Args: []string{"volume", "inspect", "-f",
			`{{index .Labels "` + labelEnv + `"}}|{{index .Labels "` + labelRole + `"}}|{{.CreatedAt}}`, n}, Timeout: 20 * time.Second}); err == nil {
			f := strings.SplitN(strings.TrimSpace(string(info)), "|", 3)
			if len(f) == 3 {
				v.Env, v.Role, v.Created = f[0], f[1], f[2]
			}
		}
		list = append(list, v)
	}
	return list, nil
}

var volumeNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)

// dockerVolumeRemove deletes one Navirack volume that no container mounts. Docker itself refuses a volume in use.
func (a *Agent) dockerVolumeRemove(name string) error {
	if !volumeNameRe.MatchString(name) {
		return fmt.Errorf("invalid volume name")
	}
	if a.labelOf("volume", name) != "true" {
		return fmt.Errorf("volume %s was not created by Navirack", name)
	}
	vols, err := a.dockerVolumes()
	if err != nil {
		return err
	}
	for _, v := range vols {
		if v.Name == name && v.InUse {
			return fmt.Errorf("volume %s is still mounted by a container", name)
		}
	}
	_, err = a.must(Cmd{Name: "docker", Args: []string{"volume", "rm", name}, Timeout: 5 * time.Minute})
	return err
}

type containerUsage struct {
	Name     string  `json:"name"`
	Role     string  `json:"role"`
	CPUPct   float64 `json:"cpuPct"`
	MemMb    float64 `json:"memMb"`
	NetRxMb  float64 `json:"netRxMb"`
	NetTxMb  float64 `json:"netTxMb"`
	BlockRMb float64 `json:"blockReadMb"`
	BlockWMb float64 `json:"blockWriteMb"`
}

// splitPair reads docker's "1.2MB / 3.4kB" columns (network and block I/O) in MiB.
func splitPair(s string) (float64, float64) {
	p := strings.SplitN(s, "/", 2)
	if len(p) != 2 {
		return 0, 0
	}
	return parseMem(strings.TrimSpace(p[0])), parseMem(strings.TrimSpace(p[1]))
}

// envContainers measures every running container of an environment (site, workers, its databases).
func (a *Agent) envContainers(slug string) ([]containerUsage, error) {
	if err := checkSlug(slug); err != nil {
		return nil, err
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "-q", "--filter", "label=" + a.cfg.ContainerLabel + "=" + slug}, Timeout: 20 * time.Second})
	if err != nil {
		return nil, err
	}
	ids := strings.Fields(string(out))
	list := []containerUsage{}
	if len(ids) == 0 {
		return list, nil
	}
	roles := map[string]string{}
	if rs, err := a.must(Cmd{Name: "docker", Args: append([]string{"inspect", "-f", `{{.Name}}|{{index .Config.Labels "` + labelRole + `"}}`}, ids...), Timeout: 20 * time.Second}); err == nil {
		for _, l := range strings.Split(strings.TrimSpace(string(rs)), "\n") {
			if f := strings.SplitN(l, "|", 2); len(f) == 2 {
				roles[strings.TrimPrefix(f[0], "/")] = f[1]
			}
		}
	}
	st, err := a.must(Cmd{Name: "docker", Args: append([]string{"stats", "--no-stream", "--format", "{{json .}}"}, ids...), Timeout: 30 * time.Second})
	if err != nil {
		return nil, err
	}
	for _, l := range strings.Split(strings.TrimSpace(string(st)), "\n") {
		var s struct{ Name, CPUPerc, MemUsage, NetIO, BlockIO string }
		if json.Unmarshal([]byte(l), &s) != nil {
			continue
		}
		c := containerUsage{Name: s.Name, Role: roles[s.Name], CPUPct: parsePercent(s.CPUPerc), MemMb: parseMem(strings.TrimSpace(strings.Split(s.MemUsage, "/")[0]))}
		c.NetRxMb, c.NetTxMb = splitPair(s.NetIO)
		c.BlockRMb, c.BlockWMb = splitPair(s.BlockIO)
		if c.Role == "" {
			c.Role = "app"
		}
		list = append(list, c)
	}
	return list, nil
}
