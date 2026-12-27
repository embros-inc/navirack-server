package main

// IP bans decided by the panel (repeated failed sign-ins): the server drops new connections from those addresses in
// its own nftables table (inet navirack_bans), apart from the host firewall's table (inet navirack) and CrowdSec's.
// The whole table is replaced in one transaction each time the panel sends the list, so a lifted ban disappears at
// once and a ban that ran out is removed by the kernel (set timeouts). Established connections (the panel's own,
// an SSH session already open) are kept: only new ones are dropped.
//
// Failed WordPress logins are read from the proxy's access log (Traefik, JSON or common log format): POST /wp-login.php
// answered 200 (a success redirects), and POST /xmlrpc.php, the usual brute-force target.

import (
	"encoding/json"
	"fmt"
	"net"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const banTable = "navirack_bans"

type banEntry struct {
	IP      string `json:"ip"`
	Seconds int    `json:"seconds"`
}

type banResult struct {
	Applied bool   `json:"applied"`
	Count   int    `json:"count"`
	Reason  string `json:"reason,omitempty"`
}

// banScript is the nftables transaction that replaces the table with the given bans (invalid addresses skipped).
func banScript(bans []banEntry) (string, int) {
	var v4, v6 []string
	seen := map[string]bool{}
	for _, b := range bans {
		ip := net.ParseIP(strings.TrimSpace(b.IP))
		if ip == nil || seen[ip.String()] || b.Seconds < 0 {
			continue
		}
		seen[ip.String()] = true
		el := ip.String()
		if b.Seconds > 0 {
			el += " timeout " + strconv.Itoa(b.Seconds) + "s"
		}
		if ip.To4() != nil {
			v4 = append(v4, el)
		} else {
			v6 = append(v6, el)
		}
		if len(v4)+len(v6) >= 5000 {
			break
		}
	}
	elements := func(list []string) string {
		if len(list) == 0 {
			return ""
		}
		return "\t\telements = { " + strings.Join(list, ", ") + " }\n"
	}
	chain := func(hook string) string {
		return "\tchain " + hook + " {\n\t\ttype filter hook " + hook + " priority -5; policy accept;\n" +
			"\t\tct state established,related accept\n\t\tip saddr @v4 drop\n\t\tip6 saddr @v6 drop\n\t}\n"
	}
	var b strings.Builder
	// add + delete + define in one transaction: atomic replacement, whether the table existed or not.
	b.WriteString("add table inet " + banTable + "\ndelete table inet " + banTable + "\n")
	b.WriteString("table inet " + banTable + " {\n")
	b.WriteString("\tset v4 {\n\t\ttype ipv4_addr\n\t\tflags timeout\n" + elements(v4) + "\t}\n")
	b.WriteString("\tset v6 {\n\t\ttype ipv6_addr\n\t\tflags timeout\n" + elements(v6) + "\t}\n")
	b.WriteString(chain("input"))
	b.WriteString(chain("forward"))
	b.WriteString("}\n")
	return b.String(), len(v4) + len(v6)
}

func (a *Agent) applyBans(bans []banEntry) (banResult, error) {
	if _, err := lookPath("nft"); err != nil {
		return banResult{Reason: "nftables (nft) is not installed"}, nil
	}
	kept := make([]banEntry, 0, len(bans))
	trusted := a.trustedNets()
	for _, b := range bans {
		if !inNets(trusted, net.ParseIP(strings.TrimSpace(b.IP))) {
			kept = append(kept, b)
		}
	}
	script, n := banScript(kept)
	if err := a.nftApply(script, false); err != nil {
		return banResult{}, fmt.Errorf("applying the bans failed: %v", err)
	}
	return banResult{Applied: true, Count: n}, nil
}

// trustedNets: the load balancer, the CDN or the office named on the Capacity page. Many visitors share such an address:
// what one of them does never bans it on this server.
func (a *Agent) trustedNets() []*net.IPNet {
	var out []*net.IPNet
	for _, s := range a.loadCapacity().TrustedAddresses {
		s = strings.TrimSpace(s)
		if ip := net.ParseIP(s); ip != nil {
			s = ip.String() + "/128"
			if ip.To4() != nil {
				s = ip.To4().String() + "/32"
			}
		}
		if _, n, err := net.ParseCIDR(s); err == nil {
			out = append(out, n)
		}
	}
	return out
}

func inNets(nets []*net.IPNet, ip net.IP) bool {
	if ip == nil {
		return false
	}
	for _, n := range nets {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

type webAuthFailure struct {
	IP    string `json:"ip"`
	Count int    `json:"count"`
	Host  string `json:"host"`
	Last  string `json:"last"`
}

// clfRe reads Traefik's common log format: client, time, request line, status, then (after size, referer and agent)
// the request count and the router name.
var clfRe = regexp.MustCompile(`^(\S+) \S+ \S+ \[([^\]]+)\] "(\S+) (\S+) [^"]*" (\d{3}) \S+ "[^"]*" "[^"]*" \d+ "([^"]*)"`)

// cloudflareRanges: Cloudflare's proxy ranges (https://www.cloudflare.com/ips/, as in the panel's lib/client-ip.ts).
var cloudflareRanges = func() []*net.IPNet {
	var out []*net.IPNet
	for _, c := range []string{"173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
		"190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14",
		"172.64.0.0/13", "131.0.72.0/22", "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
		"2a06:98c0::/29", "2c0f:f248::/32"} {
		if _, n, err := net.ParseCIDR(c); err == nil {
			out = append(out, n)
		}
	}
	return out
}()

func isCloudflareIP(ip net.IP) bool {
	return inNets(cloudflareRanges, ip)
}

// accessEntry is one request of the proxy's access log, from either format.
type accessEntry struct {
	client net.IP
	at     time.Time
	method string
	path   string
	status int
	router string
}

// parseAccessLine reads one line of Traefik's access log: JSON (written since 2.0, it keeps the CF-Connecting-IP
// header) or the common log format of earlier installations. Behind Cloudflare's proxy every visitor arrives from a
// Cloudflare address: the visitor is then the CF-Connecting-IP header, believed only when the connection really came
// from Cloudflare (a visitor reaching the server directly cannot name someone else, and get them banned, with it).
func parseAccessLine(l string) (accessEntry, bool) {
	l = strings.TrimSpace(l)
	if strings.HasPrefix(l, "{") {
		var j struct {
			ClientHost       string `json:"ClientHost"`
			RequestMethod    string `json:"RequestMethod"`
			RequestPath      string `json:"RequestPath"`
			DownstreamStatus int    `json:"DownstreamStatus"`
			RouterName       string `json:"RouterName"`
			StartUTC         string `json:"StartUTC"`
			CfConnectingIP   string `json:"request_Cf-Connecting-Ip"`
		}
		if json.Unmarshal([]byte(l), &j) != nil {
			return accessEntry{}, false
		}
		ip := net.ParseIP(strings.TrimSpace(j.ClientHost))
		if ip == nil {
			return accessEntry{}, false
		}
		if isCloudflareIP(ip) {
			if v := net.ParseIP(strings.TrimSpace(j.CfConnectingIP)); v != nil {
				ip = v
			}
		}
		at, _ := time.Parse(time.RFC3339Nano, j.StartUTC)
		return accessEntry{client: ip, at: at, method: j.RequestMethod, path: j.RequestPath, status: j.DownstreamStatus, router: j.RouterName}, true
	}
	m := clfRe.FindStringSubmatch(l)
	if m == nil {
		return accessEntry{}, false
	}
	ip := net.ParseIP(m[1])
	if ip == nil {
		return accessEntry{}, false
	}
	at, _ := time.Parse("02/Jan/2006:15:04:05 -0700", m[2])
	status, _ := strconv.Atoi(m[5])
	return accessEntry{client: ip, at: at, method: m[3], path: m[4], status: status, router: m[6]}, true
}

// webAuthFailuresFrom counts failed WordPress logins per address in access log lines.
func webAuthFailuresFrom(lines []string) []webAuthFailure {
	c := webAuthCounter{}
	for _, l := range lines {
		c.add(l)
	}
	return c.list()
}

// webAuthCounter keeps the counts only: the access log goes through it one line at a time.
type webAuthCounter map[string]*webAuthFailure

func (agg webAuthCounter) add(l string) {
	// Most lines are page views: they are told apart before the costly parsing.
	if !strings.Contains(l, "POST") {
		return
	}
	e, ok := parseAccessLine(l)
	if !ok || e.method != "POST" {
		return
	}
	path := e.path
	if i := strings.IndexAny(path, "?#"); i >= 0 {
		path = path[:i]
	}
	// xmlrpc.php answers 200 whether the sign-in worked or not, and Jetpack, the WordPress app and remote management
	// tools live on it: the log cannot tell a failure there, so it is not counted.
	if !strings.HasSuffix(path, "/wp-login.php") || e.status != 200 {
		return
	}
	// A Cloudflare address left here (no header) is never banned by the panel: counting it is harmless.
	last := ""
	if !e.at.IsZero() {
		last = e.at.UTC().Format(time.RFC3339)
	}
	k := e.client.String()
	f := agg[k]
	if f == nil {
		f = &webAuthFailure{IP: k}
		agg[k] = f
	}
	f.Count++
	if last > f.Last {
		f.Last = last
	}
	if f.Host == "" {
		f.Host = strings.TrimSuffix(strings.TrimSuffix(e.router, "@docker"), "@file")
	}
}

func (agg webAuthCounter) list() []webAuthFailure {
	out := make([]webAuthFailure, 0, len(agg))
	for _, f := range agg {
		out = append(out, *f)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].IP < out[j].IP })
	return out
}

func (a *Agent) webAuthFailures(since time.Time) ([]webAuthFailure, error) {
	if time.Since(since) > 24*time.Hour {
		since = time.Now().Add(-24 * time.Hour)
	}
	found := webAuthCounter{}
	lines := &lineFeed{line: found.add}
	r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"logs", "--since", since.UTC().Format(time.RFC3339), a.ecfg().proxyContainer()}, Stdout: lines, Timeout: 60 * time.Second})
	if err != nil {
		return nil, err
	}
	if r.ExitCode != 0 {
		return []webAuthFailure{}, nil // no proxy on this server (Coolify or Kubernetes mode)
	}
	lines.flush()
	trusted := a.trustedNets()
	for ip := range found {
		if inNets(trusted, net.ParseIP(ip)) {
			delete(found, ip)
		}
	}
	return found.list(), nil
}
