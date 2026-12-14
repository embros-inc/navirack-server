package main

import (
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// Runs against a real Docker daemon when NAVIRACK_AGENT_DOCKER=1 (image naviracktest/site:1 must exist).
func TestRealDocker(t *testing.T) {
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
	exec.Command("docker", "rm", "-f", "navirack-it-site").Run()
	exec.Command("docker", "volume", "rm", "navirack_vol_it-demo").Run()
	sh("volume", "create", "navirack_vol_it-demo")
	sh("run", "-d", "--name", "navirack-it-site", "--label", "navirack.env=it-demo", "-v", "navirack_vol_it-demo:/var/www/html", "naviracktest/site:1")
	defer exec.Command("docker", "rm", "-f", "navirack-it-site").Run()
	defer exec.Command("docker", "volume", "rm", "navirack_vol_it-demo").Run()
	time.Sleep(time.Second)

	a := &Agent{cfg: &Config{DataDir: t.TempDir(), VolumePattern: "navirack_vol_{slug}", ContainerLabel: "navirack.env", WebRoot: "/var/www/html", SiteUID: 33}, run: execRunner{}}
	vol, err := a.volumePath("it-demo")
	if err != nil || !strings.HasPrefix(vol, "/") {
		t.Fatal(vol, err)
	}
	if err := fsWrite(vol, "/index.html", []byte("<h1>Bonjour</h1>"), 33); err != nil {
		t.Fatal(err)
	}
	if ok, _ := a.healthCheck("it-demo"); !ok {
		t.Fatal("running container should be healthy")
	}
	u, err := a.usage("it-demo")
	if err != nil || u.MemMb <= 0 || u.DiskMb < 0 {
		t.Fatalf("%+v %v", u, err)
	}
	app, _ := a.logs("it-demo", "app", 10)
	if !strings.Contains(strings.Join(app, "\n"), "site started") {
		t.Fatalf("app logs: %v", app)
	}
	if _, err := a.container("absent"); err == nil {
		t.Fatal("unknown environment must fail")
	}
}
