package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type toolHost struct {
	bins     map[string]bool
	cmds     []string
	active   map[string]bool
	failPkgs map[string]bool
}

func (h *toolHost) Run(c Cmd) (Result, error) {
	line := c.Name + " " + strings.Join(c.Args, " ")
	h.cmds = append(h.cmds, line)
	switch c.Name {
	case "apt-get":
		verb, pkgs := "", []string{}
		for i, a := range c.Args {
			if a == "install" || a == "purge" {
				verb, pkgs = a, c.Args[i+1:]
			}
		}
		for _, p := range pkgs {
			if h.failPkgs[p] {
				return Result{ExitCode: 100, Stderr: []byte("E: Unable to locate package " + p)}, nil
			}
			bin := map[string]string{"clamav": "clamscan", "crowdsec": "cscli", "fail2ban": "fail2ban-client", "unattended-upgrades": "unattended-upgrade", "crowdsec-firewall-bouncer-nftables": "crowdsec-firewall-bouncer"}[p]
			if bin != "" {
				h.bins[bin] = verb == "install"
			}
		}
		return Result{Stdout: []byte("done\n")}, nil
	case "systemctl":
		switch c.Args[0] {
		case "is-active":
			if h.active[c.Args[len(c.Args)-1]] {
				return Result{}, nil
			}
			return Result{ExitCode: 3}, nil
		case "enable", "disable":
			h.active[c.Args[len(c.Args)-1]] = c.Args[0] == "enable"
		}
		return Result{}, nil
	}
	return Result{Stdout: []byte("v1\n")}, nil
}

func newToolAgent(t *testing.T) (*Agent, *toolHost) {
	t.Helper()
	h := &toolHost{bins: map[string]bool{"apt-get": true}, active: map[string]bool{}, failPkgs: map[string]bool{}}
	oldLook, oldEtc := lookPath, etcRoot
	lookPath = func(f string) (string, error) {
		if h.bins[f] {
			return "/usr/bin/" + f, nil
		}
		return "", errors.New("not found")
	}
	etcRoot = t.TempDir()
	t.Cleanup(func() { lookPath, etcRoot = oldLook, oldEtc })
	return &Agent{cfg: &Config{DataDir: t.TempDir()}, run: h}, h
}

func toolOf(t *testing.T, a *Agent, id string) secTool {
	t.Helper()
	list, _ := a.securityTools()
	for _, x := range list {
		if x.ID == id {
			return x
		}
	}
	t.Fatalf("tool %s missing", id)
	return secTool{}
}

func TestFail2banInstallSwitchRemove(t *testing.T) {
	a, h := newToolAgent(t)
	if toolOf(t, a, toolFail2ban).Installed {
		t.Fatal("not installed at first")
	}
	if _, err := a.securityToolAction(toolFail2ban, "install"); err != nil {
		t.Fatal(err)
	}
	f := toolOf(t, a, toolFail2ban)
	if !f.Installed || !f.Active {
		t.Fatalf("%+v", f)
	}
	jail, _ := os.ReadFile(filepath.Join(etcRoot, "fail2ban/jail.d/navirack.local"))
	if !strings.Contains(string(jail), "[sshd]") || !strings.Contains(string(jail), "backend = systemd") {
		t.Fatal(string(jail))
	}
	if !strings.Contains(strings.Join(h.cmds, "\n"), "DPkg::Lock::Timeout") {
		t.Fatal("apt must wait for the lock")
	}
	if _, err := a.securityToolAction(toolFail2ban, "disable"); err != nil || toolOf(t, a, toolFail2ban).Active {
		t.Fatal("disable", err)
	}
	if _, err := a.securityToolAction(toolFail2ban, "uninstall"); err != nil || toolOf(t, a, toolFail2ban).Installed {
		t.Fatal("uninstall", err)
	}
	if fileExists(filepath.Join(etcRoot, "fail2ban/jail.d/navirack.local")) {
		t.Fatal("the managed jail goes with the package")
	}
}

func TestBouncerNeedsCrowdSecAndFiltersDockerTraffic(t *testing.T) {
	a, _ := newToolAgent(t)
	if _, err := a.securityToolAction(toolFirewallBouncer, "install"); err == nil || !strings.Contains(err.Error(), "CrowdSec first") {
		t.Fatal(err)
	}
	if _, err := a.securityToolAction(toolCrowdSec, "install"); err != nil {
		t.Fatal(err)
	}
	if !fileExists(filepath.Join(etcRoot, "crowdsec/acquis.d/navirack-proxy.yaml")) {
		t.Fatal("the proxy's access log is read by CrowdSec")
	}
	conf := filepath.Join(etcRoot, "crowdsec/bouncers/crowdsec-firewall-bouncer.yaml")
	os.MkdirAll(filepath.Dir(conf), 0o755)
	os.WriteFile(conf, []byte("mode: nftables\nnftables_hooks:\n  - input\nlog_mode: file\n"), 0o600)
	if _, err := a.securityToolAction(toolFirewallBouncer, "install"); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(conf)
	if string(b) != "mode: nftables\nnftables_hooks:\n  - input\n  - forward\nlog_mode: file\n" {
		t.Fatalf("%q", b)
	}
	if !toolOf(t, a, toolFirewallBouncer).Active {
		t.Fatal("bouncer running")
	}
}

func TestAntivirusSwitchedOffRefusesScans(t *testing.T) {
	a, h := newToolAgent(t)
	h.bins["clamscan"] = true
	if _, err := a.securityToolAction(toolClamAV, "disable"); err != nil {
		t.Fatal(err)
	}
	if toolOf(t, a, toolClamAV).Active {
		t.Fatal("antivirus off")
	}
	if _, err := a.clamscan(nil); err != errAntivirusOff {
		t.Fatal(err)
	}
	if _, err := a.securityToolAction(toolClamAV, "enable"); err != nil || !toolOf(t, a, toolClamAV).Active {
		t.Fatal(err)
	}
}

func TestSecurityUpdatesToggle(t *testing.T) {
	a, _ := newToolAgent(t)
	if _, err := a.securityToolAction(toolSecurityUpdates, "install"); err != nil {
		t.Fatal(err)
	}
	if !toolOf(t, a, toolSecurityUpdates).Active {
		t.Fatal("on after install")
	}
	a.securityToolAction(toolSecurityUpdates, "disable")
	b, _ := os.ReadFile(filepath.Join(etcRoot, "apt/apt.conf.d/20auto-upgrades"))
	if !strings.Contains(string(b), `Unattended-Upgrade "0"`) || toolOf(t, a, toolSecurityUpdates).Active {
		t.Fatal(string(b))
	}
	if _, err := a.securityToolAction("nmap", "install"); err == nil {
		t.Fatal("unknown tools are refused")
	}
	if _, err := a.securityToolAction(toolFail2ban, "enable"); err == nil {
		t.Fatal("cannot switch on a tool that is not installed")
	}
}

func TestCrowdSecNeverCutsTheSites(t *testing.T) {
	a, _, _ := newTestAgent(t)
	old := etcRoot
	etcRoot = t.TempDir()
	defer func() { etcRoot = old }()
	if a.allowCloudflare() {
		t.Error("nothing to write without CrowdSec")
	}
	dir := filepath.Join(etcRoot, "crowdsec/parsers/s02-enrich")
	os.MkdirAll(dir, 0o755)
	waf := filepath.Join(a.cfg.DataDir, "proxy/dynamic/navirack-waf.yaml")
	os.MkdirAll(filepath.Dir(waf), 0o755)
	os.WriteFile(waf, []byte("        bouncer:\n          enabled: true\n          crowdsecMode: stream\n          crowdsecLapiHost: x\n"), 0o600)
	coolify := t.TempDir()
	t.Setenv("AGENT_COOLIFY_DYNAMIC", coolify)
	os.WriteFile(filepath.Join(coolify, "navirack-waf.yaml"), []byte("          crowdsecMode: stream\n"), 0o640)
	a.repairCrowdSec()
	if b, _ := os.ReadFile(filepath.Join(coolify, "navirack-waf.yaml")); !strings.Contains(string(b), "updateMaxFailure: -1") {
		t.Errorf("next to Coolify: %s", b)
	}
	b, _ := os.ReadFile(filepath.Join(dir, "navirack-cloudflare.yaml"))
	if !strings.Contains(string(b), "173.245.48.0/20") || !strings.Contains(string(b), "2606:4700::/32") {
		t.Errorf("%s", b)
	}
	first, _ := os.ReadFile(waf)
	if !strings.Contains(string(first), "stream\n          updateMaxFailure: -1\n          crowdsecLapiHost") {
		t.Errorf("%s", first)
	}
	a.repairCrowdSec()
	if again, _ := os.ReadFile(waf); string(again) != string(first) || a.allowCloudflare() {
		t.Error("a second start must change nothing")
	}
}
