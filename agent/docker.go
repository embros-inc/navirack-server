package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var slugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,99}$`)

func checkSlug(s string) error {
	if !slugRe.MatchString(s) {
		return fmt.Errorf("invalid environment slug %q", s)
	}
	return nil
}

func (a *Agent) volumeName(slug string) string {
	return strings.ReplaceAll(a.cfg.VolumePattern, "{slug}", slug)
}

// volumePath returns the host directory of an environment's volume.
func (a *Agent) volumePath(slug string) (string, error) {
	if err := checkSlug(slug); err != nil {
		return "", err
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"volume", "inspect", "-f", "{{.Mountpoint}}", a.volumeName(slug)}, Timeout: 20 * time.Second})
	if err != nil {
		return "", fmt.Errorf("volume of %s not found: %w", slug, err)
	}
	p := strings.TrimSpace(string(out))
	if p == "" || !strings.HasPrefix(p, "/") {
		return "", fmt.Errorf("volume of %s has no mount point", slug)
	}
	return p, nil
}

// container returns the id of the running site container of an environment: the native engine's
// navirack-<slug>, or a container created by Coolify that carries the same label (see pickContainer). A Coolify
// container labelled before the rename is found under the former label (legacyLabels, rename.go).
func (a *Agent) container(slug string) (string, error) {
	if err := checkSlug(slug); err != nil {
		return "", err
	}
	sets := []labelSet{{env: a.cfg.ContainerLabel, role: labelRole, session: labelSession}}
	if a.cfg.ContainerLabel == labelEnv {
		sets = append(sets, labelSet{env: legacyLabels.env, role: legacyLabels.role, session: legacyLabels.session})
	}
	for _, l := range sets {
		out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "--filter", "label=" + l.env + "=" + slug,
			"--format", "{{.ID}}\t{{.Names}}\t{{.Label \"" + l.role + "\"}}\t{{.Label \"" + l.session + "\"}}"}, Timeout: 20 * time.Second})
		if err != nil {
			return "", err
		}
		if id := pickContainer(string(out), slug); id != "" {
			return id, nil
		}
	}
	return "", fmt.Errorf("no running container for %s", slug)
}

// toolRun starts a short-lived container sharing the site container's volumes and network (so it
// sees the same files and reaches the same database), as the site user, with resource limits.
func (a *Agent) toolRun(slug, image string, timeout time.Duration, args ...string) ([]byte, error) {
	return a.toolRunTo(slug, image, timeout, nil, args...)
}

// toolRunTo hands the output over as it comes; without to, it is returned.
func (a *Agent) toolRunTo(slug, image string, timeout time.Duration, to io.Writer, args ...string) ([]byte, error) {
	cid, err := a.container(slug)
	if err != nil {
		return nil, err
	}
	if image == "" {
		out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "-f", "{{.Config.Image}}", cid}, Timeout: 20 * time.Second})
		if err != nil {
			return nil, err
		}
		image = strings.TrimSpace(string(out))
	}
	name := toolName()
	base := []string{"run", "--rm", "--name", name, "--volumes-from", cid, "--network", "container:" + cid,
		"--user", strconv.Itoa(a.cfg.SiteUID), "-w", a.cfg.WebRoot,
		"--memory", "512m", "--cpus", "1", "--cpu-shares", "256", "--pids-limit", "256",
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges",
		"--label", "managed-by=navirack-agent", "--label", a.cfg.ContainerLabel + "-tool=" + slug, image}
	out, err := a.must(Cmd{Name: "docker", Args: append(base, args...), Stdout: to, Timeout: timeout})
	a.stopTool(name, err)
	return out, err
}

func toolName() string { return "navirack-tool-" + randomID() }

func randomID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// stopTool removes the container of a tool that went over its time: the end of the docker command does not stop it.
func (a *Agent) stopTool(name string, err error) {
	if errors.Is(err, errTimeLimit) {
		_, _ = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", name}, Timeout: time.Minute})
	}
}

// wp runs WP-CLI against the environment.
func (a *Agent) wp(slug string, timeout time.Duration, args ...string) ([]byte, error) {
	return a.toolRun(slug, a.cfg.WPCLIImage, timeout, append([]string{"wp", "--path=" + a.cfg.WebRoot}, args...)...)
}

// wpFollowed is wp for a long command: its output is read as it comes.
func (a *Agent) wpFollowed(slug string, timeout time.Duration, to io.Writer, args ...string) error {
	_, err := a.toolRunTo(slug, a.cfg.WPCLIImage, timeout, to, append([]string{"wp", "--path=" + a.cfg.WebRoot}, args...)...)
	return err
}

type usageResult struct {
	CPUPct  float64 `json:"cpuPct"`
	MemMb   float64 `json:"memMb"`
	DiskMb  float64 `json:"diskMb"`
	NetRxMb float64 `json:"netRxMb"`
	NetTxMb float64 `json:"netTxMb"`
	// Containers is the detail per container (site, workers, databases); the figures above are their sum.
	Containers []containerUsage `json:"containers"`
}

func (a *Agent) usage(slug string) (usageResult, error) {
	u := usageResult{Containers: []containerUsage{}}
	if list, err := a.envContainers(slug); err == nil && len(list) > 0 {
		u.Containers = list
		for _, c := range list {
			u.CPUPct += c.CPUPct
			u.MemMb += c.MemMb
			u.NetRxMb += c.NetRxMb
			u.NetTxMb += c.NetTxMb
		}
		u.CPUPct, u.MemMb, u.NetRxMb, u.NetTxMb = round1(u.CPUPct), round1(u.MemMb), round1(u.NetRxMb), round1(u.NetTxMb)
	} else if cid, err := a.container(slug); err == nil {
		out, err := a.must(Cmd{Name: "docker", Args: []string{"stats", "--no-stream", "--format", "{{json .}}", cid}, Timeout: 30 * time.Second})
		if err == nil {
			var s struct{ CPUPerc, MemUsage, NetIO string }
			if json.Unmarshal([]byte(strings.TrimSpace(string(out))), &s) == nil {
				u.CPUPct = parsePercent(s.CPUPerc)
				u.MemMb = parseMem(strings.TrimSpace(strings.Split(s.MemUsage, "/")[0]))
				u.NetRxMb, u.NetTxMb = splitPair(s.NetIO)
			}
		}
	}
	if p, err := a.volumePath(slug); err == nil {
		if out, err := a.must(Cmd{Name: "du", Args: []string{"-sb", p}, Timeout: 2 * time.Minute}); err == nil {
			if f := strings.Fields(string(out)); len(f) > 0 {
				b, _ := strconv.ParseFloat(f[0], 64)
				u.DiskMb = round1(b / 1048576)
			}
		}
	}
	return u, nil
}

func parsePercent(s string) float64 {
	v, _ := strconv.ParseFloat(strings.TrimSuffix(strings.TrimSpace(s), "%"), 64)
	return round1(v)
}

// parseMem converts docker's "123.4MiB" / "1.2GiB" / "512KiB" into MiB.
func parseMem(s string) float64 {
	units := []struct {
		suf string
		mul float64
	}{{"GiB", 1024}, {"MiB", 1}, {"KiB", 1.0 / 1024}, {"GB", 1000 * 1000 * 1000 / 1048576.0}, {"MB", 1000 * 1000 / 1048576.0}, {"kB", 1000 / 1048576.0}, {"B", 1 / 1048576.0}}
	for _, u := range units {
		if strings.HasSuffix(s, u.suf) {
			v, _ := strconv.ParseFloat(strings.TrimSuffix(s, u.suf), 64)
			return round1(v * u.mul)
		}
	}
	return 0
}

func round1(v float64) float64 { return float64(int64(v*10+0.5)) / 10 }

// logs returns the last lines of a site's logs. Access and error logs are read from the usual
// locations inside the container; the application output comes from docker logs.
func (a *Agent) logs(slug, kind string, lines int) ([]string, error) {
	if lines <= 0 || lines > 5000 {
		lines = 200
	}
	cid, err := a.container(slug)
	if err != nil {
		return nil, err
	}
	n := strconv.Itoa(lines)
	if kind == "app" {
		r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"logs", "--tail", n, cid}, Timeout: 30 * time.Second})
		if err != nil {
			return nil, err
		}
		return splitLines(string(r.Stdout) + string(r.Stderr)), nil
	}
	paths := map[string][]string{
		"access": {"/usr/local/lsws/logs/access.log", "/var/log/nginx/access.log", "/var/log/apache2/access.log"},
		"error":  {"/usr/local/lsws/logs/error.log", "/var/log/nginx/error.log", "/var/log/apache2/error.log"},
	}[kind]
	if paths == nil {
		return nil, fmt.Errorf("unknown log kind %q", kind)
	}
	script := "for f in " + strings.Join(paths, " ") + "; do [ -s \"$f\" ] && exec tail -n " + n + " \"$f\"; done; exit 3"
	r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"exec", cid, "sh", "-c", script}, Timeout: 30 * time.Second})
	if err != nil {
		return nil, err
	}
	if r.ExitCode != 0 { // official images log to stdout/stderr
		r, err = a.run.Run(Cmd{Name: "docker", Args: []string{"logs", "--tail", n, cid}, Timeout: 30 * time.Second})
		if err != nil {
			return nil, err
		}
		if kind == "error" {
			return splitLines(string(r.Stderr)), nil
		}
		return splitLines(string(r.Stdout)), nil
	}
	return splitLines(string(r.Stdout)), nil
}

func splitLines(s string) []string {
	s = strings.TrimRight(s, "\n")
	if s == "" {
		return []string{}
	}
	return strings.Split(s, "\n")
}

// healthCheck tells whether the site works: its container runs and its home page answers without a server error. A
// PHP site keeps its container running whatever its code does, so the state alone would miss a broken plugin.
func (a *Agent) healthCheck(slug string) (bool, error) {
	cid, err := a.container(slug)
	if err != nil {
		return false, nil
	}
	e := a.engine()
	// OPcache looks at changed files again after 2 seconds: an earlier answer could come from the former code.
	e.sleep(3 * time.Second)
	for try := 0; ; try++ {
		out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "-f", "{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}}", cid}, Timeout: 20 * time.Second})
		if err != nil {
			return false, nil
		}
		f := strings.Fields(string(out))
		if len(f) == 0 || f[0] != "true" || (len(f) > 1 && f[1] == "unhealthy") {
			return false, nil
		}
		if a.siteAnswers(slug, cid) {
			return true, nil
		}
		if try == 3 {
			return false, nil
		}
		e.sleep(2 * time.Second)
	}
}

// siteAnswers asks the container for the site's home page, as the deployment does. Containers this agent did not deploy
// (no stored settings, not on the proxy's network) are judged on their state alone.
func (a *Agent) siteAnswers(slug, cid string) bool {
	var r runSpec
	raw, err := os.ReadFile(filepath.Join(a.engineDir(slug), "spec.json"))
	if err != nil || json.Unmarshal(raw, &r) != nil || r.Port == 0 {
		return true
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "-f", `{{with index .NetworkSettings.Networks "` + a.ecfg().EdgeNetwork + `"}}{{.IPAddress}}{{end}}`, cid}, Timeout: 20 * time.Second})
	ip := strings.TrimSpace(string(out))
	if err != nil || ip == "" {
		return true
	}
	host := ""
	if len(r.Domains) > 0 {
		host = r.Domains[0]
	}
	code, err := a.engine().probe("http://"+ip+":"+strconv.Itoa(r.Port)+r.HealthPath, host)
	return err == nil && code > 0 && code < 500
}

type execResult struct {
	ExitCode int    `json:"exitCode"`
	Output   string `json:"output"`
}

func (a *Agent) execIn(slug, command string, timeoutS int) (execResult, error) {
	if timeoutS <= 0 || timeoutS > 3600 {
		timeoutS = 300
	}
	cid, err := a.container(slug)
	if err != nil {
		return execResult{}, err
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "-f", "{{.Config.Image}}", cid}, Timeout: 20 * time.Second})
	if err != nil {
		return execResult{}, err
	}
	image := strings.TrimSpace(string(out))
	name := toolName()
	args := []string{"run", "--rm", "--name", name, "--volumes-from", cid, "--network", "container:" + cid, "--user", strconv.Itoa(a.cfg.SiteUID),
		"-w", a.cfg.WebRoot, "--memory", "512m", "--cpus", "1", "--cpu-shares", "256", "--pids-limit", "256", "--cap-drop", "ALL",
		"--security-opt", "no-new-privileges", "--label", "managed-by=navirack-agent", image, "sh", "-c", command}
	var last, errs lastOf // a command may print without end, several run at once: only the end is kept
	r, err := a.run.Run(Cmd{Name: "docker", Args: args, Timeout: time.Duration(timeoutS) * time.Second, Stdout: &last, Stderr: &errs})
	a.stopTool(name, err)
	output := string(last.b) + string(r.Stdout) + string(errs.b) + string(r.Stderr)
	if len(output) > 256<<10 {
		output = output[len(output)-256<<10:]
	}
	if err != nil {
		return execResult{ExitCode: 124, Output: output + "\n" + err.Error()}, nil
	}
	return execResult{ExitCode: r.ExitCode, Output: output}, nil
}
