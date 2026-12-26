package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestDbToolStartRunsIsolatedContainer(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "inspect" || (c.Args[0] == "network" && c.Args[1] == "inspect") {
			return Result{ExitCode: 1}, true // no container, no network yet
		}
		return Result{}, c.Args[0] == "run" || c.Args[0] == "network"
	}
	key := strings.Repeat("k", 40)
	r, err := a.dbToolStart("adminer", "site-7", key)
	if err != nil || r.Host != "navirack-dbtool-adminer-site-7" || r.Port != 8080 || !r.Started {
		t.Fatal(r, err)
	}
	var run, connect []string
	var networks []string
	for _, c := range fr.calls {
		if c.Name == "docker" && c.Args[0] == "run" {
			run = c.Args
		}
		if c.Name == "docker" && c.Args[0] == "network" {
			connect = c.Args
			networks = append(networks, strings.Join(c.Args, " "))
		}
	}
	line := strings.Join(run, " ")
	for _, want := range []string{"--name navirack-dbtool-adminer-site-7 ", "--network navirack-dbtools", "--cap-drop ALL", "no-new-privileges",
		"--label navirack.managed=true", "--label navirack.dbtool.key=" + dbToolHash("adminer", key), "--memory 768m", "adminer:6.3.2"} {
		if !strings.Contains(line, want) {
			t.Errorf("run args miss %q: %s", want, line)
		}
	}
	if strings.Contains(line, key) || strings.Contains(line, " -p ") || strings.Contains(line, "--publish") {
		t.Fatalf("the key never goes on the command line and no port is published: %s", line)
	}
	if strings.Join(connect, " ") != "network connect navirack-edge navirack-dbtool-adminer-site-7" {
		t.Fatal(connect)
	}
	all := strings.Join(networks, "\n")
	if !strings.Contains(all, "network create --internal --label navirack.managed=true navirack-dbtools") || !strings.Contains(all, "network connect navirack-dbtools "+a.cfg.PanelContainer) {
		t.Fatal("the tools have a network of their own, shared with the panel only:", all)
	}
	env, _ := os.ReadFile(filepath.Join(a.cfg.DataDir, "dbtools", "navirack-dbtool-adminer-site-7.env"))
	if !strings.Contains(string(env), "NAVIRACK_DBADMIN_KEY="+key) || !strings.Contains(string(env), "PHP_CLI_SERVER_WORKERS=16") {
		t.Fatal(string(env))
	}
	if _, err := os.Stat(filepath.Join(a.cfg.DataDir, "dbtools", "adminer", "navirack.php")); err != nil {
		t.Fatal(err)
	}
	if _, err := a.dbToolStart("adminer", "site-7", "short"); err == nil {
		t.Fatal("short key accepted")
	}
	if _, err := a.dbToolStart("../x", "site-7", key); err == nil {
		t.Fatal("unknown tool accepted")
	}
	for _, bad := range []string{"site-0", "site-", "site-7 --privileged", "client-x", "../x", "Server"} {
		if _, err := a.dbToolStart("adminer", bad, key); err == nil {
			t.Fatal("instance accepted:", bad)
		}
	}
}

func TestDbToolKeepsRunningContainerAndRefusesForeign(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	key := strings.Repeat("a", 40)
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "inspect" {
			return Result{Stdout: []byte("true|" + dbToolHash("phpmyadmin", key) + "|running\n")}, true
		}
		if c.Args[0] == "network" && c.Args[1] == "inspect" {
			return Result{Stdout: []byte("true|" + a.cfg.PanelContainer + " navirack-dbtool-phpmyadmin \n")}, true
		}
		return Result{}, false
	}
	if r, err := a.dbToolStart("phpmyadmin", "site-7", key); err != nil || r.Started || r.Port != 80 {
		t.Fatal(r, err)
	}
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "inspect" {
			return Result{Stdout: []byte("|x|running\n")}, true
		}
		return Result{}, false
	}
	if _, err := a.dbToolStart("phpmyadmin", "site-7", key); err == nil || !strings.Contains(err.Error(), "isolation") {
		t.Fatal(err)
	}
	if err := a.dbToolStop("phpmyadmin", "site-7"); err == nil {
		t.Fatal("foreign container removed")
	}
}

// Real Docker (NAVIRACK_AGENT_DOCKER=1): Adminer and phpMyAdmin start without published port, refuse a
// request without the key, and open the database given by the panel's headers.
func TestRealDbTools(t *testing.T) {
	if os.Getenv("NAVIRACK_AGENT_DOCKER") != "1" {
		t.Skip("set NAVIRACK_AGENT_DOCKER=1")
	}
	sh := func(args ...string) string {
		out, err := exec.Command("docker", args...).CombinedOutput()
		if err != nil {
			t.Fatalf("docker %v: %v %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	exec.Command("docker", "run", "-d", "--rm", "--name", "navirack-it-panel", "--entrypoint", "sleep", "curlimages/curl:8.11.1", "600").Run()
	defer exec.Command("docker", "rm", "-f", "navirack-it-panel").Run()
	exec.Command("docker", "network", "create", "navirack-it-edge").Run()
	t.Setenv("AGENT_EDGE_NETWORK", "navirack-it-edge")
	a := &Agent{cfg: &Config{DataDir: t.TempDir(), PanelContainer: "navirack-it-panel", Engine: loadEngineConfig()}, run: execRunner{}}
	key := strings.Repeat("z", 48)
	for _, tool := range []string{"adminer", "phpmyadmin"} {
		r, err := a.dbToolStart(tool, "site-7", key)
		if err != nil {
			t.Fatal(tool, err)
		}
		if ports := sh("inspect", "-f", "{{json .HostConfig.PortBindings}}", r.Host); ports != "{}" && ports != "null" {
			t.Fatal(tool, "published ports:", ports)
		}
		nets := sh("inspect", "-f", `{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}`, r.Host)
		if !strings.Contains(nets, "navirack-dbtools") || !strings.Contains(nets, "navirack-it-edge") {
			t.Fatal(tool, nets)
		}
		url := "http://" + r.Host + ":" + strconv.Itoa(r.Port) + "/"
		var code string
		for i := 0; i < 30; i++ {
			out, _ := exec.Command("docker", "exec", "navirack-it-panel", "curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", url).Output()
			if code = string(out); code != "" && code != "000" {
				break
			}
			time.Sleep(time.Second)
		}
		if code != "403" {
			t.Fatal(tool, "without key:", code)
		}
		if r2, err := a.dbToolStart(tool, "site-7", key); err != nil || r2.Started {
			t.Fatal(tool, "second start should keep the container", r2, err)
		}
		if err := a.dbToolStop(tool, "site-7"); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDbToolRemoveDeletesImageOnlyWhenUnused(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	used := ""
	fr.docker = func(c Cmd) (Result, bool) {
		switch c.Args[0] {
		case "inspect":
			return Result{Stdout: []byte("true\n")}, true
		case "rm":
			return Result{}, true
		case "ps":
			if c.Args[1] == "-a" { // the containers of the tool: 1.2.0's, a site's, and a name that is not ours
				return Result{Stdout: []byte("navirack-dbtool-adminer\nnavirack-dbtool-adminer-site-7\nother\n")}, true
			}
			return Result{Stdout: []byte(used)}, true
		case "image":
			return Result{}, true
		}
		return Result{}, false
	}
	if err := a.dbToolRemove("adminer"); err != nil {
		t.Fatal(err)
	}
	removed := false
	for _, c := range fr.calls {
		if c.Name == "docker" && c.Args[0] == "image" && c.Args[1] == "rm" && c.Args[2] == "adminer:6.3.2" {
			removed = true
		}
	}
	if !removed {
		t.Fatal("image not removed")
	}
	var gone []string
	for _, c := range fr.calls {
		if c.Name == "docker" && c.Args[0] == "rm" {
			gone = append(gone, c.Args[2])
		}
	}
	if strings.Join(gone, " ") != "navirack-dbtool-adminer navirack-dbtool-adminer-site-7" {
		t.Fatal(gone)
	}
	fr.calls, used = nil, "abc\n"
	if err := a.dbToolRemove("adminer"); err != nil {
		t.Fatal(err)
	}
	for _, c := range fr.calls {
		if c.Name == "docker" && c.Args[0] == "image" {
			t.Fatal("image in use removed")
		}
	}
}
