// Host firewall managed from the panel (or Navirack Cloud): open or close ports, reachable by anyone, by the
// internal networks only or by chosen addresses, blocked and trusted addresses, IPv4 and IPv6 alike.
//
// Design:
//   - One nftables table of our own, "inet navirack". We never flush the ruleset and never touch the other
//     tables: Docker's, CrowdSec's bouncer (crowdsec, crowdsec6), fail2ban (f2b-*), ufw or firewalld. A drop is
//     final across tables, an accept is not: our table can only add restrictions, never open what another closes.
//   - Docker publishes ports with DNAT: that traffic goes through FORWARD, not INPUT, so ufw and an INPUT-only
//     firewall do not see it. Our forward chain (priority filter - 1, before Docker's) filters new DNAT'ed
//     connections from outside by their original destination port (ct original proto-dst).
//   - Never cut the access by mistake: SSH and the panel's ports are protected (an unmentioned protected port is
//     open to anyone, closing one to anyone is refused); the open SSH sessions and the caller's address always
//     stay allowed on them; a change is applied for a limited time and rolled back unless confirmed, by the agent
//     and, should the agent die, by a systemd timer that runs the rollback script on its own.
//   - The confirmed rules live in $NAVIRACK_DATA/firewall and come back at boot (navirack-firewall.service).
package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	fwTable       = "navirack"
	fwRollbackRun = "navirack-firewall-rollback"
	fwBootUnit    = "navirack-firewall.service"
	fwMaxRules    = 200
	fwMaxList     = 2000
)

// fwRule is one port rule. Rules are evaluated in order; the first that matches decides.
type fwRule struct {
	ID      string   `json:"id"`
	Ports   string   `json:"ports"`   // "22", "80,443", "8000-8100"
	Proto   string   `json:"proto"`   // tcp | udp | both
	Action  string   `json:"action"`  // allow | deny
	From    string   `json:"from"`    // anyone | internal | list
	Sources []string `json:"sources"` // from=list: IPv4/IPv6 addresses or networks
	Comment string   `json:"comment"`
}

type fwConfig struct {
	Version  int      `json:"version"`
	Enabled  bool     `json:"enabled"`
	Ping     bool     `json:"ping"`     // answer ICMP/ICMPv6 echo (rate limited); the ICMP that IPv6 and path MTU need is always accepted
	Rules    []fwRule `json:"rules"`    //
	Blocked  []string `json:"blocked"`  // dropped on every port, even the protected ones
	Trusted  []string `json:"trusted"`  // accepted on every port
	Internal []string `json:"internal"` // networks counted as internal, besides the private ranges and WireGuard
}

// fwEnv is what the host contributes to the rules: protected ports and the addresses that must keep access.
type fwEnv struct {
	SSHPorts   []int    `json:"sshPorts"`
	PanelPorts []int    `json:"panelPorts"`
	Keep       []string `json:"keep"` // open SSH sessions and the caller: always allowed on the protected ports
}

var defaultInternal = []string{"10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7", "fe80::/10"}

var (
	fwIDRe      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,40}$`)
	fwCommentRe = regexp.MustCompile(`^[^"\\\x00-\x1f]{0,80}$`)
)

// fwPort is one port or range.
type fwPort struct{ lo, hi int }

func parsePorts(s string) ([]fwPort, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, errors.New("port missing")
	}
	var out []fwPort
	for _, part := range strings.Split(s, ",") {
		part = strings.TrimSpace(part)
		lo, hi, isRange := strings.Cut(part, "-")
		a, err := strconv.Atoi(strings.TrimSpace(lo))
		if err != nil || a < 1 || a > 65535 {
			return nil, fmt.Errorf("invalid port %q", part)
		}
		b := a
		if isRange {
			if b, err = strconv.Atoi(strings.TrimSpace(hi)); err != nil || b < a || b > 65535 {
				return nil, fmt.Errorf("invalid port range %q", part)
			}
		}
		out = append(out, fwPort{a, b})
	}
	if len(out) > 50 {
		return nil, errors.New("too many ports in one rule (50 at most)")
	}
	return out, nil
}

func (p fwPort) String() string {
	if p.lo == p.hi {
		return strconv.Itoa(p.lo)
	}
	return fmt.Sprintf("%d-%d", p.lo, p.hi)
}

func portsCover(ps []fwPort, port int) bool {
	for _, p := range ps {
		if port >= p.lo && port <= p.hi {
			return true
		}
	}
	return false
}

// parseNets normalizes addresses and networks (v4 and v6), split by family.
func parseNets(list []string) (v4, v6 []netip.Prefix, err error) {
	if len(list) > fwMaxList {
		return nil, nil, fmt.Errorf("too many addresses (%d at most)", fwMaxList)
	}
	for _, s := range list {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		var p netip.Prefix
		if strings.Contains(s, "/") {
			if p, err = netip.ParsePrefix(s); err != nil {
				return nil, nil, fmt.Errorf("invalid address or network %q", s)
			}
			p = p.Masked()
		} else {
			a, e := netip.ParseAddr(s)
			if e != nil || a.Zone() != "" {
				return nil, nil, fmt.Errorf("invalid address %q", s)
			}
			p = netip.PrefixFrom(a, a.BitLen())
		}
		if p.Addr().Is4In6() {
			p = netip.PrefixFrom(p.Addr().Unmap(), p.Bits()-96)
		}
		if p.Addr().Is4() {
			v4 = append(v4, p)
		} else {
			v6 = append(v6, p)
		}
	}
	return v4, v6, nil
}

func netsContain(nets []netip.Prefix, a netip.Addr) bool {
	for _, n := range nets {
		if n.Contains(a) {
			return true
		}
	}
	return false
}

// normalize turns missing lists into empty ones: the panel reads [] rather than null.
func (c *fwConfig) normalize() {
	for _, l := range []*[]string{&c.Blocked, &c.Trusted, &c.Internal} {
		if *l == nil {
			*l = []string{}
		}
	}
	if c.Rules == nil {
		c.Rules = []fwRule{}
	}
	for i := range c.Rules {
		if c.Rules[i].Sources == nil {
			c.Rules[i].Sources = []string{}
		}
	}
}

// validateFirewall checks a configuration against the host's protected ports and the addresses to keep.
func validateFirewall(c *fwConfig, env fwEnv) error {
	if c.Version == 0 {
		c.Version = 1
	}
	if c.Version != 1 {
		return fmt.Errorf("unknown firewall format version %d", c.Version)
	}
	defer c.normalize()
	if len(c.Rules) > fwMaxRules {
		return fmt.Errorf("too many rules (%d at most)", fwMaxRules)
	}
	keep := keepAddrs(env)
	bv4, bv6, err := parseNets(c.Blocked)
	if err != nil {
		return err
	}
	for _, n := range append(bv4, bv6...) {
		if n.Bits() == 0 {
			return errors.New("blocking every address is refused: close the ports instead")
		}
	}
	for _, a := range keep {
		if netsContain(bv4, a) || netsContain(bv6, a) {
			return fmt.Errorf("blocked addresses include %s, which is connected (SSH or panel): refused, it would cut your own access", a)
		}
	}
	if _, _, err := parseNets(c.Trusted); err != nil {
		return err
	}
	if _, _, err := parseNets(c.Internal); err != nil {
		return err
	}
	seen := map[string]bool{}
	for i := range c.Rules {
		r := &c.Rules[i]
		n := i + 1 // rules are named by their position for the user
		if r.ID == "" {
			r.ID = "r" + strconv.Itoa(i+1)
		}
		if !fwIDRe.MatchString(r.ID) || seen[r.ID] {
			return fmt.Errorf("rule %d: invalid or duplicate id", n)
		}
		seen[r.ID] = true
		if !fwCommentRe.MatchString(r.Comment) {
			return fmt.Errorf("rule %d: invalid comment", n)
		}
		ps, err := parsePorts(r.Ports)
		if err != nil {
			return fmt.Errorf("rule %d: %v", n, err)
		}
		if r.Proto == "" {
			r.Proto = "tcp"
		}
		if r.Proto != "tcp" && r.Proto != "udp" && r.Proto != "both" {
			return fmt.Errorf("rule %d: protocol must be tcp, udp or both", n)
		}
		if r.Action != "allow" && r.Action != "deny" {
			return fmt.Errorf("rule %d: action must be allow or deny", n)
		}
		switch r.From {
		case "anyone", "internal":
			r.Sources = []string{}
		case "list":
			v4, v6, err := parseNets(r.Sources)
			if err != nil {
				return fmt.Errorf("rule %d: %v", n, err)
			}
			if len(v4)+len(v6) == 0 {
				return fmt.Errorf("rule %d: list the allowed or refused addresses", n)
			}
		default:
			return fmt.Errorf("rule %d: from must be anyone, internal or list", n)
		}
		if r.Action == "deny" && r.Proto != "udp" {
			for _, p := range protectedPorts(env) {
				if !portsCover(ps, p) {
					continue
				}
				if r.From == "anyone" {
					return fmt.Errorf("rule %d closes port %d to everyone: refused, it carries SSH or the panel", n, p)
				}
				if r.From == "list" {
					v4, v6, _ := parseNets(r.Sources)
					for _, a := range keep {
						if netsContain(v4, a) || netsContain(v6, a) {
							return fmt.Errorf("rule %d refuses %s on port %d, which is connected (SSH or panel): refused", n, a, p)
						}
					}
				}
			}
		}
	}
	return nil
}

func protectedPorts(env fwEnv) []int {
	seen := map[int]bool{}
	var out []int
	for _, p := range append(append([]int{}, env.SSHPorts...), env.PanelPorts...) {
		if p > 0 && !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	sort.Ints(out)
	return out
}

func keepAddrs(env fwEnv) []netip.Addr {
	var out []netip.Addr
	for _, s := range env.Keep {
		if a, err := netip.ParseAddr(strings.TrimSpace(s)); err == nil {
			out = append(out, a.Unmap().WithZone(""))
		}
	}
	return out
}

// ---------------------------------------------------------------- rendering

func nftSet(name, typ string, nets []netip.Prefix) string {
	var b strings.Builder
	fmt.Fprintf(&b, "\tset %s {\n\t\ttype %s\n\t\tflags interval\n\t\tauto-merge\n", name, typ)
	if len(nets) > 0 {
		el := make([]string, len(nets))
		for i, n := range nets {
			if n.IsSingleIP() {
				el[i] = n.Addr().String()
			} else {
				el[i] = n.String()
			}
		}
		fmt.Fprintf(&b, "\t\telements = { %s }\n", strings.Join(el, ", "))
	}
	b.WriteString("\t}\n")
	return b.String()
}

func anonSet(nets []netip.Prefix) string {
	el := make([]string, len(nets))
	for i, n := range nets {
		if n.IsSingleIP() {
			el[i] = n.Addr().String()
		} else {
			el[i] = n.String()
		}
	}
	return "{ " + strings.Join(el, ", ") + " }"
}

func portSet(ps []fwPort) string {
	el := make([]string, len(ps))
	for i, p := range ps {
		el[i] = p.String()
	}
	if len(el) == 1 {
		return el[0]
	}
	return "{ " + strings.Join(el, ", ") + " }"
}

func intPorts(ps []int) []fwPort {
	out := make([]fwPort, len(ps))
	for i, p := range ps {
		out[i] = fwPort{p, p}
	}
	return out
}

// ruleLines renders one port rule for a chain. forward=true matches the original destination of DNAT'ed traffic
// (ports published by Docker), else the destination port of traffic to the host itself.
func ruleLines(r fwRule, forward bool) []string {
	ps, _ := parsePorts(r.Ports)
	proto := "meta l4proto " + r.Proto
	if r.Proto == "both" {
		proto = "meta l4proto { tcp, udp }"
	}
	dport := "th dport " + portSet(ps)
	if forward {
		dport = "ct original proto-dst " + portSet(ps)
	}
	verdict := "accept"
	if r.Action == "deny" {
		verdict = "drop"
	}
	comment := fmt.Sprintf(` comment "%s"`, r.ID)
	match := proto + " " + dport
	switch r.From {
	case "internal":
		return []string{
			"ip saddr @internal4 " + match + " " + verdict + comment,
			"ip6 saddr @internal6 " + match + " " + verdict + comment,
			`iifname "wg*" ` + match + " " + verdict + comment,
		}
	case "list":
		v4, v6, _ := parseNets(r.Sources)
		var out []string
		if len(v4) > 0 {
			out = append(out, "ip saddr "+anonSet(v4)+" "+match+" "+verdict+comment)
		}
		if len(v6) > 0 {
			out = append(out, "ip6 saddr "+anonSet(v6)+" "+match+" "+verdict+comment)
		}
		return out
	}
	return []string{match + " " + verdict + comment}
}

// renderFirewall builds the nftables script that replaces our table in one transaction. A disabled firewall
// removes the table.
func renderFirewall(c fwConfig, env fwEnv) string {
	var b strings.Builder
	// Creating then deleting makes the delete safe when the table does not exist yet; nft -f applies it all or nothing.
	fmt.Fprintf(&b, "table inet %s\ndelete table inet %s\n", fwTable, fwTable)
	if !c.Enabled {
		return b.String()
	}
	i4, i6, _ := parseNets(append(append([]string{}, defaultInternal...), c.Internal...))
	b4, b6, _ := parseNets(c.Blocked)
	t4, t6, _ := parseNets(c.Trusted)
	var k4, k6 []netip.Prefix
	for _, a := range keepAddrs(env) {
		if a.Is4() {
			k4 = append(k4, netip.PrefixFrom(a, 32))
		} else {
			k6 = append(k6, netip.PrefixFrom(a, 128))
		}
	}
	prot := protectedPorts(env)

	fmt.Fprintf(&b, "table inet %s {\n", fwTable)
	b.WriteString(nftSet("internal4", "ipv4_addr", i4) + nftSet("internal6", "ipv6_addr", i6))
	b.WriteString(nftSet("blocked4", "ipv4_addr", b4) + nftSet("blocked6", "ipv6_addr", b6))
	b.WriteString(nftSet("trusted4", "ipv4_addr", t4) + nftSet("trusted6", "ipv6_addr", t6))
	b.WriteString(nftSet("keep4", "ipv4_addr", k4) + nftSet("keep6", "ipv6_addr", k6))

	// Port rules shared by both chains: protected ports kept for the connected addresses, the user's rules in
	// order, then the protected ports nobody mentioned, open to anyone.
	common := func(forward bool) []string {
		var out []string
		if len(prot) > 0 {
			p := portSet(intPorts(prot))
			d := "th dport " + p
			if forward {
				d = "ct original proto-dst " + p
			}
			out = append(out, "ip saddr @keep4 meta l4proto tcp "+d+` accept comment "keep"`, "ip6 saddr @keep6 meta l4proto tcp "+d+` accept comment "keep"`)
		}
		for _, r := range c.Rules {
			out = append(out, ruleLines(r, forward)...)
		}
		var open []int
		for _, p := range prot {
			mentioned := false
			for _, r := range c.Rules {
				ps, _ := parsePorts(r.Ports)
				if r.Proto != "udp" && portsCover(ps, p) {
					mentioned = true
					break
				}
			}
			if !mentioned {
				open = append(open, p)
			}
		}
		if len(open) > 0 {
			p := portSet(intPorts(open))
			d := "th dport " + p
			if forward {
				d = "ct original proto-dst " + p
			}
			out = append(out, "meta l4proto tcp "+d+` accept comment "protected"`)
		}
		return out
	}

	b.WriteString("\tchain input {\n\t\ttype filter hook input priority filter; policy drop;\n")
	in := []string{
		`iif "lo" accept`,
		"ip saddr @blocked4 drop",
		"ip6 saddr @blocked6 drop",
		"ct state established,related accept",
		"ct state invalid drop",
		// Containers reach services of the host (CrowdSec LAPI, the agent's gateways…) over Docker's bridges.
		`iifname "docker0" accept`,
		`iifname "br-*" accept`,
		"ip saddr @trusted4 accept",
		"ip6 saddr @trusted6 accept",
		// ICMP that the network needs: errors, path MTU; for IPv6 neighbor and router discovery too.
		"icmp type { destination-unreachable, time-exceeded, parameter-problem } accept",
		"icmpv6 type { destination-unreachable, packet-too-big, time-exceeded, parameter-problem, nd-router-advert, nd-neighbor-solicit, nd-neighbor-advert, mld-listener-query } accept",
		// DHCPv6 answers from the local router.
		"ip6 saddr fe80::/10 udp sport 547 udp dport 546 accept",
	}
	if c.Ping {
		in = append(in, "icmp type echo-request limit rate 20/second accept", "icmpv6 type echo-request limit rate 20/second accept")
	}
	in = append(in, common(false)...)
	in = append(in, `counter comment "dropped"`)
	for _, l := range in {
		b.WriteString("\t\t" + l + "\n")
	}
	b.WriteString("\t}\n")

	// Docker publishes ports with DNAT: their traffic is forwarded, INPUT never sees it. Only new connections from
	// outside are judged; containers' own traffic and replies pass.
	b.WriteString("\tchain forward {\n\t\ttype filter hook forward priority filter - 1; policy accept;\n")
	for _, l := range []string{`iifname "docker0" accept`, `iifname "br-*" accept`, `iif "lo" accept`, "ct state new ct status dnat jump published"} {
		b.WriteString("\t\t" + l + "\n")
	}
	b.WriteString("\t}\n")
	b.WriteString("\tchain published {\n")
	pub := []string{"ip saddr @blocked4 drop", "ip6 saddr @blocked6 drop", "ip saddr @trusted4 accept", "ip6 saddr @trusted6 accept"}
	pub = append(pub, common(true)...)
	pub = append(pub, `counter drop comment "dropped"`)
	for _, l := range pub {
		b.WriteString("\t\t" + l + "\n")
	}
	b.WriteString("\t}\n}\n")
	return b.String()
}

// ---------------------------------------------------------------- host state

type fwListen struct {
	Proto   string `json:"proto"`
	Address string `json:"address"`
	Port    int    `json:"port"`
	Process string `json:"process"`
	Public  bool   `json:"public"` // listens on every address or a non-loopback one
}

type fwPublished struct {
	Container string `json:"container"`
	Proto     string `json:"proto"`
	Port      int    `json:"port"`
	Address   string `json:"address"`
}

type fwPending struct {
	Token     string   `json:"token"`
	Deadline  string   `json:"deadline"`
	Config    fwConfig `json:"config"`
	TookOver  []string `json:"tookOver,omitempty"`
	CallerIP  string   `json:"callerIp,omitempty"`
	StartedAt string   `json:"startedAt"`
}

type fwStatus struct {
	Available bool          `json:"available"` // nft present
	Active    bool          `json:"active"`    // our table is loaded
	Config    fwConfig      `json:"config"`    // confirmed configuration
	Pending   *fwPending    `json:"pending"`   // a change waiting for confirmation
	Env       fwEnv         `json:"env"`
	Protected []int         `json:"protected"`
	Listening []fwListen    `json:"listening"`
	Published []fwPublished `json:"published"`
	Others    []string      `json:"others"`    // other firewalls seen: ufw, firewalld, crowdsec, fail2ban
	Conflicts []string      `json:"conflicts"` // those that can block what we open: ufw, firewalld
	Dropped   int64         `json:"dropped"`   // packets dropped by our input and published chains
	Defaults  []string      `json:"defaultInternal"`
}

type fwApplyResult struct {
	Token    string   `json:"token"`
	Deadline string   `json:"deadline"`
	Applied  bool     `json:"applied"`
	Pending  bool     `json:"pending"`
	Warnings []string `json:"warnings"`
}

var fwMu sync.Mutex
var fwTimer *time.Timer

func (a *Agent) fwDir() string { return filepath.Join(a.cfg.DataDir, "firewall") }

func readJSONFile(path string, v interface{}) bool {
	b, err := os.ReadFile(path)
	return err == nil && json.Unmarshal(b, v) == nil
}

func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// sshPorts reads the ports sshd listens on (sshd -T, else its configuration files); 22 when unknown.
func (a *Agent) sshPorts() []int {
	var ports []int
	add := func(s string) {
		if p, err := strconv.Atoi(strings.TrimSpace(s)); err == nil && p > 0 && p < 65536 {
			for _, q := range ports {
				if q == p {
					return
				}
			}
			ports = append(ports, p)
		}
	}
	if out, err := a.must(Cmd{Name: "sshd", Args: []string{"-T"}, Timeout: 10 * time.Second}); err == nil {
		for _, l := range strings.Split(string(out), "\n") {
			if f := strings.Fields(l); len(f) == 2 && f[0] == "port" {
				add(f[1])
			}
		}
	}
	if len(ports) == 0 {
		files, _ := filepath.Glob("/etc/ssh/sshd_config.d/*.conf")
		for _, f := range append([]string{"/etc/ssh/sshd_config"}, files...) {
			b, _ := os.ReadFile(f)
			for _, l := range strings.Split(string(b), "\n") {
				if f := strings.Fields(l); len(f) == 2 && strings.EqualFold(f[0], "port") {
					add(f[1])
				}
			}
		}
	}
	if len(ports) == 0 {
		ports = []int{22}
	}
	sort.Ints(ports)
	return ports
}

func (a *Agent) panelPorts() []int {
	var out []int
	for _, s := range strings.Split(env("AGENT_FIREWALL_PROTECTED", "80,443"), ",") {
		if p, err := strconv.Atoi(strings.TrimSpace(s)); err == nil && p > 0 && p < 65536 {
			out = append(out, p)
		}
	}
	return out
}

// splitHostPort splits "1.2.3.4:22", "[2001:db8::1]:22", "*:22" or "[::ffff:1.2.3.4]:22" as ss prints them.
func splitHostPort(s string) (string, int, bool) {
	i := strings.LastIndex(s, ":")
	if i < 0 {
		return "", 0, false
	}
	p, err := strconv.Atoi(s[i+1:])
	if err != nil {
		return "", 0, false
	}
	h := strings.TrimSuffix(strings.TrimPrefix(s[:i], "["), "]")
	if j := strings.Index(h, "%"); j >= 0 {
		h = h[:j]
	}
	return h, p, true
}

// sshPeers lists the addresses of the open SSH sessions (ss -Htn state established).
func parseSSPeers(out []byte, ports []int) []string {
	seen := map[string]bool{}
	var res []string
	for _, l := range strings.Split(string(out), "\n") {
		f := strings.Fields(l)
		if len(f) < 4 {
			continue
		}
		// Recv-Q Send-Q Local Peer
		_, lp, ok := splitHostPort(f[len(f)-2])
		ph, _, ok2 := splitHostPort(f[len(f)-1])
		if !ok || !ok2 {
			continue
		}
		isSSH := false
		for _, p := range ports {
			isSSH = isSSH || p == lp
		}
		a, err := netip.ParseAddr(ph)
		if !isSSH || err != nil || a.Unmap().IsLoopback() {
			continue
		}
		s := a.Unmap().String()
		if !seen[s] {
			seen[s] = true
			res = append(res, s)
		}
	}
	return res
}

var ssUsersRe = regexp.MustCompile(`users:\(\("([^"]+)"`)

// parseSSListen reads `ss -Hltun` (with -p when available) lines.
func parseSSListen(out []byte) []fwListen {
	seen := map[string]bool{}
	res := []fwListen{}
	for _, l := range strings.Split(string(out), "\n") {
		f := strings.Fields(l)
		if len(f) < 5 {
			continue
		}
		proto := f[0]
		if proto != "tcp" && proto != "udp" {
			continue
		}
		h, p, ok := splitHostPort(f[4])
		if !ok {
			continue
		}
		public := true
		if a, err := netip.ParseAddr(h); err == nil {
			public = !a.Unmap().IsLoopback()
		}
		proc := ""
		if m := ssUsersRe.FindStringSubmatch(l); m != nil {
			proc = m[1]
		}
		key := fmt.Sprintf("%s/%d/%s/%s", proto, p, h, proc)
		if seen[key] {
			continue
		}
		seen[key] = true
		res = append(res, fwListen{Proto: proto, Address: h, Port: p, Process: proc, Public: public})
	}
	sort.Slice(res, func(i, j int) bool {
		if res[i].Port != res[j].Port {
			return res[i].Port < res[j].Port
		}
		return res[i].Proto < res[j].Proto
	})
	return res
}

var dockerPortRe = regexp.MustCompile(`^(.*):(\d+)(?:-(\d+))?->\d+(?:-\d+)?/(tcp|udp|sctp)$`)

// parseDockerPorts reads `docker ps --format '{{.Names}}\t{{.Ports}}'`.
func parseDockerPorts(out []byte) []fwPublished {
	res := []fwPublished{}
	seen := map[string]bool{}
	for _, l := range strings.Split(string(out), "\n") {
		name, ports, ok := strings.Cut(strings.TrimSpace(l), "\t")
		if !ok {
			continue
		}
		for _, p := range strings.Split(ports, ",") {
			m := dockerPortRe.FindStringSubmatch(strings.TrimSpace(p))
			if m == nil {
				continue
			}
			lo, _ := strconv.Atoi(m[2])
			hi := lo
			if m[3] != "" {
				hi, _ = strconv.Atoi(m[3])
			}
			addr := strings.TrimSuffix(strings.TrimPrefix(m[1], "["), "]")
			for port := lo; port <= hi && port-lo < 100; port++ {
				key := fmt.Sprintf("%s/%s/%d", name, m[4], port)
				if seen[key] {
					continue
				}
				seen[key] = true
				res = append(res, fwPublished{Container: name, Proto: m[4], Port: port, Address: addr})
			}
		}
	}
	return res
}

func (a *Agent) hostEnv(callerIP string) fwEnv {
	e := fwEnv{SSHPorts: a.sshPorts(), PanelPorts: a.panelPorts()}
	if out, err := a.must(Cmd{Name: "ss", Args: []string{"-Htn", "state", "established"}, Timeout: 10 * time.Second}); err == nil {
		e.Keep = parseSSPeers(out, e.SSHPorts)
	}
	if ip, err := netip.ParseAddr(strings.TrimSpace(callerIP)); err == nil && !ip.Unmap().IsLoopback() {
		s := ip.Unmap().String()
		found := false
		for _, k := range e.Keep {
			found = found || k == s
		}
		if !found {
			e.Keep = append(e.Keep, s)
		}
	}
	return e
}

func (a *Agent) otherFirewalls() (others, conflicts []string) {
	if _, err := lookPath("ufw"); err == nil {
		if out, err := a.must(Cmd{Name: "ufw", Args: []string{"status"}, Timeout: 15 * time.Second}); err == nil && strings.Contains(string(out), "Status: active") {
			others, conflicts = append(others, "ufw"), append(conflicts, "ufw")
		}
	}
	if r, err := a.run.Run(Cmd{Name: "systemctl", Args: []string{"is-active", "--quiet", "firewalld"}, Timeout: 10 * time.Second}); err == nil && r.ExitCode == 0 {
		others, conflicts = append(others, "firewalld"), append(conflicts, "firewalld")
	}
	if out, err := a.must(Cmd{Name: "nft", Args: []string{"list", "tables"}, Timeout: 10 * time.Second}); err == nil {
		s := string(out)
		if strings.Contains(s, " crowdsec") {
			others = append(others, "crowdsec")
		}
		if strings.Contains(s, "f2b-") {
			others = append(others, "fail2ban")
		}
	}
	if !hasString(others, "fail2ban") {
		if r, err := a.run.Run(Cmd{Name: "systemctl", Args: []string{"is-active", "--quiet", "fail2ban"}, Timeout: 10 * time.Second}); err == nil && r.ExitCode == 0 {
			others = append(others, "fail2ban")
		}
	}
	return others, conflicts
}

func (a *Agent) fwConfirmed() fwConfig {
	var c fwConfig
	if !readJSONFile(filepath.Join(a.fwDir(), "config.json"), &c) {
		c = fwConfig{Version: 1, Ping: true}
	}
	c.normalize()
	return c
}

var droppedRe = regexp.MustCompile(`counter packets (\d+) bytes \d+ (?:drop )?comment "dropped"`)

func (a *Agent) firewallStatus() (fwStatus, error) {
	s := fwStatus{Config: a.fwConfirmed(), Listening: []fwListen{}, Published: []fwPublished{}, Defaults: defaultInternal}
	_, err := lookPath("nft")
	s.Available = err == nil
	s.Env = a.hostEnv("")
	s.Protected = protectedPorts(s.Env)
	if s.Available {
		if out, err := a.must(Cmd{Name: "nft", Args: []string{"list", "table", "inet", fwTable}, Timeout: 10 * time.Second}); err == nil {
			s.Active = true
			for _, m := range droppedRe.FindAllStringSubmatch(string(out), -1) {
				n, _ := strconv.ParseInt(m[1], 10, 64)
				s.Dropped += n
			}
		}
	}
	var p fwPending
	if readJSONFile(filepath.Join(a.fwDir(), "pending.json"), &p) {
		s.Pending = &p
	}
	if out, err := a.must(Cmd{Name: "ss", Args: []string{"-Hltunp"}, Timeout: 10 * time.Second}); err == nil {
		s.Listening = parseSSListen(out)
	}
	if out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "--format", "{{.Names}}\t{{.Ports}}"}, Timeout: 20 * time.Second}); err == nil {
		s.Published = parseDockerPorts(out)
	}
	s.Others, s.Conflicts = a.otherFirewalls()
	if s.Others == nil {
		s.Others = []string{}
	}
	if s.Conflicts == nil {
		s.Conflicts = []string{}
	}
	return s, nil
}

// ensureNft installs nftables when missing (Debian/Ubuntu, Red Hat family).
func (a *Agent) ensureNft() error {
	if _, err := lookPath("nft"); err == nil {
		return nil
	}
	var c Cmd
	if _, err := lookPath("apt-get"); err == nil {
		c = Cmd{Name: "apt-get", Args: []string{"install", "-y", "-q", "nftables"}, Env: []string{"DEBIAN_FRONTEND=noninteractive"}, Timeout: 10 * time.Minute}
	} else if _, err := lookPath("dnf"); err == nil {
		c = Cmd{Name: "dnf", Args: []string{"install", "-y", "-q", "nftables"}, Timeout: 10 * time.Minute}
	} else {
		return errors.New("nftables (nft) is not installed and no package manager was found")
	}
	if _, err := a.must(c); err != nil {
		return fmt.Errorf("installing nftables failed: %v", err)
	}
	return nil
}

func (a *Agent) nftApply(script string, check bool) error {
	args := []string{"-f", "-"}
	if check {
		args = []string{"-c", "-f", "-"}
	}
	_, err := a.must(Cmd{Name: "nft", Args: args, Stdin: strings.NewReader(script), Timeout: 30 * time.Second})
	return err
}

func newToken() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// firewallApply applies a configuration for timeoutS seconds; firewallConfirm makes it permanent, otherwise the
// previous rules come back. Turning the firewall off is applied at once: it cannot cut any access.
func (a *Agent) firewallApply(c fwConfig, callerIP string, timeoutS int, takeOver bool) (fwApplyResult, error) {
	fwMu.Lock()
	defer fwMu.Unlock()
	res := fwApplyResult{Warnings: []string{}}
	dir := a.fwDir()
	if readJSONFile(filepath.Join(dir, "pending.json"), &fwPending{}) {
		return res, errors.New("a firewall change is waiting for confirmation: confirm it or roll it back first")
	}
	if timeoutS == 0 {
		timeoutS = 120
	}
	if timeoutS < 30 || timeoutS > 900 {
		return res, errors.New("confirmation delay must be between 30 and 900 seconds")
	}
	env := a.hostEnv(callerIP)
	if err := validateFirewall(&c, env); err != nil {
		return res, err
	}
	if err := a.ensureNft(); err != nil {
		return res, err
	}
	script := renderFirewall(c, env)
	if err := a.nftApply(script, true); err != nil {
		return res, fmt.Errorf("rules refused by nftables: %v", err)
	}
	_, conflicts := a.otherFirewalls()
	if !c.Enabled {
		if err := a.nftApply(script, false); err != nil {
			return res, err
		}
		if err := a.fwCommit(c, script); err != nil {
			return res, err
		}
		res.Applied = true
		return res, nil
	}
	var tookOver []string
	if len(conflicts) > 0 {
		if !takeOver {
			res.Warnings = append(res.Warnings, fmt.Sprintf("%s is active and can still block the ports opened here", strings.Join(conflicts, ", ")))
		} else {
			tookOver = conflicts
		}
	}

	// Rollback script, run by the agent or by the systemd timer if the agent is gone.
	prev := fmt.Sprintf("table inet %s\ndelete table inet %s\n", fwTable, fwTable)
	if b, err := os.ReadFile(filepath.Join(dir, "active.nft")); err == nil {
		prev = string(b)
	}
	if err := writeFileAtomic(filepath.Join(dir, "rollback.nft"), []byte(prev), 0o600); err != nil {
		return res, err
	}
	sh := "#!/bin/sh\n# Written by navirack-agent: puts back the firewall rules in place before an unconfirmed change.\n"
	sh += fmt.Sprintf("nft -f '%s'\n", filepath.Join(dir, "rollback.nft"))
	for _, t := range tookOver {
		switch t {
		case "ufw":
			sh += "ufw --force enable >/dev/null 2>&1\n"
		case "firewalld":
			sh += "systemctl enable --now firewalld >/dev/null 2>&1\n"
		}
	}
	sh += fmt.Sprintf("rm -f '%s'\n", filepath.Join(dir, "pending.json"))
	if err := writeFileAtomic(filepath.Join(dir, "rollback.sh"), []byte(sh), 0o700); err != nil {
		return res, err
	}

	deadline := time.Now().Add(time.Duration(timeoutS) * time.Second)
	p := fwPending{Token: newToken(), Deadline: deadline.UTC().Format(time.RFC3339), Config: c, TookOver: tookOver, CallerIP: callerIP, StartedAt: time.Now().UTC().Format(time.RFC3339)}
	pb, _ := json.MarshalIndent(p, "", "  ")
	if err := writeFileAtomic(filepath.Join(dir, "pending.json"), pb, 0o600); err != nil {
		return res, err
	}
	if err := writeFileAtomic(filepath.Join(dir, "pending.nft"), []byte(script), 0o600); err != nil {
		return res, err
	}
	// Safety net independent of this process: a transient timer that runs the rollback script.
	if sr := scopeBin(); sr != "" {
		_, _ = a.run.Run(Cmd{Name: "systemctl", Args: []string{"stop", fwRollbackRun + ".timer", fwRollbackRun + ".service"}, Timeout: 10 * time.Second})
		_, _ = a.run.Run(Cmd{Name: "systemctl", Args: []string{"reset-failed", fwRollbackRun + ".timer", fwRollbackRun + ".service"}, Timeout: 10 * time.Second})
		if _, err := a.must(Cmd{Name: sr, Args: []string{"--quiet", "--collect", "--unit", fwRollbackRun, "--on-active", strconv.Itoa(timeoutS+15) + "s",
			"--timer-property=AccuracySec=1s", "--description", "Navirack firewall: roll back an unconfirmed change", "/bin/sh", filepath.Join(dir, "rollback.sh")}, Timeout: 15 * time.Second}); err != nil {
			res.Warnings = append(res.Warnings, "no systemd safety timer: the rollback relies on the agent alone")
		}
	} else {
		res.Warnings = append(res.Warnings, "no systemd safety timer: the rollback relies on the agent alone")
	}
	for _, t := range tookOver {
		switch t {
		case "ufw":
			_, _ = a.must(Cmd{Name: "ufw", Args: []string{"--force", "disable"}, Timeout: time.Minute})
		case "firewalld":
			_, _ = a.must(Cmd{Name: "systemctl", Args: []string{"disable", "--now", "firewalld"}, Timeout: time.Minute})
		}
	}
	if err := a.nftApply(script, false); err != nil {
		a.fwRollbackLocked()
		return res, fmt.Errorf("rules not applied: %v", err)
	}
	if fwTimer != nil {
		fwTimer.Stop()
	}
	token := p.Token
	fwTimer = time.AfterFunc(time.Until(deadline), func() {
		fwMu.Lock()
		defer fwMu.Unlock()
		var cur fwPending
		if readJSONFile(filepath.Join(dir, "pending.json"), &cur) && cur.Token == token {
			a.fwRollbackLocked()
		}
	})
	res.Token, res.Deadline, res.Pending = p.Token, p.Deadline, true
	return res, nil
}

// fwCommit makes rules permanent: they come back at boot.
func (a *Agent) fwCommit(c fwConfig, script string) error {
	dir := a.fwDir()
	cb, _ := json.MarshalIndent(c, "", "  ")
	if err := writeFileAtomic(filepath.Join(dir, "config.json"), cb, 0o600); err != nil {
		return err
	}
	if err := writeFileAtomic(filepath.Join(dir, "active.nft"), []byte(script), 0o600); err != nil {
		return err
	}
	a.installBootUnit(c.Enabled)
	return nil
}

func (a *Agent) installBootUnit(enabled bool) {
	if _, err := os.Stat("/run/systemd/system"); err != nil || os.Geteuid() != 0 {
		return
	}
	path := filepath.Join("/etc/systemd/system", fwBootUnit)
	if !enabled {
		_, _ = a.run.Run(Cmd{Name: "systemctl", Args: []string{"disable", fwBootUnit}, Timeout: 20 * time.Second})
		return
	}
	nft, err := lookPath("nft")
	if err != nil {
		nft = "/usr/sbin/nft"
	}
	unit := fmt.Sprintf(`[Unit]
Description=Navirack firewall rules (table inet %s)
Wants=network-pre.target
Before=network-pre.target
After=nftables.service firewalld.service ufw.service
PartOf=nftables.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=%s -f %s

[Install]
WantedBy=multi-user.target nftables.service
`, fwTable, nft, filepath.Join(a.fwDir(), "active.nft"))
	if b, _ := os.ReadFile(path); string(b) != unit {
		if os.WriteFile(path, []byte(unit), 0o644) == nil {
			_, _ = a.run.Run(Cmd{Name: "systemctl", Args: []string{"daemon-reload"}, Timeout: 30 * time.Second})
		}
	}
	_, _ = a.run.Run(Cmd{Name: "systemctl", Args: []string{"enable", fwBootUnit}, Timeout: 20 * time.Second})
}

func (a *Agent) stopRollbackTimer() {
	if scopeBin() == "" {
		return
	}
	_, _ = a.run.Run(Cmd{Name: "systemctl", Args: []string{"stop", fwRollbackRun + ".timer"}, Timeout: 10 * time.Second})
}

func (a *Agent) firewallConfirm(token string) error {
	fwMu.Lock()
	defer fwMu.Unlock()
	dir := a.fwDir()
	var p fwPending
	if !readJSONFile(filepath.Join(dir, "pending.json"), &p) {
		return errors.New("no firewall change is waiting for confirmation (it may have been rolled back)")
	}
	if token == "" || token != p.Token {
		return errors.New("this confirmation does not match the pending firewall change")
	}
	if dl, err := time.Parse(time.RFC3339, p.Deadline); err == nil && time.Now().After(dl) {
		a.fwRollbackLocked()
		return errors.New("confirmation came too late: the previous rules are back")
	}
	a.stopRollbackTimer()
	if fwTimer != nil {
		fwTimer.Stop()
	}
	script, err := os.ReadFile(filepath.Join(dir, "pending.nft"))
	if err != nil {
		return err
	}
	if err := a.fwCommit(p.Config, string(script)); err != nil {
		return err
	}
	for _, f := range []string{"pending.json", "pending.nft", "rollback.nft", "rollback.sh"} {
		_ = os.Remove(filepath.Join(dir, f))
	}
	return nil
}

func (a *Agent) firewallRollback() error {
	fwMu.Lock()
	defer fwMu.Unlock()
	if !readJSONFile(filepath.Join(a.fwDir(), "pending.json"), &fwPending{}) {
		return errors.New("no firewall change is waiting for confirmation")
	}
	return a.fwRollbackLocked()
}

func (a *Agent) fwRollbackLocked() error {
	dir := a.fwDir()
	a.stopRollbackTimer()
	if fwTimer != nil {
		fwTimer.Stop()
	}
	_, err := a.must(Cmd{Name: "/bin/sh", Args: []string{filepath.Join(dir, "rollback.sh")}, Timeout: 2 * time.Minute})
	for _, f := range []string{"pending.json", "pending.nft", "rollback.nft", "rollback.sh"} {
		_ = os.Remove(filepath.Join(dir, f))
	}
	return err
}

// startFirewall runs at agent start: a change left unconfirmed by a restart is rolled back; confirmed rules
// missing from the kernel (nftables.service flushed them) are loaded again.
func (a *Agent) startFirewall() {
	dir := a.fwDir()
	fwMu.Lock()
	defer fwMu.Unlock()
	if _, err := os.Stat(filepath.Join(dir, "rollback.sh")); err == nil {
		a.fwRollbackLocked()
		return
	}
	c := a.fwConfirmed()
	if !c.Enabled {
		return
	}
	if _, err := a.must(Cmd{Name: "nft", Args: []string{"list", "table", "inet", fwTable}, Timeout: 10 * time.Second}); err == nil {
		return
	}
	if b, err := os.ReadFile(filepath.Join(dir, "active.nft")); err == nil {
		_ = a.nftApply(string(b), false)
	}
}

func hasString(a []string, s string) bool {
	for _, x := range a {
		if x == s {
			return true
		}
	}
	return false
}
