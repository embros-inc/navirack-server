package main

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestAutoCapacityFollowsTheServer(t *testing.T) {
	small, big := autoCapacity(capacityHost{2, 2048}), autoCapacity(capacityHost{32, 131072})
	if small.ProxyMemoryMb != 512 || small.DbMemoryMb != 512 || small.DbPoolMb != 128 || small.DbConnections != 153 {
		t.Errorf("small server: %+v", small)
	}
	if big.ProxyMemoryMb != 32768 || big.DbMemoryMb != 32768 || big.DbPoolMb != 16256 || big.DbConnections != 9830 {
		t.Errorf("large server: %+v", big)
	}
	if small.ProxyCpus != 0 || big.ProxyCpus != 0 {
		t.Error("the proxy has no processor limit by default")
	}
	v := capacitySettings{ProxyMemoryMb: 3000, ProxyCpus: 1.5, AddressConns: -1, DbMemoryMb: 4096, DbConnections: 777}.resolve(capacityHost{4, 16384})
	if v.ProxyMemoryMb != 3000 || v.ProxyCpus != 1.5 || v.AddressConns != -1 || v.DbPoolMb != 1920 || v.DbConnections != 777 || v.UploadMinutes != 30 {
		t.Errorf("owner's values: %+v", v)
	}
}

func TestCapacityRefusesWhatCannotWork(t *testing.T) {
	h := capacityHost{4, 8192}
	for _, s := range []capacitySettings{{ProxyMemoryMb: 64}, {ProxyMemoryMb: 9000}, {ProxyCpus: 5}, {ProxyCpus: -1}, {UploadMinutes: -1}, {AddressConns: 5}, {AddressConns: -2},
		{DbMemoryMb: 100}, {DbConnections: 3}, {BackupMbps: -1}, {TrustedAddresses: []string{"1.2.3.4; drop"}}} {
		if s.validate(h) == nil {
			t.Errorf("accepted: %+v", s)
		}
	}
	if err := (capacitySettings{ProxyMemoryMb: 8192, ProxyCpus: 4, AddressConns: -1, DbConnections: 5000, TrustedAddresses: []string{"203.0.113.0/24", "2001:db8::1"}}).validate(h); err != nil {
		t.Error(err)
	}
}

const releasedRunSh = `#!/bin/sh
# Managed by Navirack (install.sh)
set -eu
docker rm -f navirack-proxy >/dev/null
docker run -d --name navirack-proxy --restart unless-stopped \
  --network "navirack-edge" -p 80:80 -p 443:443 \
  LIMITS_LINE \
  --read-only --tmpfs /tmp:size=16m \
  "traefik:v3" >/dev/null
`

// The run.sh of every released installer takes its limits from the agent, and still starts with an agent that does not know them.
func TestProxyScriptOfInstalledServers(t *testing.T) {
	for _, fixed := range []string{"--memory 160m --memory-swap 160m --cpus 1 --pids-limit 256", "--memory 512m --memory-swap 512m -e GOMEMLIMIT=400MiB --cpus 1 --pids-limit 256"} {
		dir := t.TempDir()
		bin := filepath.Join(dir, "agent")
		out := proxyScript(strings.Replace(releasedRunSh, "LIMITS_LINE", fixed, 1), bin, dir)
		if strings.Contains(out, fixed) || !strings.Contains(out, "  $LIMITS \\\n") {
			t.Fatalf("limits left in place:\n%s", out)
		}
		if proxyScript(out, bin, dir) != "" {
			t.Error("rewritten twice")
		}
		log := filepath.Join(dir, "log")
		os.WriteFile(filepath.Join(dir, "docker"), []byte("#!/bin/sh\necho \"$@\" >> "+log+"\n"), 0o755)
		for agent, want := range map[string]string{"#!/bin/sh\necho --memory 4096m --pids-limit 1024\n": "--memory 4096m", "#!/bin/sh\nexit 2\n": "--memory 512m"} {
			os.WriteFile(bin, []byte(agent), 0o755)
			os.Remove(log)
			c := exec.Command("sh", "-c", out)
			c.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"))
			if b, err := c.CombinedOutput(); err != nil {
				t.Fatalf("%v: %s", err, b)
			}
			if b, _ := os.ReadFile(log); !strings.Contains(string(b), want+" ") {
				t.Errorf("want %s, ran: %s", want, b)
			}
		}
	}
	if proxyScript("#!/bin/sh\nset -eu\ndocker run something else\n", "a", "b") != "" {
		t.Error("an unknown script must be left alone")
	}
}

// install.sh writes the same thing as the agent does on a server installed before.
func TestInstallerAsksTheAgent(t *testing.T) {
	b, err := os.ReadFile("../deploy/install.sh")
	if err != nil {
		t.Skip(err)
	}
	want := strings.NewReplacer("$(", `\$(`).Replace(proxyLimitsLine("$NAVIRACK_AGENT_BIN", "$NAVIRACK_DATA"))
	want = strings.Replace(want, proxyFallback, proxyFallback, 1)
	if !strings.Contains(string(b), want) {
		t.Errorf("install.sh does not contain: %s", want)
	}
}

func TestProxyStaticConfig(t *testing.T) {
	old := "entryPoints:\n  web:\n    address: \":80\"\n  websecure:\n    address: \":443\"\nproviders:\n"
	got := proxyStaticConfig(old, 45, false)
	if strings.Count(got, "    transport:\n      respondingTimeouts:\n        readTimeout: 45m\n") != 2 {
		t.Fatalf("not added:\n%s", got)
	}
	if again := proxyStaticConfig(got, 45, false); again != got {
		t.Error("not stable")
	}
	if strings.Count(proxyStaticConfig(got, 90, false), "readTimeout: 90m") != 2 {
		t.Error("not changed")
	}
}

func TestAddressLimitRules(t *testing.T) {
	off, _ := renderCapacity(capacityValues{AddressConns: -1}, nil)
	if strings.Contains(off, "chain") {
		t.Error("no limit must leave no table")
	}
	s, err := renderCapacity(capacityValues{AddressConns: 250}, []string{"203.0.113.7"})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"ct count over 250", "203.0.113.7", "173.245.48.0/20", "172.16.0.0/12", "ct original proto-dst { 80, 443 }"} {
		if !strings.Contains(s, want) {
			t.Errorf("missing %q", want)
		}
	}
	if _, err := lookPath("nft"); err == nil && os.Geteuid() == 0 {
		c := exec.Command("nft", "-c", "-f", "-")
		c.Stdin = strings.NewReader(s)
		if b, err := c.CombinedOutput(); err != nil {
			t.Errorf("nft refuses the rules: %s", b)
		}
	}
}

// The database's memory goes up before its cache grows, and down only after the cache has shrunk; nothing is restarted.
func TestDatabaseChangesWithoutRestart(t *testing.T) {
	for _, c := range []struct {
		live  string
		mem   int
		first string
	}{{"536870912", 2048, "update"}, {"4294967296", 1024, "exec"}} {
		a, fr, _ := newTestAgent(t)
		var order []string
		fr.docker = func(cmd Cmd) (Result, bool) {
			line := strings.Join(cmd.Args, " ")
			switch {
			case strings.Contains(line, "State.Running"):
				return Result{Stdout: []byte("true\n")}, true
			case strings.Contains(line, "HostConfig.Memory"):
				return Result{Stdout: []byte(c.live + "\n")}, true
			case strings.HasSuffix(line, "-N -B"):
				return Result{Stdout: []byte("128\t150\n")}, true
			}
			order = append(order, cmd.Args[0])
			return Result{}, true
		}
		changed, err := a.applyDatabase(capacitySettings{DbMemoryMb: c.mem}.resolve(capacityHost{4, 16384}), false)
		if err != nil || !changed || len(order) != 2 || order[0] != c.first {
			t.Errorf("%d MB: changed=%v err=%v order=%v", c.mem, changed, err, order)
		}
	}
}

// Someone gave the database 1 GB by hand: the automatic value does not take it back.
func TestDatabaseKeepsWhatWasGivenByHand(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = func(cmd Cmd) (Result, bool) {
		line := strings.Join(cmd.Args, " ")
		switch {
		case strings.Contains(line, "State.Running"):
			return Result{Stdout: []byte("true\n")}, true
		case strings.Contains(line, "HostConfig.Memory"):
			return Result{Stdout: []byte("1073741824\n")}, true
		}
		return Result{Stdout: []byte("99999\t9999\n")}, true
	}
	if changed, err := a.applyDatabase(capacityValues{DbMemoryMb: 512, DbPoolMb: 128, DbConnections: 150}, true); err != nil || changed {
		t.Errorf("changed=%v err=%v", changed, err)
	}
}

// The machine was made smaller after the choice: Docker refuses more processors than there are.
func TestCapacityFollowsASmallerMachine(t *testing.T) {
	if v := (capacitySettings{ProxyCpus: 8}).resolve(capacityHost{2, 4096}); v.ProxyCpus != 2 {
		t.Error(v.ProxyCpus)
	}
}

func TestProxyMissing(t *testing.T) {
	for state, want := range map[string]bool{"": true, "created\n": true, "exited\n": false, "running\n": false} {
		a, fr, _ := newTestAgent(t)
		fr.docker = func(Cmd) (Result, bool) { return Result{Stdout: []byte(state)}, true }
		if a.proxyMissing() != want {
			t.Errorf("%q", state)
		}
	}
	a, fr, _ := newTestAgent(t)
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "inspect" {
			return Result{Stdout: []byte("driver failed programming external connectivity: listen udp4 0.0.0.0:443: bind: address already in use\n")}, true
		}
		return Result{Stdout: []byte("exited\n")}, true
	}
	if !a.proxyMissing() {
		t.Error("its port was taken when the server started")
	}
}

func TestBackupRate(t *testing.T) {
	a, _, _ := newTestAgent(t)
	if a.backupRateArgs() != nil {
		t.Error("no limit by default")
	}
	os.WriteFile(a.capacityFile(), []byte(`{"backupMbps":100}`), 0o600)
	if got := strings.Join(a.backupRateArgs(), " "); got != "--limit-upload 12207" {
		t.Error(got)
	}
}

func TestHttp3(t *testing.T) {
	yml := "entryPoints:\n  web:\n    address: \":80\"\n  websecure:\n    address: \":443\"\nproviders:\n"
	base := proxyStaticConfig(yml, 30, false)
	on := proxyStaticConfig(base, 30, true)
	if strings.Count(on, "    address: \":443\"\n    http3: {}\n    transport:") != 1 || strings.Count(on, "http3") != 1 {
		t.Errorf("on:\n%s", on)
	}
	if proxyStaticConfig(on, 30, true) != on || proxyStaticConfig(on, 30, false) != base {
		t.Error("turning it on twice, or off, must leave the rest as it was")
	}
	if a := proxyLimitArgs(capacityValues{ProxyMemoryMb: 512, Http3: true}); !strings.HasSuffix(a, " -p 443:443/udp") {
		t.Error(a)
	}
	if a := proxyLimitArgs(capacityValues{ProxyMemoryMb: 512}); strings.Contains(a, "udp") {
		t.Error(a)
	}
}

func TestCoolifyProxyWarning(t *testing.T) {
	a := &Agent{cfg: &Config{DataDir: t.TempDir()}}
	for out, warned := range map[string]bool{
		`traefik:v3.6 ["--ping=true"]`: true,
		`traefik:v3.6 ["--entrypoints.https.transport.respondingTimeouts.readTimeout=30m"]`: false,
		`lucaslorentz/caddy-docker-proxy:2.8-alpine null`:                                   false,
	} {
		a.run = runFunc(func(Cmd) (Result, error) { return Result{Stdout: []byte(out)}, nil })
		a.cfg.Engine.ProxyMode = "coolify"
		if (a.coolifyWarning() != "") != warned {
			t.Errorf("%s: warned = %v", out, !warned)
		}
		a.cfg.Engine.ProxyMode = "navirack"
		if a.coolifyWarning() != "" {
			t.Error("warned without Coolify")
		}
	}
}

// A VPN on UDP 443: HTTP/3 is refused before anything changes. If the proxy still does not start with it (the port was
// taken later), it starts without: the sites and the panel come before the option.
func TestHttp3NeverKeepsTheSitesOffline(t *testing.T) {
	a := &Agent{cfg: &Config{DataDir: t.TempDir()}}
	a.cfg.Engine.ProxyMode = "navirack"
	dir := filepath.Join(a.cfg.DataDir, "proxy")
	os.MkdirAll(dir, 0o755)
	os.WriteFile(filepath.Join(dir, "run.sh"), []byte("#!/bin/sh\n# -proxy-limits\n"), 0o700)
	yml := filepath.Join(dir, "traefik.yml")
	os.WriteFile(yml, []byte("entryPoints:\n  websecure:\n    address: \":443\"\n"), 0o644)
	starts, broken := 0, false
	a.run = runFunc(func(c Cmd) (Result, error) {
		if c.Name == "sh" {
			starts++
			if a.loadCapacity().Http3 || broken {
				return Result{ExitCode: 125, Stderr: []byte("bind: address already in use")}, nil
			}
			return Result{}, nil
		}
		return Result{ExitCode: 1}, nil // nothing else is there
	})
	old := udp443Free
	defer func() { udp443Free = old }()
	udp443Free = func() bool { return false }
	if _, err := a.capacityApply(capacitySettings{Http3: true}); err != errHttp3Port || starts != 0 || fileExists(a.capacityFile()) {
		t.Fatalf("err=%v starts=%d", err, starts)
	}
	save := func() { os.WriteFile(a.capacityFile(), []byte(`{"http3":true,"backupMbps":100}`), 0o600) }
	save()
	v := capacityValues{ProxyMemoryMb: 512, UploadMinutes: 30, Http3: true}
	err := a.applyProxy(v, true)
	b, _ := os.ReadFile(yml)
	if s := a.loadCapacity(); err == nil || !strings.Contains(err.Error(), "HTTP/3 was turned off") || starts != 2 || s.Http3 || s.BackupMbps != 100 || strings.Contains(string(b), "http3") {
		t.Fatalf("err=%v starts=%d settings=%+v\n%s", err, starts, s, b)
	}
	// Another reason: the choice is kept.
	save()
	broken = true
	if err := a.applyProxy(v, true); err == nil || !a.loadCapacity().Http3 {
		t.Fatalf("err=%v settings=%+v", err, a.loadCapacity())
	}
}

func TestUDPPortInUse(t *testing.T) {
	free := udp443Free()
	c, err := net.ListenPacket("udp", "127.0.0.1:443")
	if err != nil {
		t.Skip(err) // not root, or already in use
	}
	defer c.Close()
	if !free || udp443Free() {
		t.Errorf("free before: %v, a program on one address not seen: %v", free, udp443Free())
	}
}
