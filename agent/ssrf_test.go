package main

import (
	"net"
	"strings"
	"testing"
)

func TestIsPrivateIP(t *testing.T) {
	private := []string{"127.0.0.1", "10.0.0.5", "172.16.9.1", "172.31.255.1", "192.168.1.1",
		"169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1"}
	for _, s := range private {
		if !isPrivateIP(net.ParseIP(s)) {
			t.Errorf("%s should be private", s)
		}
	}
	public := []string{"8.8.8.8", "1.1.1.1", "93.184.216.34", "172.15.0.1", "172.32.0.1", "2606:4700::1"}
	for _, s := range public {
		if isPrivateIP(net.ParseIP(s)) {
			t.Errorf("%s should be public", s)
		}
	}
}

func TestGitRepoHost(t *testing.T) {
	cases := map[string]string{
		"https://github.com/owner/repo.git":    "github.com",
		"https://10.0.0.5:8443/owner/repo.git": "10.0.0.5",
		"ssh://git@gitlab.example.com/x.git":   "gitlab.example.com",
		"git@127.0.0.1:owner/repo.git":         "127.0.0.1",
		"https://[2606:4700::1]/x.git":         "2606:4700::1",
	}
	for repo, want := range cases {
		got, err := gitRepoHost(repo)
		if err != nil {
			t.Errorf("%s: unexpected error %v", repo, err)
			continue
		}
		if got != want {
			t.Errorf("%s: host = %q, want %q", repo, got, want)
		}
	}
	if _, err := gitRepoHost("file:///etc/passwd"); err == nil {
		t.Error("file:// repo should be rejected")
	}
}

func TestAddrAllowed(t *testing.T) {
	if !addrAllowed(net.ParseIP("8.8.8.8")) {
		t.Error("public address should be allowed")
	}
	if addrAllowed(net.ParseIP("127.0.0.1")) {
		t.Error("loopback should be refused without an allow-list")
	}
	t.Setenv("AGENT_SSRF_ALLOW", "10.0.0.0/8")
	if !addrAllowed(net.ParseIP("10.1.2.3")) {
		t.Error("allow-listed CIDR should be permitted")
	}
	if addrAllowed(net.ParseIP("192.168.0.1")) {
		t.Error("address outside the allow-list should be refused")
	}
}

func TestAssertPublicHost(t *testing.T) {
	if err := assertPublicHost("127.0.0.1"); err == nil {
		t.Error("loopback host should be refused")
	}
	if err := assertPublicHost("8.8.8.8"); err != nil {
		t.Errorf("public host should pass: %v", err)
	}
}

func TestResolveAllowedHostLiteral(t *testing.T) {
	ips, err := resolveAllowedHost("8.8.8.8")
	if err != nil || len(ips) != 1 || ips[0].String() != "8.8.8.8" {
		t.Errorf("public literal IP should return itself: %v %v", ips, err)
	}
	if _, err := resolveAllowedHost("10.0.0.5"); err == nil {
		t.Error("private literal IP should be refused")
	}
}

func TestGitHTTPSHardening(t *testing.T) {
	// https repo: redirects off + the verified IP pinned.
	got := strings.Join(gitHTTPSHardening("https://user@forge.example.com:8443/x.git", []net.IP{net.ParseIP("93.184.216.34")}), " ")
	want := "-c http.followRedirects=false -c http.curloptResolve=forge.example.com:8443:93.184.216.34"
	if got != want {
		t.Errorf("https hardening = %q, want %q", got, want)
	}
	// ssh/scp repo: no pin, but redirects still off.
	if got := strings.Join(gitHTTPSHardening("git@forge.example.com:x.git", nil), " "); got != "-c http.followRedirects=false" {
		t.Errorf("ssh hardening = %q", got)
	}
}
