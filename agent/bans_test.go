package main

import (
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestBanScript(t *testing.T) {
	s, n := banScript([]banEntry{
		{IP: "203.0.113.7", Seconds: 3600},
		{IP: "2001:db8::1", Seconds: 0},
		{IP: "203.0.113.7", Seconds: 10},           // duplicate
		{IP: "1.2.3.4; flush ruleset", Seconds: 1}, // injection attempt: not an address
		{IP: "::ffff:198.51.100.9", Seconds: 60},
		{IP: "10.0.0.1", Seconds: -1},
	})
	if n != 3 {
		t.Fatalf("count %d\n%s", n, s)
	}
	for _, want := range []string{
		"add table inet navirack_bans\ndelete table inet navirack_bans\n",
		"elements = { 203.0.113.7 timeout 3600s, 198.51.100.9 timeout 60s }",
		"elements = { 2001:db8::1 }",
		"type filter hook input priority -5; policy accept;",
		"type filter hook forward priority -5; policy accept;",
		"ct state established,related accept",
	} {
		if !strings.Contains(s, want) {
			t.Fatalf("missing %q in\n%s", want, s)
		}
	}
	if strings.Contains(s, "flush ruleset") || strings.Contains(s, "10.0.0.1") {
		t.Fatalf("invalid entries must be skipped:\n%s", s)
	}
	empty, n := banScript(nil)
	if n != 0 || strings.Contains(empty, "elements") {
		t.Fatalf("%d %s", n, empty)
	}
}

func TestApplyBansUsesNft(t *testing.T) {
	a, _, _ := newTestAgent(t)
	old := lookPath
	lookPath = func(string) (string, error) { return "/usr/sbin/nft", nil }
	t.Cleanup(func() { lookPath = old })
	var script string
	a.run = runFunc(func(c Cmd) (Result, error) {
		if c.Name == "nft" {
			b := new(strings.Builder)
			buf := make([]byte, 4096)
			for {
				k, err := c.Stdin.Read(buf)
				b.Write(buf[:k])
				if err != nil {
					break
				}
			}
			script = b.String()
		}
		return Result{}, nil
	})
	r, err := a.applyBans([]banEntry{{IP: "203.0.113.7", Seconds: 60}})
	if err != nil || !r.Applied || r.Count != 1 || !strings.Contains(script, "203.0.113.7 timeout 60s") {
		t.Fatalf("%+v %v %s", r, err, script)
	}
}

func TestWebAuthFailuresFromAccessLog(t *testing.T) {
	lines := []string{
		`198.51.100.4 - - [19/Dec/2026:21:00:01 +0000] "POST /wp-login.php HTTP/2.0" 200 4523 "-" "curl/8" 101 "boutique-prod@docker" "http://172.18.0.5:80" 12ms`,
		`198.51.100.4 - - [19/Dec/2026:21:00:03 +0000] "POST /wp-login.php HTTP/2.0" 200 4523 "-" "curl/8" 102 "boutique-prod@docker" "http://172.18.0.5:80" 12ms`,
		`198.51.100.4 - - [19/Dec/2026:21:00:05 +0000] "POST /xmlrpc.php HTTP/1.1" 200 400 "-" "x" 103 "boutique-prod@docker" "http://172.18.0.5:80" 5ms`,        // Jetpack, the app: no telling a failure
		`203.0.113.9 - - [19/Dec/2026:21:00:06 +0000] "POST /wp-login.php HTTP/2.0" 302 0 "-" "Mozilla" 104 "boutique-prod@docker" "http://172.18.0.5:80" 30ms`,  // success
		`203.0.113.9 - - [19/Dec/2026:21:00:07 +0000] "GET /wp-login.php HTTP/2.0" 200 4523 "-" "Mozilla" 105 "boutique-prod@docker" "http://172.18.0.5:80" 8ms`, // page view
		`2001:db8::5 - - [19/Dec/2026:21:00:09 +0000] "POST /blog/wp-login.php?redirect_to=x HTTP/2.0" 200 4523 "-" "x" 106 "blog@file" "http://x" 9ms`,
		`not a log line`,
	}
	got := webAuthFailuresFrom(lines)
	if len(got) != 2 {
		t.Fatalf("%+v", got)
	}
	if got[0].IP != "198.51.100.4" || got[0].Count != 2 || got[0].Host != "boutique-prod" || got[0].Last != "2026-12-19T21:00:03Z" {
		t.Fatalf("%+v", got[0])
	}
	if got[1].IP != "2001:db8::5" || got[1].Count != 1 || got[1].Host != "blog" {
		t.Fatalf("%+v", got[1])
	}
}

func TestWebAuthFailuresWithoutProxy(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "logs" {
			return Result{ExitCode: 1, Stderr: []byte("No such container")}, true
		}
		return Result{}, false
	}
	got, err := a.webAuthFailures(time.Now().Add(-48 * time.Hour))
	if err != nil || len(got) != 0 {
		t.Fatalf("%+v %v", got, err)
	}
	for _, c := range fr.calls {
		if c.Args[0] == "logs" {
			since, _ := time.Parse(time.RFC3339, c.Args[2])
			if time.Since(since) > 25*time.Hour {
				t.Fatalf("reads at most a day back: %v", c.Args)
			}
		}
	}
}

// runFunc adapts a function to the Runner interface.
type runFunc func(Cmd) (Result, error)

func (f runFunc) Run(c Cmd) (Result, error) { return f(c) }

// Attack probe: behind Cloudflare the visitor is CF-Connecting-IP, believed only when the connection came from Cloudflare.
func TestWebAuthFailuresBehindCloudflare(t *testing.T) {
	j := func(client, cf, path string, status int) string {
		h := ""
		if cf != "" {
			h = `,"request_Cf-Connecting-Ip":"` + cf + `"`
		}
		return `{"ClientHost":"` + client + `","RequestMethod":"POST","RequestPath":"` + path + `","DownstreamStatus":` + strconv.Itoa(status) +
			`,"RouterName":"shop@docker","StartUTC":"2026-12-20T02:00:00.123Z"` + h + `}`
	}
	lines := []string{
		j("104.16.0.10", "198.51.100.30", "/wp-login.php", 200),       // through Cloudflare: the visitor
		j("2606:4700::6810:1", "198.51.100.30", "/wp-login.php", 200), // Cloudflare over IPv6, same visitor
		j("203.0.113.66", "198.51.100.99", "/wp-login.php", 200),      // straight to the server: the header is a lie
		j("162.158.1.1", "", "/wp-login.php", 200),                    // Cloudflare without the header: stays Cloudflare
		j("198.51.100.31", "", "/wp-login.php", 302),                  // success
		`{"broken json`,
	}
	got := webAuthFailuresFrom(lines)
	byIP := map[string]webAuthFailure{}
	for _, f := range got {
		byIP[f.IP] = f
	}
	if byIP["198.51.100.30"].Count != 2 || byIP["198.51.100.30"].Host != "shop" || byIP["198.51.100.30"].Last != "2026-12-20T02:00:00Z" {
		t.Fatalf("visitor behind Cloudflare: %+v", got)
	}
	if _, ok := byIP["198.51.100.99"]; ok {
		t.Fatalf("a forged CF-Connecting-IP was believed: %+v", got)
	}
	if byIP["203.0.113.66"].Count != 1 || byIP["162.158.1.1"].Count != 1 || len(got) != 3 {
		t.Fatalf("%+v", got)
	}
}
