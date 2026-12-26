package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Security tools of the host, managed from the panel server by server: install, remove, switch on, switch off.
// None of them is a heavy resident daemon except CrowdSec (about 50 to 100 MB); ClamAV only loads its
// signatures during a scan (the signature updater is a small service).

type secTool struct {
	ID        string `json:"id"`
	Installed bool   `json:"installed"`
	Active    bool   `json:"active"`  // running (or, for the antivirus and the updates, switched on)
	Version   string `json:"version"` // first line of the tool's version, when installed
	Detail    string `json:"detail"`
	Requires  string `json:"requires,omitempty"` // tool to install first
}

const (
	toolClamAV          = "clamav"
	toolCrowdSec        = "crowdsec"
	toolFirewallBouncer = "crowdsec-firewall-bouncer"
	toolFail2ban        = "fail2ban"
	toolSecurityUpdates = "security-updates"
)

var secToolIDs = []string{toolClamAV, toolCrowdSec, toolFirewallBouncer, toolFail2ban, toolSecurityUpdates}

// antivirusOff is the marker that switches the antivirus off on this server: scans are refused, signatures
// are no longer updated, the package stays installed.
func (a *Agent) antivirusOff() string { return filepath.Join(a.cfg.DataDir, "antivirus-disabled") }

type pkgManager struct{ name string }

func (a *Agent) pkgMgr() (pkgManager, error) {
	if _, err := lookPath("apt-get"); err == nil {
		return pkgManager{"apt"}, nil
	}
	if _, err := lookPath("dnf"); err == nil {
		return pkgManager{"dnf"}, nil
	}
	return pkgManager{}, errors.New("no supported package manager on this server (apt-get or dnf)")
}

// pkgCmd runs apt-get/dnf in a scope of its own (the agent's 96 MB limit would kill it), waiting for the
// lock held by automatic updates instead of failing at once.
func (a *Agent) pkgCmd(pm pkgManager, verb string, pkgs ...string) (string, error) {
	var c Cmd
	switch pm.name {
	case "apt":
		args := []string{"-y", "-q", "-o", "DPkg::Lock::Timeout=600", "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold", verb}
		c = Cmd{Name: "apt-get", Args: append(args, pkgs...), Env: []string{"DEBIAN_FRONTEND=noninteractive", "NEEDRESTART_MODE=a", "LC_ALL=C"}}
	default:
		if verb == "purge" {
			verb = "remove"
		}
		c = Cmd{Name: "dnf", Args: append([]string{"-y", "-q", verb}, pkgs...)}
	}
	c.Timeout, c.OwnScope = 25*time.Minute, true
	r, err := a.run.Run(c)
	out := tail(string(r.Stdout)+string(r.Stderr), 1500)
	if err != nil {
		return out, err
	}
	if r.ExitCode != 0 {
		return out, fmt.Errorf("%s %s %s: exit %d: %s", c.Name, verb, strings.Join(pkgs, " "), r.ExitCode, tail(strings.TrimSpace(string(r.Stderr)), 600))
	}
	return out, nil
}

func tail(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return "…" + s[len(s)-n:]
}

func (a *Agent) systemctl(args ...string) (Result, error) {
	return a.run.Run(Cmd{Name: "systemctl", Args: args, Timeout: 2 * time.Minute})
}

func (a *Agent) unitActive(unit string) bool {
	r, err := a.systemctl("is-active", "--quiet", unit)
	return err == nil && r.ExitCode == 0
}

func (a *Agent) unitSet(unit string, on bool) error {
	verb := "disable"
	if on {
		verb = "enable"
	}
	r, err := a.systemctl(verb, "--now", unit)
	if err != nil {
		return err
	}
	if r.ExitCode != 0 {
		return fmt.Errorf("systemctl %s %s: %s", verb, unit, strings.TrimSpace(string(r.Stderr)))
	}
	return nil
}

func (a *Agent) firstLine(name string, args ...string) string {
	r, err := a.run.Run(Cmd{Name: name, Args: args, Timeout: 20 * time.Second})
	if err != nil || r.ExitCode != 0 {
		return ""
	}
	out := strings.TrimSpace(string(r.Stdout) + "\n" + string(r.Stderr))
	l, _, _ := strings.Cut(out, "\n")
	return strings.TrimSpace(l)
}

func has(bin string) bool { _, err := lookPath(bin); return err == nil }

// securityTools reports the state of every managed tool.
func (a *Agent) securityTools() ([]secTool, error) {
	out := []secTool{}
	for _, id := range secToolIDs {
		out = append(out, a.secToolState(id))
	}
	return out, nil
}

func (a *Agent) secToolState(id string) secTool {
	t := secTool{ID: id}
	switch id {
	case toolClamAV:
		// Scans work without the package too (throwaway clamav/clamav container): the switch applies either way.
		t.Installed = has("clamscan")
		t.Active = !fileExists(a.antivirusOff())
		if t.Installed {
			t.Version = a.firstLine("clamscan", "--version")
			if sigs, _ := filepath.Glob("/var/lib/clamav/*.c[lv]d"); len(sigs) == 0 {
				t.Detail = "no signatures yet"
			}
		} else {
			t.Detail = "container"
		}
	case toolCrowdSec:
		t.Installed = has("cscli")
		if t.Installed {
			t.Version = a.firstLine("cscli", "version")
			t.Active = a.unitActive("crowdsec")
		}
	case toolFirewallBouncer:
		t.Requires = toolCrowdSec
		t.Installed = has("crowdsec-firewall-bouncer") || fileExists("/etc/crowdsec/bouncers/crowdsec-firewall-bouncer.yaml")
		if t.Installed {
			t.Active = a.unitActive("crowdsec-firewall-bouncer")
		}
	case toolFail2ban:
		t.Installed = has("fail2ban-client")
		if t.Installed {
			t.Version = a.firstLine("fail2ban-client", "--version")
			t.Active = a.unitActive("fail2ban")
		}
	case toolSecurityUpdates:
		if has("apt-get") {
			t.Installed = has("unattended-upgrade")
			if b, err := os.ReadFile(filepath.Join(etcRoot, "apt/apt.conf.d/20auto-upgrades")); err == nil {
				t.Active = t.Installed && strings.Contains(string(b), `Unattended-Upgrade "1"`)
			}
		} else if has("dnf") {
			t.Installed = fileExists(filepath.Join(etcRoot, "dnf/automatic.conf"))
			t.Active = t.Installed && a.unitActive("dnf-automatic.timer")
		}
	}
	return t
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

// securityToolAction installs, removes, switches on or off one tool and returns its new state and the
// tail of the package manager's output.
func (a *Agent) securityToolAction(id, action string) (map[string]interface{}, error) {
	known := false
	for _, x := range secToolIDs {
		known = known || x == id
	}
	if !known {
		return nil, fmt.Errorf("unknown security tool %q", id)
	}
	pm, err := a.pkgMgr()
	if err != nil {
		return nil, err
	}
	var log string
	switch action {
	case "install":
		log, err = a.installTool(pm, id)
	case "uninstall":
		log, err = a.removeTool(pm, id)
	case "enable", "disable":
		if id == toolClamAV && !a.secToolState(id).Installed { // the container scans: only the marker changes
			if action == "enable" {
				_ = os.Remove(a.antivirusOff())
			} else if err := os.WriteFile(a.antivirusOff(), []byte(time.Now().UTC().Format(time.RFC3339)+"\n"), 0o644); err != nil {
				return nil, err
			}
			return map[string]interface{}{"tool": a.secToolState(id), "log": ""}, nil
		}
		if !a.secToolState(id).Installed {
			return nil, fmt.Errorf("%s is not installed on this server", id)
		}
		err = a.switchTool(pm, id, action == "enable")
	default:
		return nil, fmt.Errorf("unknown action %q", action)
	}
	if err != nil {
		return map[string]interface{}{"log": log}, err
	}
	return map[string]interface{}{"tool": a.secToolState(id), "log": log}, nil
}

func (a *Agent) installTool(pm pkgManager, id string) (string, error) {
	switch id {
	case toolClamAV:
		pkgs := []string{"clamav", "clamav-freshclam"}
		if pm.name == "dnf" {
			pkgs = []string{"clamav", "clamav-update"}
		}
		log, err := a.pkgCmd(pm, "install", pkgs...)
		if err != nil {
			return log, err
		}
		return log, a.switchTool(pm, id, true)
	case toolCrowdSec:
		log, err := a.pkgCmd(pm, "install", "crowdsec")
		if err != nil {
			// Not in the distribution's repositories: CrowdSec's own repository (packagecloud), then again.
			r, e := a.run.Run(Cmd{Name: "sh", Args: []string{"-c", "curl -fsSL https://install.crowdsec.net | sh"}, Timeout: 10 * time.Minute, OwnScope: true})
			if e != nil || r.ExitCode != 0 {
				return log, fmt.Errorf("crowdsec is not packaged for this system and its repository could not be added: %v %s", e, tail(string(r.Stderr), 400))
			}
			if log, err = a.pkgCmd(pm, "install", "crowdsec"); err != nil {
				return log, err
			}
		}
		a.crowdsecDefaults()
		return log, a.switchTool(pm, id, true)
	case toolFirewallBouncer:
		if !has("cscli") {
			return "", errors.New("install CrowdSec first: the firewall bouncer applies its decisions")
		}
		pkg := "crowdsec-firewall-bouncer-nftables"
		log, err := a.pkgCmd(pm, "install", pkg)
		if err != nil {
			if log, err = a.pkgCmd(pm, "install", "crowdsec-firewall-bouncer"); err != nil { // Debian's own package name
				return log, err
			}
		}
		a.bouncerHooks()
		return log, a.switchTool(pm, id, true)
	case toolFail2ban:
		log, err := a.pkgCmd(pm, "install", "fail2ban")
		if err != nil {
			return log, err
		}
		if err := a.fail2banDefaults(); err != nil {
			return log, err
		}
		return log, a.switchTool(pm, id, true)
	case toolSecurityUpdates:
		pkg := "unattended-upgrades"
		if pm.name == "dnf" {
			pkg = "dnf-automatic"
		}
		log, err := a.pkgCmd(pm, "install", pkg)
		if err != nil {
			return log, err
		}
		return log, a.switchTool(pm, id, true)
	}
	return "", nil
}

func (a *Agent) removeTool(pm pkgManager, id string) (string, error) {
	switch id {
	case toolClamAV:
		_ = os.Remove(a.antivirusOff())
		if pm.name == "dnf" {
			return a.pkgCmd(pm, "purge", "clamav", "clamav-update")
		}
		return a.pkgCmd(pm, "purge", "clamav", "clamav-freshclam", "clamav-base")
	case toolCrowdSec:
		if a.secToolState(toolFirewallBouncer).Installed {
			if log, err := a.removeTool(pm, toolFirewallBouncer); err != nil {
				return log, err
			}
		}
		return a.pkgCmd(pm, "purge", "crowdsec")
	case toolFirewallBouncer:
		_ = a.unitSet("crowdsec-firewall-bouncer", false)
		pkgs := []string{}
		for _, p := range []string{"crowdsec-firewall-bouncer-nftables", "crowdsec-firewall-bouncer-iptables", "crowdsec-firewall-bouncer"} {
			if a.pkgInstalled(pm, p) {
				pkgs = append(pkgs, p)
			}
		}
		if len(pkgs) == 0 {
			return "", nil
		}
		return a.pkgCmd(pm, "purge", pkgs...)
	case toolFail2ban:
		_ = os.Remove(filepath.Join(etcRoot, "fail2ban/jail.d/navirack.local"))
		return a.pkgCmd(pm, "purge", "fail2ban")
	case toolSecurityUpdates:
		_ = a.switchTool(pm, id, false)
		if pm.name == "dnf" {
			return a.pkgCmd(pm, "remove", "dnf-automatic")
		}
		return a.pkgCmd(pm, "purge", "unattended-upgrades")
	}
	return "", nil
}

func (a *Agent) pkgInstalled(pm pkgManager, p string) bool {
	if pm.name == "apt" {
		r, err := a.run.Run(Cmd{Name: "dpkg-query", Args: []string{"-W", "-f=${Status}", p}, Timeout: 20 * time.Second})
		return err == nil && r.ExitCode == 0 && strings.Contains(string(r.Stdout), "install ok installed")
	}
	r, err := a.run.Run(Cmd{Name: "rpm", Args: []string{"-q", p}, Timeout: 20 * time.Second})
	return err == nil && r.ExitCode == 0
}

func (a *Agent) switchTool(pm pkgManager, id string, on bool) error {
	switch id {
	case toolClamAV:
		unit := "clamav-freshclam"
		if !on {
			_ = a.unitSet(unit, false)
			return os.WriteFile(a.antivirusOff(), []byte(time.Now().UTC().Format(time.RFC3339)+"\n"), 0o644)
		}
		_ = os.Remove(a.antivirusOff())
		if sigs, _ := filepath.Glob("/var/lib/clamav/*.c[lv]d"); len(sigs) == 0 {
			// First signatures now (1 to 3 minutes), so a scan works right away; the service keeps them fresh.
			_, _ = a.systemctl("stop", unit)
			_, _ = a.run.Run(Cmd{Name: "freshclam", Args: []string{"--quiet"}, Timeout: 15 * time.Minute, OwnScope: true})
		}
		if err := a.unitSet(unit, true); err != nil && has("systemctl") {
			return err
		}
		return nil
	case toolCrowdSec:
		return a.unitSet("crowdsec", on)
	case toolFirewallBouncer:
		return a.unitSet("crowdsec-firewall-bouncer", on)
	case toolFail2ban:
		return a.unitSet("fail2ban", on)
	case toolSecurityUpdates:
		if pm.name == "dnf" {
			if on {
				conf := filepath.Join(etcRoot, "dnf/automatic.conf")
				if b, err := os.ReadFile(conf); err == nil {
					s := regexp.MustCompile(`(?m)^upgrade_type\s*=.*$`).ReplaceAllString(string(b), "upgrade_type = security")
					s = regexp.MustCompile(`(?m)^apply_updates\s*=.*$`).ReplaceAllString(s, "apply_updates = yes")
					_ = os.WriteFile(conf, []byte(s), 0o644)
				}
			}
			return a.unitSet("dnf-automatic.timer", on)
		}
		v := "0"
		if on {
			v = "1"
		}
		p := filepath.Join(etcRoot, "apt/apt.conf.d/20auto-upgrades")
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		return os.WriteFile(p, []byte(fmt.Sprintf("APT::Periodic::Update-Package-Lists \"%s\";\nAPT::Periodic::Unattended-Upgrade \"%s\";\n", v, v)), 0o644)
	}
	return nil
}

// crowdsecDefaults: SSH and Linux scenarios, and the web proxy's access log (navirack-proxy writes it to its
// container output), so attacks on the sites are seen too. Best effort: CrowdSec works without them.
func (a *Agent) crowdsecDefaults() {
	_, _ = a.run.Run(Cmd{Name: "cscli", Args: []string{"collections", "install", "crowdsecurity/linux", "crowdsecurity/sshd", "crowdsecurity/traefik"}, Timeout: 5 * time.Minute, OwnScope: true})
	a.allowCloudflare()
	dir := filepath.Join(etcRoot, "crowdsec/acquis.d")
	if err := os.MkdirAll(dir, 0o755); err == nil {
		_ = os.WriteFile(filepath.Join(dir, "navirack-proxy.yaml"), []byte(`# Managed by Navirack: access log of the sites' proxy.
source: docker
container_name:
  - navirack-proxy
labels:
  type: traefik
`), 0o644)
	}
}

// allowCloudflare: behind Cloudflare the proxy's access log names Cloudflare's address, shared by thousands of visitors.
// Banned for one attacker, it would cut the sites from all of them. The panel's own bans read the visitor's address
// (bans.go) and still apply. True when the file changed.
func (a *Agent) allowCloudflare() bool {
	dir := filepath.Join(etcRoot, "crowdsec/parsers/s02-enrich")
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		return false
	}
	var b strings.Builder
	b.WriteString("# Managed by Navirack: Cloudflare's addresses are never banned, each of them carries many visitors.\nname: navirack/cloudflare\ndescription: \"Cloudflare's proxy ranges\"\nwhitelist:\n  reason: \"Cloudflare\"\n  cidr:\n")
	for _, n := range cloudflareRanges {
		b.WriteString("    - \"" + n.String() + "\"\n")
	}
	p := filepath.Join(dir, "navirack-cloudflare.yaml")
	if old, err := os.ReadFile(p); err == nil && string(old) == b.String() {
		return false
	}
	return os.WriteFile(p, []byte(b.String()), 0o644) == nil
}

// wafFailsOpen: the application firewall answered 403 to every visitor a minute after CrowdSec stopped (navirack
// waf-setup of an earlier version).
func wafFailsOpen(yml string) string {
	const mode = "          crowdsecMode: stream\n"
	if strings.Contains(yml, "updateMaxFailure") {
		return yml
	}
	return strings.Replace(yml, mode, mode+"          updateMaxFailure: -1\n", 1)
}

// watchCrowdSec: CrowdSec may be installed, and its firewall set up, long after the agent has started.
func (a *Agent) watchCrowdSec() {
	for {
		a.repairCrowdSec()
		time.Sleep(10 * time.Minute)
	}
}

// repairCrowdSec brings what an earlier version set up to this one.
func (a *Agent) repairCrowdSec() {
	if a.allowCloudflare() {
		_, _ = a.systemctl("reload", "crowdsec")
	}
	for _, dyn := range []string{filepath.Join(a.cfg.DataDir, "proxy/dynamic"), coolifyDynamic()} {
		p := filepath.Join(dyn, "navirack-waf.yaml")
		b, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		if s := wafFailsOpen(string(b)); s != string(b) {
			if err := writeLike(p, p, s); err != nil {
				log.Printf("crowdsec: %v", err)
			}
		}
	}
}

// bouncerHooks makes the firewall bouncer (nftables mode: its own tables crowdsec and crowdsec6) also filter
// the traffic Docker forwards to published ports (forward hook), not only the host's own (input): sites and
// SSH are both protected. The panel's host firewall keeps to its own table (inet navirack).
func (a *Agent) bouncerHooks() {
	p := filepath.Join(etcRoot, "crowdsec/bouncers/crowdsec-firewall-bouncer.yaml")
	b, err := os.ReadFile(p)
	if err != nil {
		return
	}
	s := string(b)
	if out, ok := setYAMLList(s, "nftables_hooks", []string{"input", "forward"}); ok {
		s = out
	} else {
		s = strings.TrimRight(s, "\n") + "\nnftables_hooks:\n  - input\n  - forward\n"
	}
	_ = os.WriteFile(p, []byte(s), 0o600)
}

// setYAMLList replaces the list under a top-level "key:" (the "  - item" lines that follow it).
func setYAMLList(conf, key string, items []string) (string, bool) {
	lines := strings.Split(conf, "\n")
	for i, l := range lines {
		if strings.TrimSpace(l) != key+":" || strings.HasPrefix(l, " ") {
			continue
		}
		j := i + 1
		for j < len(lines) && strings.HasPrefix(strings.TrimSpace(lines[j]), "- ") {
			j++
		}
		list := []string{}
		for _, c := range items {
			list = append(list, "  - "+c)
		}
		out := append(append(append([]string{}, lines[:i+1]...), list...), lines[j:]...)
		return strings.Join(out, "\n"), true
	}
	return conf, false
}

// fail2banDefaults: the SSH jail, read from the systemd journal (recent Ubuntu and Debian have no auth.log).
func (a *Agent) fail2banDefaults() error {
	dir := filepath.Join(etcRoot, "fail2ban/jail.d")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "navirack.local"), []byte(`# Managed by Navirack: removed with fail2ban from the panel.
[DEFAULT]
ignoreip = 127.0.0.1/8 ::1
bantime = 1h
findtime = 10m
maxretry = 5

[sshd]
enabled = true
backend = systemd
`), 0o644)
}
