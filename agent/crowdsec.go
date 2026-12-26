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

// repairCrowdSec brings what an earlier version set up to this one.
func (a *Agent) repairCrowdSec() {
	if a.allowCloudflare() {
		_, _ = a.must(Cmd{Name: "systemctl", Args: []string{"reload", "crowdsec"}, Timeout: time.Minute})
	}
	// The application firewall answered 403 to every visitor a minute after CrowdSec stopped (navirack waf-setup).
	p := filepath.Join(a.cfg.DataDir, "proxy/dynamic/navirack-waf.yaml")
	if b, err := os.ReadFile(p); err == nil && !strings.Contains(string(b), "updateMaxFailure") {
		const mode = "          crowdsecMode: stream\n"
		if s := strings.Replace(string(b), mode, mode+"          updateMaxFailure: -1\n", 1); s != string(b) {
			if err := writeFileAtomic(p, []byte(s), 0o600); err != nil {
				log.Printf("crowdsec: %v", err)
			}
		}
	}
}
