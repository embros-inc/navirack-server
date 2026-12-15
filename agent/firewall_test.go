package main

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

var testEnv = fwEnv{SSHPorts: []int{22}, PanelPorts: []int{80, 443}, Keep: []string{"203.0.113.9", "2001:db8::9"}}

func sampleFirewall() fwConfig {
	return fwConfig{Enabled: true, Ping: true,
		Rules: []fwRule{
			{ID: "ssh", Ports: "22", Proto: "tcp", Action: "allow", From: "list", Sources: []string{"198.51.100.0/24", "2001:db8:1::/48"}},
			{ID: "db", Ports: "3306,5432", Proto: "tcp", Action: "allow", From: "internal"},
			{ID: "dns", Ports: "53", Proto: "both", Action: "allow", From: "anyone"},
			{ID: "range", Ports: "8000-8100", Proto: "udp", Action: "deny", From: "anyone"},
		},
		Blocked: []string{"192.0.2.66", "2001:db8:bad::/48"},
		Trusted: []string{"::ffff:198.51.100.7"},
	}
}

func TestValidateFirewall(t *testing.T) {
	c := sampleFirewall()
	if err := validateFirewall(&c, testEnv); err != nil {
		t.Fatal(err)
	}
	bad := map[string]func(c *fwConfig){
		"closes port 22":  func(c *fwConfig) { c.Rules = []fwRule{{Ports: "20-25", Action: "deny", From: "anyone"}} },
		"closes port 443": func(c *fwConfig) { c.Rules = []fwRule{{Ports: "443", Proto: "both", Action: "deny", From: "anyone"}} },
		"refuses 203.0.113.9": func(c *fwConfig) {
			c.Rules = []fwRule{{Ports: "22", Action: "deny", From: "list", Sources: []string{"203.0.113.0/24"}}}
		},
		"include 2001:db8::9": func(c *fwConfig) { c.Blocked = []string{"2001:db8::/32"} },
		"every address":       func(c *fwConfig) { c.Blocked = []string{"0.0.0.0/0"} },
		"invalid port":        func(c *fwConfig) { c.Rules = []fwRule{{Ports: "70000", Action: "allow", From: "anyone"}} },
		"invalid address":     func(c *fwConfig) { c.Trusted = []string{"10.0.0.300"} },
		"list the":            func(c *fwConfig) { c.Rules = []fwRule{{Ports: "25", Action: "allow", From: "list"}} },
		"invalid comment": func(c *fwConfig) {
			c.Rules = []fwRule{{Ports: "25", Action: "allow", From: "anyone", Comment: "a\"; drop"}}
		},
		"duplicate": func(c *fwConfig) {
			c.Rules = []fwRule{{ID: "a", Ports: "25", Action: "allow", From: "anyone"}, {ID: "a", Ports: "26", Action: "allow", From: "anyone"}}
		},
	}
	for want, f := range bad {
		c := sampleFirewall()
		f(&c)
		err := validateFirewall(&c, testEnv)
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: got %v", want, err)
		}
	}
	// UDP on a protected port does not carry SSH or the panel.
	c = fwConfig{Enabled: true, Rules: []fwRule{{Ports: "443", Proto: "udp", Action: "deny", From: "anyone"}}}
	if err := validateFirewall(&c, testEnv); err != nil {
		t.Fatal(err)
	}
}

func TestRenderFirewall(t *testing.T) {
	c := sampleFirewall()
	if err := validateFirewall(&c, testEnv); err != nil {
		t.Fatal(err)
	}
	s := renderFirewall(c, testEnv)
	for _, want := range []string{
		"table inet navirack\ndelete table inet navirack\n",
		"policy drop;",
		"type filter hook forward priority filter - 1; policy accept;",
		"elements = { 192.0.2.66 }",
		"elements = { 2001:db8:bad::/48 }",
		"elements = { 198.51.100.7 }", // v4-mapped trusted address unmapped
		"elements = { 203.0.113.9 }",
		`ip saddr @keep4 meta l4proto tcp th dport { 22, 80, 443 } accept comment "keep"`,
		`ip saddr { 198.51.100.0/24 } meta l4proto tcp th dport 22 accept comment "ssh"`,
		`ip6 saddr { 2001:db8:1::/48 } meta l4proto tcp th dport 22 accept comment "ssh"`,
		`ip6 saddr @internal6 meta l4proto tcp th dport { 3306, 5432 } accept comment "db"`,
		`iifname "wg*" meta l4proto tcp th dport { 3306, 5432 } accept comment "db"`,
		`meta l4proto { tcp, udp } th dport 53 accept comment "dns"`,
		`meta l4proto udp th dport 8000-8100 drop comment "range"`,
		// 80 and 443 are not mentioned: open to anyone; 22 is restricted by the user.
		`meta l4proto tcp th dport { 80, 443 } accept comment "protected"`,
		`meta l4proto tcp ct original proto-dst { 80, 443 } accept comment "protected"`,
		`meta l4proto { tcp, udp } ct original proto-dst 53 accept comment "dns"`,
		"ct state new ct status dnat jump published",
		"nd-neighbor-solicit",
		"icmpv6 type echo-request limit rate 20/second accept",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("missing %q in\n%s", want, s)
		}
	}
	if strings.Contains(s, `th dport { 22, 80, 443 } accept comment "protected"`) {
		t.Error("port 22 restricted by a rule must not be opened to anyone")
	}
	off := renderFirewall(fwConfig{}, testEnv)
	if off != "table inet navirack\ndelete table inet navirack\n" {
		t.Errorf("disabled: %q", off)
	}
}

// TestRenderFirewallNft checks the rendered script with the real nft parser when it can run (root, nftables).
func TestRenderFirewallNft(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root")
	}
	if _, err := exec.LookPath("nft"); err != nil {
		t.Skip("nft missing")
	}
	c := sampleFirewall()
	_ = validateFirewall(&c, testEnv)
	for _, cfg := range []fwConfig{c, {Enabled: true}, {}} {
		cmd := exec.Command("unshare", "-n", "nft", "-f", "-")
		cmd.Stdin = strings.NewReader(renderFirewall(cfg, testEnv))
		if out, err := cmd.CombinedOutput(); err != nil {
			if strings.Contains(string(out), "Operation not permitted") {
				t.Skip("no network namespace here")
			}
			t.Fatalf("nft refused the script: %v\n%s\n%s", err, out, renderFirewall(cfg, testEnv))
		}
	}
}

func TestParseSS(t *testing.T) {
	est := []byte("0 0 192.0.2.10:22 203.0.113.9:51514\n0 0 [::ffff:192.0.2.10]:22 [::ffff:198.51.100.4]:40000\n0 0 [2001:db8::10]:2222 [2001:db8::9]:5000\n0 0 192.0.2.10:443 203.0.113.50:1234\n0 0 127.0.0.1:22 127.0.0.1:9999\n")
	got := parseSSPeers(est, []int{22, 2222})
	if strings.Join(got, ",") != "203.0.113.9,198.51.100.4,2001:db8::9" {
		t.Errorf("peers: %v", got)
	}
	lst := []byte(`tcp   LISTEN 0      4096         0.0.0.0:22        0.0.0.0:*    users:(("sshd",pid=1,fd=3))
tcp   LISTEN 0      4096            [::]:22           [::]:*    users:(("sshd",pid=1,fd=4))
tcp   LISTEN 0      4096       127.0.0.1:5432      0.0.0.0:*    users:(("postgres",pid=9,fd=5))
udp   UNCONN 0      0       [fe80::1%eth0]:546        [::]:*
`)
	l := parseSSListen(lst)
	if len(l) != 4 || l[0].Port != 22 || l[0].Process != "sshd" || !l[0].Public || l[len(l)-1].Port != 5432 || l[len(l)-1].Public {
		t.Errorf("listen: %+v", l)
	}
	dp := parseDockerPorts([]byte("navirack-proxy\t0.0.0.0:80->80/tcp, [::]:80->80/tcp, 0.0.0.0:443->443/tcp, 0.0.0.0:443->443/udp\nnavirack-sftpgo\t0.0.0.0:2022->2022/tcp\nnavirack-panel-1\t3000/tcp\n"))
	if len(dp) != 4 || dp[3].Port != 2022 {
		t.Errorf("docker: %+v", dp)
	}
}

// TestDumpFirewall writes a rendered script for manual checks: NAVIRACK_FW_DUMP=<file>.
func TestDumpFirewall(t *testing.T) {
	path := os.Getenv("NAVIRACK_FW_DUMP")
	if path == "" {
		t.Skip()
	}
	c := fwConfig{Enabled: true, Rules: []fwRule{
		{ID: "web", Ports: "8080", Proto: "tcp", Action: "allow", From: "list", Sources: []string{"10.9.0.0/24"}},
		{ID: "intra", Ports: "9090", Proto: "tcp", Action: "allow", From: "internal"},
	}}
	env := fwEnv{SSHPorts: []int{22}, PanelPorts: []int{443}}
	if err := validateFirewall(&c, env); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(path, []byte(renderFirewall(c, env)), 0o644)
}
