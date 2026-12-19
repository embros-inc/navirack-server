package main

// Services of the host system (systemd) that matter to a Navirack server, and a validation of the server: what the
// panel shows on the server page. Only the units listed here are read or acted on; the ones the server cannot live
// without (Docker, SSH, this agent) can be restarted but never stopped or disabled from the panel.

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// hostServiceUnits: the units shown, in this order (absent ones are left out).
var hostServiceUnits = []string{
	"docker.service", "containerd.service", "ssh.service", "sshd.service", "navirack-agent.service",
	"cron.service", "crond.service", "nftables.service", "fail2ban.service", "crowdsec.service",
	"clamav-freshclam.service", "chrony.service", "chronyd.service", "systemd-timesyncd.service",
	"unattended-upgrades.service", "postfix.service", "apache2.service", "httpd.service", "nginx.service",
	"mysql.service", "mariadb.service",
}

// protectedUnits: stopping or disabling them cuts the server off (Docker runs every site, SSH is the way in, the agent
// is the panel's way in).
var protectedUnits = map[string]bool{
	"docker.service": true, "containerd.service": true, "ssh.service": true, "sshd.service": true, "navirack-agent.service": true,
}

type hostService struct {
	Unit        string `json:"unit"`
	Description string `json:"description"`
	Active      string `json:"active"`  // active, inactive, failed, activating…
	Sub         string `json:"sub"`     // running, dead, exited…
	Enabled     string `json:"enabled"` // enabled, disabled, static, masked…
	Protected   bool   `json:"protected"`
}

// parseSystemctlShow reads `systemctl show -p …` for several units: blocks separated by a blank line.
func parseSystemctlShow(out []byte) []hostService {
	var list []hostService
	cur := map[string]string{}
	flush := func() {
		if cur["Id"] != "" && cur["LoadState"] != "not-found" {
			list = append(list, hostService{Unit: cur["Id"], Description: cur["Description"], Active: cur["ActiveState"], Sub: cur["SubState"],
				Enabled: cur["UnitFileState"], Protected: protectedUnits[cur["Id"]]})
		}
		cur = map[string]string{}
	}
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		line := sc.Text()
		if strings.TrimSpace(line) == "" {
			flush()
			continue
		}
		if k, v, ok := strings.Cut(line, "="); ok {
			cur[k] = v
		}
	}
	flush()
	return list
}

func (a *Agent) hostServices() ([]hostService, error) {
	if _, err := lookPath("systemctl"); err != nil {
		return nil, errors.New("this server does not use systemd")
	}
	args := append([]string{"show", "--no-pager", "-p", "Id,Description,LoadState,ActiveState,SubState,UnitFileState"}, hostServiceUnits...)
	r, err := a.run.Run(Cmd{Name: "systemctl", Args: args, Env: []string{"LC_ALL=C"}, Timeout: 20 * time.Second})
	if err != nil {
		return nil, err
	}
	return parseSystemctlShow(r.Stdout), nil
}

func knownUnit(u string) bool {
	for _, x := range hostServiceUnits {
		if x == u {
			return true
		}
	}
	return false
}

// hostServiceAction starts, stops, restarts, enables or disables one listed unit, then returns its state.
func (a *Agent) hostServiceAction(unit, action string) (hostService, error) {
	if !knownUnit(unit) {
		return hostService{}, fmt.Errorf("unknown service %q", unit)
	}
	switch action {
	case "start", "restart", "enable":
	case "stop", "disable":
		if protectedUnits[unit] {
			return hostService{}, fmt.Errorf("%s cannot be stopped or disabled from the panel: the server would be cut off", unit)
		}
	default:
		return hostService{}, fmt.Errorf("unknown action %q", action)
	}
	args := []string{action, unit}
	if action == "enable" || action == "disable" {
		args = []string{action, "--now", unit}
	}
	if _, err := a.must(Cmd{Name: "systemctl", Args: args, Env: []string{"LC_ALL=C"}, Timeout: 90 * time.Second}); err != nil {
		return hostService{}, err
	}
	r, err := a.run.Run(Cmd{Name: "systemctl", Args: []string{"show", "--no-pager", "-p", "Id,Description,LoadState,ActiveState,SubState,UnitFileState", unit},
		Env: []string{"LC_ALL=C"}, Timeout: 20 * time.Second})
	if err != nil {
		return hostService{}, err
	}
	if l := parseSystemctlShow(r.Stdout); len(l) == 1 {
		return l[0], nil
	}
	return hostService{Unit: unit}, nil
}

type validationCheck struct {
	ID     string `json:"id"`
	Status string `json:"status"` // ok, warn, fail
	Detail string `json:"detail"`
}

// meminfoKB reads a field of /proc/meminfo, in kB.
func meminfoKB(field string) int64 {
	b, err := os.ReadFile(filepath.Join(procRoot, "meminfo"))
	if err != nil {
		return -1
	}
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(line, field+":") {
			f := strings.Fields(line)
			if len(f) >= 2 {
				n, _ := strconv.ParseInt(f[1], 10, 64)
				return n
			}
		}
	}
	return -1
}

// listening says whether something listens on the TCP port, from `ss -Hltn` output.
func listening(ss []byte, port int) bool {
	suffix := ":" + strconv.Itoa(port)
	for _, line := range strings.Split(string(ss), "\n") {
		f := strings.Fields(line)
		if len(f) >= 4 && strings.HasSuffix(f[3], suffix) {
			return true
		}
	}
	return false
}

// validateHost checks what a Navirack server needs, on the server itself.
func (a *Agent) validateHost() ([]validationCheck, error) {
	var out []validationCheck
	add := func(id, status, detail string) {
		out = append(out, validationCheck{ID: id, Status: status, Detail: detail})
	}
	text := func(name string, args ...string) (string, bool) {
		r, err := a.run.Run(Cmd{Name: name, Args: args, Env: []string{"LC_ALL=C"}, Timeout: 20 * time.Second})
		if err != nil || r.ExitCode != 0 {
			return "", false
		}
		return strings.TrimSpace(string(r.Stdout)), true
	}

	if v, ok := text("docker", "version", "-f", "{{.Server.Version}}"); ok {
		add("docker", "ok", v)
	} else {
		add("docker", "fail", "Docker does not answer")
	}
	if v, ok := text("docker", "compose", "version", "--short"); ok {
		add("compose", "ok", v)
	} else {
		add("compose", "warn", "Docker Compose v2 is missing")
	}
	for _, tool := range []struct{ id, bin, missing string }{
		{"nftables", "nft", "nft is missing: the firewall and IP bans cannot be applied"},
		{"restic", "restic", "restic is missing: backups cannot run"},
	} {
		if _, err := lookPath(tool.bin); err == nil {
			add(tool.id, "ok", tool.bin)
		} else {
			add(tool.id, "fail", tool.missing)
		}
	}
	if pct, err := statfsPct("/"); err == nil {
		switch {
		case pct >= 90:
			add("disk", "fail", fmt.Sprintf("%.0f%%", pct))
		case pct >= 80:
			add("disk", "warn", fmt.Sprintf("%.0f%%", pct))
		default:
			add("disk", "ok", fmt.Sprintf("%.0f%%", pct))
		}
	}
	if mem := meminfoKB("MemTotal"); mem > 0 {
		mb := mem / 1024
		switch {
		case mb < 900:
			add("memory", "fail", fmt.Sprintf("%d MB", mb))
		case mb < 1900:
			add("memory", "warn", fmt.Sprintf("%d MB", mb))
		default:
			add("memory", "ok", fmt.Sprintf("%d MB", mb))
		}
		if swap := meminfoKB("SwapTotal"); swap == 0 {
			add("swap", "warn", "no swap")
		} else if swap > 0 {
			add("swap", "ok", fmt.Sprintf("%d MB", swap/1024))
		}
	}
	if v, ok := text("timedatectl", "show", "-p", "NTPSynchronized", "--value"); ok {
		if v == "yes" {
			add("time", "ok", "synchronised")
		} else {
			add("time", "warn", "the clock is not synchronised (certificates, two-factor codes and backups depend on it)")
		}
	}
	if r, err := a.run.Run(Cmd{Name: "ss", Args: []string{"-Hltn"}, Timeout: 10 * time.Second}); err == nil && r.ExitCode == 0 {
		for _, p := range []int{80, 443} {
			if listening(r.Stdout, p) {
				add("port-"+strconv.Itoa(p), "ok", "listening")
			} else {
				add("port-"+strconv.Itoa(p), "fail", "nothing listens: sites cannot be reached")
			}
		}
	}
	if list, err := a.hostServices(); err == nil {
		for _, s := range list {
			if s.Protected && s.Unit != "navirack-agent.service" && s.Active != "active" {
				add("service-"+strings.TrimSuffix(s.Unit, ".service"), "fail", s.Unit+" is "+s.Active)
			}
			if s.Active == "failed" && !s.Protected {
				add("service-"+strings.TrimSuffix(s.Unit, ".service"), "warn", s.Unit+" failed")
			}
		}
	}
	return out, nil
}
