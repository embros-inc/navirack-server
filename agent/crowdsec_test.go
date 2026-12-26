package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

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
