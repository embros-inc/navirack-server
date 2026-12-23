package main

import (
	"log"
	"strings"
	"time"
)

// Docker starts a container again when it stops on its own, but gives up for good once that start itself fails: a
// full disk is enough. The shared database or the proxy would then stay down after the disk is freed. The agent tries
// those containers again every minute.

const stackProject = "navirack" // compose project of the panel, its databases and gateways (deploy/navirack)

func (a *Agent) watchContainers(stop <-chan struct{}) {
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-stop:
			return
		case <-tick.C:
			for _, name := range a.restartAbandoned(time.Now()) {
				log.Printf("container %s started again: Docker had given up on it", name)
			}
		}
	}
}

// restartAbandoned starts the containers of Navirack that Docker failed to start again, and returns the ones now up. One
// stopped on purpose carries no error, and one that failed in the last minute may be a deploy in progress.
func (a *Agent) restartAbandoned(now time.Time) []string {
	names := []string{a.cfg.MariaDB} // by name: a joined server runs it without the labels below
	for _, label := range []string{labelManaged + "=true", "com.docker.compose.project=" + stackProject} {
		out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "-a", "--filter", "status=exited", "--filter", "label=" + label, "--format", "{{.Names}}"}, Timeout: 20 * time.Second})
		if err != nil {
			return nil
		}
		for _, name := range strings.Fields(string(out)) {
			if name != a.cfg.MariaDB {
				names = append(names, name)
			}
		}
	}
	started := []string{}
	for _, name := range names {
		out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "--type", "container", "-f", "{{.State.Status}}|{{.HostConfig.RestartPolicy.Name}}|{{.State.FinishedAt}}|{{.State.Error}}", name}, Timeout: 20 * time.Second})
		if err != nil {
			continue
		}
		f := strings.SplitN(strings.TrimSpace(string(out)), "|", 4)
		if len(f) != 4 || f[0] != "exited" || f[3] == "" || (f[1] != "unless-stopped" && f[1] != "always") {
			continue
		}
		if at, err := time.Parse(time.RFC3339Nano, f[2]); err != nil || now.Sub(at) < time.Minute {
			continue
		}
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"start", name}, Timeout: time.Minute}); err != nil {
			log.Printf("container %s still does not start: %v", name, err)
			continue
		}
		started = append(started, name)
	}
	return started
}
