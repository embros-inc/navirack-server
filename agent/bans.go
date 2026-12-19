package main

// IP bans decided by the panel (repeated failed sign-ins): the server drops new connections from those addresses in
// its own nftables table (inet navirack_bans), apart from the host firewall's table (inet navirack) and CrowdSec's.
// The whole table is replaced in one transaction each time the panel sends the list, so a lifted ban disappears at
// once and a ban that ran out is removed by the kernel (set timeouts). Established connections (the panel's own,
// an SSH session already open) are kept: only new ones are dropped.
//
// Failed WordPress logins are read from the proxy's access log (Traefik, common log format): POST /wp-login.php
// answered 200 (a success redirects), and POST /xmlrpc.php, the usual brute-force target.

import (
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
	script, n := banScript(bans)
	if err := a.nftApply(script, false); err != nil {
		return banResult{}, fmt.Errorf("applying the bans failed: %v", err)
	}
	return banResult{Applied: true, Count: n}, nil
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

// webAuthFailuresFrom counts failed WordPress logins per address in access log lines.
func webAuthFailuresFrom(lines []string) []webAuthFailure {
	agg := map[string]*webAuthFailure{}
	for _, l := range lines {
		m := clfRe.FindStringSubmatch(l)
		if m == nil || m[3] != "POST" {
			continue
		}
		path := m[4]
		if i := strings.IndexAny(path, "?#"); i >= 0 {
			path = path[:i]
		}
		failed := (strings.HasSuffix(path, "/wp-login.php") && m[5] == "200") || strings.HasSuffix(path, "/xmlrpc.php")
		if !failed {
			continue
		}
		ip := net.ParseIP(m[1])
		if ip == nil {
			continue
		}
		at, err := time.Parse("02/Jan/2006:15:04:05 -0700", m[2])
		last := ""
		if err == nil {
			last = at.UTC().Format(time.RFC3339)
		}
		k := ip.String()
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
			f.Host = strings.TrimSuffix(strings.TrimSuffix(m[6], "@docker"), "@file")
		}
	}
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
	r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"logs", "--since", since.UTC().Format(time.RFC3339), a.ecfg().proxyContainer()}, Timeout: 60 * time.Second})
	if err != nil {
		return nil, err
	}
	if r.ExitCode != 0 {
		return []webAuthFailure{}, nil // no proxy on this server (Coolify or Kubernetes mode)
	}
	return webAuthFailuresFrom(splitLines(string(r.Stdout))), nil
}
