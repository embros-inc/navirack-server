package main

import (
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// Runs against a real Docker daemon when NAVIRACK_AGENT_DOCKER=1 (image gsmtest/site:1 must exist).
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
	exec.Command("docker", "rm", "-f", "gsm-it-site").Run()
	exec.Command("docker", "volume", "rm", "gsm_vol_it-demo").Run()
	sh("volume", "create", "gsm_vol_it-demo")
	sh("run", "-d", "--name", "gsm-it-site", "--label", "gsm.env=it-demo", "-v", "gsm_vol_it-demo:/var/www/html", "gsmtest/site:1")
	defer exec.Command("docker", "rm", "-f", "gsm-it-site").Run()
	defer exec.Command("docker", "volume", "rm", "gsm_vol_it-demo").Run()
	time.Sleep(time.Second)

	a := &Agent{cfg: &Config{DataDir: t.TempDir(), VolumePattern: "gsm_vol_{slug}", ContainerLabel: "gsm.env", WebRoot: "/var/www/html", SiteUID: 33}, run: execRunner{}}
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
