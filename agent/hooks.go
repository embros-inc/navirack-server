package main

// Deploy commands: a release command run once in a throw-away container of the new image before traffic moves (database
// migrations, cache warm-up…; a failure stops the deployment and the current version keeps serving), and a post-deploy
// command run inside the new container once it serves (a failure is only reported). Both run as the site itself: same
// image, variables, storage and networks, no privilege, no route.

import (
	"errors"
	"fmt"
	"strings"
	"time"
)

const maxDeployCommand = 4000

func validDeployCommand(cmd string) error {
	if len(cmd) > maxDeployCommand {
		return errors.New("deploy command too long")
	}
	if strings.ContainsAny(cmd, "\x00\r") {
		return errors.New("invalid character in a deploy command")
	}
	return nil
}

// releaseCreateArgs: `docker create` of the one-off release container: like the site container, without its routing
// labels, network alias or restart policy, and with the command instead of the image's own.
func releaseCreateArgs(c EngineConfig, slug, name, image, volume, envFile string, r runSpec, rootUser bool, cmd string) []string {
	args := []string{"create", "--name", name, "--env-file", envFile,
		"--label", labelManaged + "=true", "--label", labelEnv + "=" + slug, "--label", labelRole + "=release",
		"--restart", "no", "--log-opt", "max-size=5m", "--log-opt", "max-file=1",
		"--mount", "type=volume,src=" + volume + ",dst=" + r.VolumePath,
		"--network", privateNetwork(slug), "--entrypoint", "sh"}
	args = append(args, dnsArgs(c.DNS)...)
	args = append(args, limitArgs(r.CPU, r.MemoryMb, sitePids(r.MemoryMb))...)
	args = append(args, capArgs(rootUser)...)
	return append(args, image, "-c", cmd)
}

// runRelease runs the release command; its output goes to the deployment log.
func (a *Agent) runRelease(j *job, slug, volume, envFile string, r runSpec) error {
	if strings.TrimSpace(r.ReleaseCommand) == "" {
		return nil
	}
	c := a.ecfg()
	name := containerName(slug) + "-release"
	_, _ = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", name}, Timeout: time.Minute})
	defer func() { _, _ = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", name}, Timeout: time.Minute}) }()
	j.log("Commande de mise en production : %s", r.ReleaseCommand)
	if _, err := a.must(Cmd{Name: "docker", Args: releaseCreateArgs(c, slug, name, r.Image, volume, envFile, r, a.imageRunsAsRoot(r.Image), r.ReleaseCommand), Timeout: 2 * time.Minute}); err != nil {
		return err
	}
	for _, n := range extraNetworks(c) {
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"network", "connect", n, name}, Timeout: 30 * time.Second}); err != nil {
			return err
		}
	}
	lw := &lineWriter{j: j}
	res, err := a.run.Run(Cmd{Name: "docker", Args: []string{"start", "-a", name}, Stdout: lw, Stderr: lw, Timeout: 30 * time.Minute, Cancel: j.cancel})
	lw.Flush()
	if err != nil {
		return err
	}
	if res.ExitCode != 0 {
		return fmt.Errorf("la commande de mise en production a échoué (code %d) : la version en ligne reste en place", res.ExitCode)
	}
	return nil
}

// runPostDeploy runs the post-deploy command in the live container. Never fatal: the new version already serves.
func (a *Agent) runPostDeploy(j *job, name string, r runSpec) {
	if strings.TrimSpace(r.PostDeployCommand) == "" {
		return
	}
	j.log("Commande après déploiement : %s", r.PostDeployCommand)
	lw := &lineWriter{j: j}
	res, err := a.run.Run(Cmd{Name: "docker", Args: []string{"exec", name, "sh", "-c", r.PostDeployCommand}, Stdout: lw, Stderr: lw, Timeout: 15 * time.Minute})
	lw.Flush()
	if err != nil {
		j.log("Avertissement : commande après déploiement impossible (%v)", err)
	} else if res.ExitCode != 0 {
		j.log("Avertissement : la commande après déploiement a échoué (code %d) ; le site reste en ligne", res.ExitCode)
	}
}
