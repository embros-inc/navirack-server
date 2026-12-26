package main

import (
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// allowCloudflare: behind Cloudflare the proxy's access log names Cloudflare's address, shared by thousands of visitors.
// Banned for one attacker, it would cut the sites from all of them.
// True when the file changed.
func (a *Agent) allowCloudflare() bool {
	dir := filepath.Join(etcRoot, "crowdsec/parsers/s02-enrich")
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		return false
	}
	var b strings.Builder
	b.WriteString("# Managed by Navirack: Cloudflare's addresses are never banned, each of them carries many visitors.\nname: navirack/cloudflare\ndescription: \"Cloudflare's proxy ranges\"\nwhitelist:\n  reason: \"Cloudflare\"\n  cidr:\n")
	for _, n := range cloudflareRanges {
		b.WriteString("    - \"" + n + "\"\n")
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
		_, _ = a.must(Cmd{Name: "systemctl", Args: []string{"reload", "crowdsec"}, Timeout: time.Minute})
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
