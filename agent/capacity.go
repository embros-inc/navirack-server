package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Capacity: what the shared parts of the server (reverse proxy, shared MariaDB, backups) may use. Nothing is written
// for one size of server: every value is worked out from its processors and memory, and the owner can set any of them
// from the panel. The ceilings are not reservations: what is not used stays available to the sites.

// capacitySettings are the owner's choices. 0 means automatic; -1 means no limit, where that makes sense.
type capacitySettings struct {
	ProxyMemoryMb    int      `json:"proxyMemoryMb"`
	ProxyCpus        float64  `json:"proxyCpus"`
	UploadMinutes    int      `json:"uploadMinutes"`    // longest time a visitor may take to send a request, file included
	AddressConns     int      `json:"addressConns"`     // connections open at once from one address; -1: no limit
	TrustedAddresses []string `json:"trustedAddresses"` // never limited: load balancer, CDN, office…
	DbMemoryMb       int      `json:"dbMemoryMb"`
	DbConnections    int      `json:"dbConnections"`
	BackupMbps       int      `json:"backupMbps"`   // upload rate of the backups
	TrackedConns     int      `json:"trackedConns"` // the kernel's table of connections (conntrack.go)
	Http3            bool     `json:"http3"`        // HTTP/3 on UDP 443, beside HTTP/2
	BbrOff           bool     `json:"bbrOff"`       // keep the system's own congestion control (congestion.go)
	// Services: memory ceilings (MB) of Navirack's own services, by key (sharedServices).
	Services map[string]int `json:"services"`
}

// capacityValues are the values in force once the automatic ones are worked out. 0 or -1: no limit.
type capacityValues struct {
	ProxyMemoryMb int     `json:"proxyMemoryMb"`
	ProxyCpus     float64 `json:"proxyCpus"`
	UploadMinutes int     `json:"uploadMinutes"`
	AddressConns  int     `json:"addressConns"`
	DbMemoryMb    int     `json:"dbMemoryMb"`
	DbPoolMb      int     `json:"dbPoolMb"`
	DbConnections int     `json:"dbConnections"`
	BackupMbps    int     `json:"backupMbps"`
	TrackedConns  int     `json:"trackedConns"`
	Http3         bool    `json:"http3"`
	BbrOff        bool    `json:"bbrOff"`
}

type capacityHost struct {
	CPUs     int `json:"cpus"`
	MemoryMb int `json:"memoryMb"`
}

type capacityStatus struct {
	Host     capacityHost     `json:"host"`
	Settings capacitySettings `json:"settings"`
	Auto     capacityValues   `json:"auto"`
	Values   capacityValues   `json:"values"`
	Proxy    bool             `json:"proxy"`    // Navirack's own proxy serves this server (not Coolify's)
	Database bool             `json:"database"` // the shared MariaDB runs here
	// Restart: the proxy still runs with other limits, taken at its next restart.
	Restart  bool     `json:"restart"`
	Warnings []string `json:"warnings"`
	// Services: Navirack's own services running here (panel, mail…).
	Services []serviceCapacity `json:"services"`
}

const (
	proxyContainer  = "navirack-proxy"
	capTable        = "navirack_capacity"
	proxyMinMb      = 128
	dbMinMb         = 256
	autoUploadMin   = 30
	autoAddressConn = 1000
)

var capMu sync.Mutex

func (a *Agent) capacityFile() string { return filepath.Join(a.cfg.DataDir, "capacity.json") }

func clampInt(v, lo, hi int) int { return max(lo, min(v, hi)) }

// autoCapacity works the values out from the size of the server.
func autoCapacity(h capacityHost) capacityValues {
	mem := h.MemoryMb
	if mem <= 0 {
		mem = 2048 // unreadable: a small server
	}
	db := max(512, mem/4)
	return capacityValues{
		// A quarter of the memory. No processor limit: held to one core, the proxy made 5000 visitors wait 11 s, against
		// 2 ms without that limit on the same 4 cores, and every site waits with it.
		ProxyMemoryMb: max(256, mem/4),
		UploadMinutes: autoUploadMin,
		AddressConns:  autoAddressConn,
		DbMemoryMb:    db,
		DbPoolMb:      dbPool(db),
		DbConnections: dbConns(db),
		TrackedConns:  max(minTracked, mem*100), // 1/32 of the memory when the table is full
	}
}

// dbPool: half of the database's memory less 128 MB for the server itself; the other half is for the connections.
func dbPool(memMb int) int { return max(64, memMb/2-128) }

// dbConns: about 1.7 MB of the second half per connection; 150 for 512 MB.
func dbConns(memMb int) int { return clampInt(memMb*3/10, 50, 100_000) }

func (s capacitySettings) resolve(h capacityHost) capacityValues {
	v := autoCapacity(h)
	set := func(dst *int, n int) {
		if n != 0 {
			*dst = n
		}
	}
	set(&v.ProxyMemoryMb, s.ProxyMemoryMb)
	set(&v.UploadMinutes, s.UploadMinutes)
	set(&v.AddressConns, s.AddressConns)
	set(&v.BackupMbps, s.BackupMbps)
	set(&v.TrackedConns, s.TrackedConns)
	if s.ProxyCpus > 0 {
		v.ProxyCpus = s.ProxyCpus
		if h.CPUs > 0 { // the machine may have been given fewer since: Docker would refuse to start the proxy
			v.ProxyCpus = min(v.ProxyCpus, float64(h.CPUs))
		}
	}
	if s.DbMemoryMb != 0 {
		v.DbMemoryMb, v.DbPoolMb, v.DbConnections = s.DbMemoryMb, dbPool(s.DbMemoryMb), dbConns(s.DbMemoryMb)
	}
	set(&v.DbConnections, s.DbConnections)
	v.Http3, v.BbrOff = s.Http3, s.BbrOff
	return v
}

// validate only refuses what cannot work on this server; there is no arbitrary upper bound.
func (s capacitySettings) validate(h capacityHost) error {
	mem := h.MemoryMb
	if mem <= 0 {
		mem = math.MaxInt32
	}
	switch {
	case s.ProxyMemoryMb != 0 && (s.ProxyMemoryMb < proxyMinMb || s.ProxyMemoryMb > mem):
		return fmt.Errorf("proxy memory must be between %d MB and the server's memory (%d MB)", proxyMinMb, h.MemoryMb)
	case s.ProxyCpus < 0 || math.IsNaN(s.ProxyCpus) || s.ProxyCpus != 0 && (s.ProxyCpus < 0.1 || s.ProxyCpus > float64(h.CPUs)):
		return fmt.Errorf("proxy processors must be between 0.1 and the server's processors (%d)", h.CPUs)
	case s.UploadMinutes < 0 || s.UploadMinutes > 7*24*60:
		return errors.New("upload time must be between 1 minute and 7 days")
	case s.AddressConns < -1 || s.AddressConns > 0 && s.AddressConns < 20 || s.AddressConns > 1_000_000:
		return errors.New("connections per address must be at least 20, or no limit")
	case s.DbMemoryMb != 0 && (s.DbMemoryMb < dbMinMb || s.DbMemoryMb > mem):
		return fmt.Errorf("database memory must be between %d MB and the server's memory (%d MB)", dbMinMb, h.MemoryMb)
	case s.DbConnections != 0 && (s.DbConnections < 10 || s.DbConnections > 100_000):
		return errors.New("database connections must be between 10 and 100000")
	case s.BackupMbps < 0 || s.BackupMbps > 1_000_000:
		return errors.New("backup rate must be a positive number of Mbit/s")
	case s.TrackedConns != 0 && (s.TrackedConns < minTracked || s.TrackedConns > mem*1000):
		return fmt.Errorf("tracked connections must be between %d and %d (a third of the memory)", minTracked, mem*1000)
	case len(s.TrustedAddresses) > 500:
		return errors.New("at most 500 trusted addresses")
	}
	if _, _, err := parseNets(s.TrustedAddresses); err != nil {
		return err
	}
	return validateServices(s.Services, h)
}

func (a *Agent) loadCapacity() capacitySettings {
	var s capacitySettings
	if b, err := os.ReadFile(a.capacityFile()); err == nil {
		_ = json.Unmarshal(b, &s)
	}
	return s
}

func (a *Agent) capacityHost() capacityHost {
	i, _ := a.hostInfo()
	return capacityHost{CPUs: i.CPUs, MemoryMb: i.MemTotalMB}
}

// proxyLimitArgs: the options of "docker run" for the proxy, read by proxy/run.sh through "navirack-agent -proxy-limits".
// GOMEMLIMIT makes the proxy reclaim its memory before the ceiling, where the kernel would kill it and every site with
// it. The CPU weight keeps it ahead of the sites when the processors are all busy.
func proxyLimitArgs(v capacityValues) string {
	s := fmt.Sprintf("--memory %dm --memory-swap %dm -e GOMEMLIMIT=%dMiB --cpu-shares 4096 --pids-limit 1024", v.ProxyMemoryMb, v.ProxyMemoryMb, v.ProxyMemoryMb*85/100)
	if v.ProxyCpus > 0 {
		s += " --cpus " + strconv.FormatFloat(v.ProxyCpus, 'f', -1, 64)
	}
	if v.Http3 {
		s += " -p 443:443/udp"
	}
	return s
}

// proxyLimitsLine is what run.sh holds in place of fixed limits. A previous version of the agent (after a rollback)
// does not know the option: the fallback then keeps the proxy starting.
const proxyFallback = "--memory 512m --memory-swap 512m -e GOMEMLIMIT=400MiB --pids-limit 1024"

func proxyLimitsLine(bin, dataDir string) string {
	return fmt.Sprintf("LIMITS=$(NAVIRACK_DATA='%s' '%s' -proxy-limits 2>/dev/null) || LIMITS='%s'", dataDir, bin, proxyFallback)
}

var (
	fixedLimitsRe = regexp.MustCompile(`(?m)^  --memory \d+m --memory-swap \d+m(?: -e GOMEMLIMIT=\S+)?(?: --cpus \S+)? --pids-limit \d+ \\$`)
	readTimeoutRe = regexp.MustCompile(`(?m)^(\s+readTimeout: )\S+$`)
	http3Re       = regexp.MustCompile(`(?m)^    http3: \{\}\n`)
	entryPointRe  = regexp.MustCompile(`(?m)^    address: ":(?:80|443)"$`)
)

// proxyScript replaces the fixed limits of run.sh, written by the installers before this version. "" when there is
// nothing to change.
func proxyScript(sh, bin, dataDir string) string {
	if strings.Contains(sh, "-proxy-limits") || !fixedLimitsRe.MatchString(sh) || !strings.Contains(sh, "\nset -eu\n") {
		return ""
	}
	sh = fixedLimitsRe.ReplaceAllLiteralString(sh, `  $LIMITS \`)
	return strings.Replace(sh, "\nset -eu\n", "\nset -eu\n"+proxyLimitsLine(bin, dataDir)+"\n", 1)
}

// proxyStaticConfig sets the longest duration of a request, body included, in traefik.yml. Traefik's own 60 s cut any
// upload longer than a minute.
func proxyStaticConfig(yml string, minutes int, http3 bool) string {
	yml = http3Re.ReplaceAllString(yml, "")
	if http3 {
		yml = strings.Replace(yml, "    address: \":443\"\n", "    address: \":443\"\n    http3: {}\n", 1)
	}
	if readTimeoutRe.MatchString(yml) {
		return readTimeoutRe.ReplaceAllString(yml, fmt.Sprintf("${1}%dm", minutes))
	}
	return entryPointRe.ReplaceAllStringFunc(yml, func(l string) string {
		return l + fmt.Sprintf("\n    transport:\n      respondingTimeouts:\n        readTimeout: %dm", minutes)
	})
}

func (a *Agent) ownProxy() bool {
	_, err := os.Stat(filepath.Join(a.cfg.DataDir, "proxy", "run.sh"))
	return err == nil && a.cfg.Engine.ProxyMode == "navirack" && !a.legacyProxyLeft()
}

// coolifyWarning: next to Coolify the sites go through its proxy, which Navirack never changes. As Coolify delivers it,
// Traefik cuts any request that takes longer than 60 s to arrive (measured: a slow upload is lost after 61 s).
func (a *Agent) coolifyWarning() string {
	if a.cfg.Engine.ProxyMode != "coolify" {
		return ""
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "--type", "container", "-f", "{{.Config.Image}} {{json .Config.Cmd}}", "coolify-proxy"}, Timeout: 20 * time.Second})
	if s := strings.ToLower(string(out)); err != nil || !strings.HasPrefix(s, "traefik") || strings.Contains(s, "readtimeout") {
		return ""
	}
	return "Coolify's proxy cuts uploads longer than 60 seconds"
}

// proxyLimitsInForce reads the ceilings of the running proxy.
func (a *Agent) proxyInForce(v capacityValues) bool {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "--type", "container", "-f", "{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{json .Config.Env}} {{json .HostConfig.PortBindings}}", proxyContainer}, Timeout: 20 * time.Second})
	if err != nil {
		return true // not running: it takes the limits when it starts
	}
	want := fmt.Sprintf("%d %d ", int64(v.ProxyMemoryMb)<<20, int64(math.Round(v.ProxyCpus*1e9)))
	return strings.HasPrefix(string(out), want) && strings.Contains(string(out), `"443/udp"`) == v.Http3 && strings.Contains(string(out), fmt.Sprintf(`"GOMEMLIMIT=%dMiB"`, v.ProxyMemoryMb*85/100))
}

// applyProxy writes the proxy's files and restarts it (about a second) only when something really changed.
func (a *Agent) applyProxy(v capacityValues, restart bool) error {
	if !a.ownProxy() {
		return nil
	}
	dir := filepath.Join(a.cfg.DataDir, "proxy")
	run, yml := filepath.Join(dir, "run.sh"), filepath.Join(dir, "traefik.yml")
	sh, err := os.ReadFile(run)
	if err != nil {
		return err
	}
	conf, err := os.ReadFile(yml)
	if err != nil {
		return err
	}
	bin, err := os.Executable()
	if err != nil {
		return err
	}
	changed := false
	if s := proxyScript(string(sh), bin, a.cfg.DataDir); s != "" {
		if err := writeFileAtomic(run, []byte(s), 0o700); err != nil {
			return err
		}
		sh, changed = []byte(s), true
	}
	if s := proxyStaticConfig(string(conf), v.UploadMinutes, v.Http3); s != string(conf) {
		// In place: the file is mounted by its inode in the running proxy.
		if err := os.WriteFile(yml, []byte(s), 0o644); err != nil {
			return err
		}
		changed = true
	}
	if !changed && !restart && !a.proxyMissing() && (!strings.Contains(string(sh), "-proxy-limits") || a.proxyInForce(v)) {
		return nil
	}
	if _, err := a.must(Cmd{Name: "sh", Args: []string{run}, Timeout: 3 * time.Minute}); err != nil {
		if v.Http3 && a.withoutHttp3(run, yml, v) == nil {
			return errors.New("HTTP/3 was turned off: the proxy does not start with it")
		}
		return fmt.Errorf("the proxy did not start again: %v", err)
	}
	return nil
}

// http3Published: the proxy already answers on UDP port 443.
func (a *Agent) http3Published() bool {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "--type", "container", "-f", "{{json .HostConfig.PortBindings}}", proxyContainer}, Timeout: 20 * time.Second})
	return err == nil && strings.Contains(string(out), `"443/udp"`)
}

var errHttp3Port = errors.New("UDP port 443 is used by another program")

// udp443Free: a VPN often holds it (OpenVPN, WireGuard). The proxy could then not start, and every site with it.
var udp443Free = func() bool {
	for _, addr := range []string{"0.0.0.0:443", "[::]:443"} {
		c, err := net.ListenPacket("udp", addr)
		if errors.Is(err, syscall.EADDRINUSE) {
			return false
		}
		if err == nil {
			_ = c.Close()
		}
	}
	return true
}

// withoutHttp3 starts the proxy again with HTTP/3 off, when it does not start with it: the sites come before the option.
// It stays off only if that was the reason.
func (a *Agent) withoutHttp3(run, yml string, v capacityValues) error {
	saved, err := os.ReadFile(a.capacityFile())
	if err != nil {
		return err
	}
	conf, err := os.ReadFile(yml)
	if err != nil {
		return err
	}
	s := a.loadCapacity()
	s.Http3 = false
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	if err := writeFileAtomic(a.capacityFile(), append(b, '\n'), 0o600); err != nil {
		return err
	}
	_ = os.WriteFile(yml, []byte(proxyStaticConfig(string(conf), v.UploadMinutes, false)), 0o644)
	if _, err := a.must(Cmd{Name: "sh", Args: []string{run}, Timeout: 3 * time.Minute}); err != nil {
		_ = writeFileAtomic(a.capacityFile(), saved, 0o600)
		_ = os.WriteFile(yml, conf, 0o644)
		return err
	}
	return nil
}

// proxyMissing: the container is not there, or was made and never started. A failure between the removal of the old one
// and the start of the new one (run.sh) leaves every site offline. One stopped by its owner is there, "exited"; so is one
// whose port was taken before it when the server started, but Docker then keeps the reason.
func (a *Agent) proxyMissing() bool {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "-a", "--filter", "name=^/?" + proxyContainer + "$", "--format", "{{.State}}"}, Timeout: 20 * time.Second})
	s := strings.TrimSpace(string(out))
	if err == nil && s == "exited" {
		why, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "--type", "container", "-f", "{{.State.Error}}", proxyContainer}, Timeout: 20 * time.Second})
		return err == nil && strings.Contains(string(why), "address already in use")
	}
	return err == nil && (s == "" || s == "created")
}

func (a *Agent) proxyRunning() bool {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "--type", "container", "-f", "{{.State.Running}}", proxyContainer}, Timeout: 20 * time.Second})
	return err == nil && strings.TrimSpace(string(out)) == "true"
}

func (a *Agent) dbRunning() bool {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "--type", "container", "-f", "{{.State.Running}}", a.cfg.MariaDB}, Timeout: 20 * time.Second})
	return err == nil && strings.TrimSpace(string(out)) == "true"
}

// dbLive reads the ceiling of the container (MB) and the server's own values.
func (a *Agent) dbLive() (memMb, poolMb, conns int, err error) {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "--type", "container", "-f", "{{.HostConfig.Memory}}", a.cfg.MariaDB}, Timeout: 20 * time.Second})
	if err != nil {
		return 0, 0, 0, err
	}
	m, _ := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64)
	out, err = a.must(Cmd{Name: "docker", Args: []string{"exec", "-i", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB, "mariadb", "-uroot", "-N", "-B"},
		Stdin: strings.NewReader("SELECT @@innodb_buffer_pool_size DIV 1048576, @@max_connections;\n"), Timeout: time.Minute})
	if err != nil {
		return 0, 0, 0, err
	}
	if _, err := fmt.Sscan(string(out), &poolMb, &conns); err != nil {
		return 0, 0, 0, fmt.Errorf("unexpected answer of MariaDB: %q", string(out))
	}
	return int(m >> 20), poolMb, conns, nil
}

// applyDatabase changes the shared MariaDB while it runs: no restart, no site cut. MariaDB starts again with the values
// of its stack file, so the watch below puts these back.
//
// keepHigher: what someone gave it by hand stays, as long as the machine has it. Only a choice made on the Capacity page
// takes memory back.
func (a *Agent) applyDatabase(v capacityValues, keepHigher bool) (bool, error) {
	if !a.dbRunning() {
		return false, nil
	}
	mem, pool, conns, err := a.dbLive()
	if err != nil {
		return false, err
	}
	if keepHigher {
		if mem == 0 {
			return false, nil // no ceiling at all: someone's choice
		}
		if h := a.capacityHost(); h.MemoryMb <= 0 || mem <= h.MemoryMb {
			v.DbMemoryMb, v.DbPoolMb, v.DbConnections = max(v.DbMemoryMb, mem), max(v.DbPoolMb, pool), max(v.DbConnections, conns)
		}
	}
	if mem == v.DbMemoryMb && pool == v.DbPoolMb && conns == v.DbConnections {
		return false, nil
	}
	limit := func() error {
		m := strconv.Itoa(v.DbMemoryMb) + "m"
		_, err := a.must(Cmd{Name: "docker", Args: []string{"update", "--memory", m, "--memory-swap", m, a.cfg.MariaDB}, Timeout: time.Minute})
		return err
	}
	vars := func() error {
		return a.mariadb(fmt.Sprintf("SET GLOBAL max_connections=%d;\nSET GLOBAL innodb_buffer_pool_size=%d;\n", v.DbConnections, int64(v.DbPoolMb)<<20), "")
	}
	// The ceiling moves first when it goes up, last when it goes down: never below what the server is using.
	steps := []func() error{limit, vars}
	if mem != 0 && v.DbMemoryMb < mem {
		steps = []func() error{vars, limit}
	}
	for _, f := range steps {
		if err := f(); err != nil {
			return false, err
		}
	}
	return true, nil
}

// renderCapacity: one address may only hold so many connections to the web ports. Without it a single machine opening
// connections and sending nothing can take the proxy's memory. In a table of its own, so that it protects servers whose
// firewall is off and is never part of a firewall change. Cloudflare's addresses carry many visitors each: not limited.
func renderCapacity(v capacityValues, trusted []string) (string, error) {
	head := fmt.Sprintf("table inet %s\ndelete table inet %s\n", capTable, capTable)
	if v.AddressConns <= 0 {
		return head, nil
	}
	free := append([]string{}, defaultInternal...)
	for _, n := range cloudflareRanges {
		free = append(free, n.String())
	}
	v4, v6, err := parseNets(append(free, trusted...))
	if err != nil {
		return "", err
	}
	var b strings.Builder
	b.WriteString(head)
	fmt.Fprintf(&b, "table inet %s {\n", capTable)
	b.WriteString(nftSet("free4", "ipv4_addr", dedupeNets(v4)) + nftSet("free6", "ipv6_addr", dedupeNets(v6)))
	b.WriteString("\tset conns4 { type ipv4_addr; size 131072; flags dynamic; }\n\tset conns6 { type ipv6_addr; size 131072; flags dynamic; }\n")
	b.WriteString("\tchain visitors {\n")
	b.WriteString("\t\tip saddr @free4 return\n\t\tip6 saddr @free6 return\n")
	fmt.Fprintf(&b, "\t\tadd @conns4 { ip saddr ct count over %d } counter drop\n", v.AddressConns)
	// An IPv6 visitor usually has a whole /64.
	fmt.Fprintf(&b, "\t\tadd @conns6 { ip6 saddr & ffff:ffff:ffff:ffff:: ct count over %d } counter drop\n", v.AddressConns)
	b.WriteString("\t}\n")
	b.WriteString("\tchain forward {\n\t\ttype filter hook forward priority filter - 2; policy accept;\n")
	b.WriteString("\t\tct state new ct status dnat meta l4proto { tcp, udp } ct original proto-dst { 80, 443 } jump visitors\n\t}\n")
	b.WriteString("\tchain input {\n\t\ttype filter hook input priority filter - 2; policy accept;\n")
	b.WriteString("\t\tct state new meta l4proto { tcp, udp } th dport { 80, 443 } jump visitors\n\t}\n}\n")
	return b.String(), nil
}

func dedupeNets(in []netip.Prefix) []netip.Prefix {
	seen, out := map[netip.Prefix]bool{}, []netip.Prefix{}
	for _, p := range in {
		if p = p.Masked(); !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	return out
}

func (a *Agent) applyAddressLimit(v capacityValues, trusted []string) error {
	if _, err := lookPath("nft"); err != nil {
		if v.AddressConns <= 0 {
			return nil
		}
		return errors.New("nftables (nft) is not installed: the limit per address is not in force")
	}
	script, err := renderCapacity(v, trusted)
	if err != nil {
		return err
	}
	return a.nftApply(script, false)
}

func (a *Agent) capacityStatus() (capacityStatus, error) {
	h := a.capacityHost()
	s := a.loadCapacity()
	st := capacityStatus{Host: h, Settings: s, Auto: autoCapacity(h), Values: s.resolve(h), Proxy: a.ownProxy(), Database: a.dbRunning(), Warnings: []string{}, Services: a.servicesStatus(h, s.Services)}
	if st.Settings.TrustedAddresses == nil {
		st.Settings.TrustedAddresses = []string{}
	}
	if st.Settings.Services == nil {
		st.Settings.Services = map[string]int{}
	}
	st.Restart = st.Proxy && !a.proxyInForce(st.Values)
	if st.Proxy {
		if _, err := lookPath("nft"); err != nil && st.Values.AddressConns > 0 {
			st.Warnings = append(st.Warnings, "nftables (nft) is not installed: the limit per address is not in force")
		}
	}
	if w := a.coolifyWarning(); w != "" {
		st.Warnings = append(st.Warnings, w)
	}
	if w := trackedWarning(); w != "" {
		st.Warnings = append(st.Warnings, w)
	}
	return st, nil
}

// capacityApply saves the owner's settings and puts them in force. Refused values change nothing.
func (a *Agent) capacityApply(s capacitySettings) (capacityStatus, error) {
	capMu.Lock()
	defer capMu.Unlock()
	h := a.capacityHost()
	if err := s.validate(h); err != nil {
		return capacityStatus{}, err
	}
	before := a.loadCapacity()
	if s.Http3 && a.ownProxy() && !a.http3Published() && !udp443Free() {
		return capacityStatus{}, errHttp3Port
	}
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return capacityStatus{}, err
	}
	if err := writeFileAtomic(a.capacityFile(), append(b, '\n'), 0o600); err != nil {
		return capacityStatus{}, err
	}
	problems := append(a.enforceCapacity(s.resolve(h), s.TrustedAddresses, false), a.applyServices(h, s.Services, false)...)
	if before.TrackedConns != 0 && s.TrackedConns == 0 {
		// Back to the automatic value: the one set by hand goes, even if it was larger.
		if err := applyTracked(s.resolve(h).TrackedConns, false); err != nil {
			problems = append(problems, err)
		}
	}
	st, err := a.capacityStatus()
	for _, p := range problems {
		if !hasString(st.Warnings, p.Error()) {
			st.Warnings = append(st.Warnings, p.Error())
		}
	}
	return st, err
}

func (a *Agent) enforceCapacity(v capacityValues, trusted []string, keepHigher bool) []error {
	var problems []error
	if _, err := a.applyDatabase(v, keepHigher); err != nil {
		problems = append(problems, fmt.Errorf("database: %w", err))
	}
	if err := applyTracked(v.TrackedConns, a.loadCapacity().TrackedConns == 0); err != nil {
		problems = append(problems, err)
	}
	if a.ownProxy() {
		if err := a.applyAddressLimit(v, trusted); err != nil {
			problems = append(problems, err)
		}
		// The proxy reads the system's congestion control when it starts.
		if err := a.applyProxy(v, applyCongestion(!v.BbrOff) && a.proxyRunning()); err != nil {
			problems = append(problems, err)
		}
	}
	return problems
}

// watchCapacity puts the values in force when the agent starts (a server installed before them, more memory given to
// the machine), then every minute for what a restart loses: MariaDB's values and the limit per address.
func (a *Agent) watchCapacity(stop <-chan struct{}) {
	wait := 5 * time.Second
	started, wasMissing, last := false, false, ""
	for {
		select {
		case <-stop:
			return
		case <-time.After(wait):
		}
		wait = time.Minute
		capMu.Lock()
		s := a.loadCapacity()
		h := a.capacityHost()
		v := s.resolve(h)
		var problems []error
		if !started {
			problems = a.enforceCapacity(v, s.TrustedAddresses, s.DbMemoryMb == 0)
			// The proxy may still be moving to its current name: its limits then wait for the next turn.
			started = a.cfg.Engine.ProxyMode != "navirack" || a.ownProxy() && !a.proxyMissing()
		} else {
			if _, err := a.applyDatabase(v, s.DbMemoryMb == 0); err != nil {
				problems = append(problems, fmt.Errorf("database: %w", err))
			}
			if err := applyTracked(v.TrackedConns, s.TrackedConns == 0); err != nil {
				problems = append(problems, err)
			}
			own := a.ownProxy()
			if missing := own && a.proxyMissing(); missing && wasMissing {
				log.Printf("capacity: the proxy is not there: starting it")
				if err := a.applyProxy(v, false); err != nil {
					problems = append(problems, err)
				}
				wasMissing = false
			} else if wasMissing = missing; missing {
				wait = 10 * time.Second // it may be starting again right now (navirack proxy restart)
			}
			if own && v.AddressConns > 0 {
				if _, err := a.must(Cmd{Name: "nft", Args: []string{"list", "chain", "inet", capTable, "visitors"}, Timeout: 10 * time.Second}); err != nil {
					if err := a.applyAddressLimit(v, s.TrustedAddresses); err != nil {
						problems = append(problems, err)
					}
				}
			}
		}
		problems = append(problems, a.applyServices(h, s.Services, true)...)
		capMu.Unlock()
		msg := fmt.Sprint(problems)
		if len(problems) > 0 && msg != last {
			log.Printf("capacity: %s", msg)
		}
		last = msg
	}
}

// backupRateArgs: restic's upload limit, in KiB/s.
func (a *Agent) backupRateArgs() []string {
	if m := a.loadCapacity().BackupMbps; m > 0 {
		return []string{"--limit-upload", strconv.Itoa(m * 1_000_000 / 8 / 1024)}
	}
	return nil
}
