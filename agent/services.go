package main

// Services: ready-to-use applications (Uptime Kuma, n8n, PostgreSQL…) or any Docker image or compose file the
// panel turned into a specification. A service instance is a set of containers on its own private network
// navirack_svc_<slug>, with named volumes only. The panel never sends a host path, a published port, a
// privilege or the Docker socket: there is no field for them, so a template cannot ask for them.
//
// Connections to a site: a private connection joins one container of the service to the site's private network
// navirack_net_<env> under a stable alias (the site reaches it by name, nothing is exposed); a public connection
// is a domain served by the proxy, with a certificate, on the service's web container.
//
// Ownership: every container, volume and network carries navirack.managed=true and navirack.svc=<slug>; the
// agent touches nothing else.

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	labelSvc          = "navirack.svc"
	labelSvcContainer = "navirack.svc-container"
	maxSvcContainers  = 8
)

var (
	svcSlugRe  = regexp.MustCompile(`^svc-[a-z0-9][a-z0-9-]{0,60}$`)
	svcNameRe  = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,30}$`)
	svcVolRe   = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,40}$`)
	svcImageRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._/-]{0,200}(:[A-Za-z0-9._-]{1,128})?(@sha256:[0-9a-f]{64})?$`)
	svcEnvRe   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.]{0,127}$`)
	svcAliasRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
)

type svcVolume struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

type svcContainer struct {
	Name     string            `json:"name"`
	Image    string            `json:"image"`
	Env      map[string]string `json:"env"`
	Command  []string          `json:"command"`
	Volumes  []svcVolume       `json:"volumes"`
	MemoryMb int               `json:"memoryMb"`
	CPU      float64           `json:"cpu"`
}

type svcWeb struct {
	Container string   `json:"container"`
	Port      int      `json:"port"`
	Domains   []string `json:"domains"`
}

type svcConnection struct {
	EnvSlug   string `json:"envSlug"`
	Container string `json:"container"`
	Alias     string `json:"alias"`
}

type svcSpec struct {
	Containers  []svcContainer  `json:"containers"`
	Web         *svcWeb         `json:"web"`
	Connections []svcConnection `json:"connections"`
}

func checkSvcSlug(s string) error {
	if !svcSlugRe.MatchString(s) {
		return fmt.Errorf("invalid service slug %q", s)
	}
	return nil
}

func svcContainerName(slug, name string) string { return "naviracksvc-" + slug + "-" + name }
func svcNetwork(slug string) string             { return "navirack_svc_" + slug }
func svcVolumeName(slug, vol string) string     { return "naviracksvc_" + slug + "_" + vol }

// validate checks the whole specification before anything runs; the order of the containers is kept (the panel
// puts databases first).
func (s *svcSpec) validate(c EngineConfig) error {
	if len(s.Containers) == 0 || len(s.Containers) > maxSvcContainers {
		return fmt.Errorf("a service has 1 to %d containers", maxSvcContainers)
	}
	names := map[string]bool{}
	for i := range s.Containers {
		k := &s.Containers[i]
		if !svcNameRe.MatchString(k.Name) || names[k.Name] {
			return fmt.Errorf("invalid or duplicate container name %q", k.Name)
		}
		names[k.Name] = true
		if !svcImageRe.MatchString(k.Image) || strings.Contains(k.Image, "..") {
			return fmt.Errorf("invalid image %q", k.Image)
		}
		if len(k.Env) > 200 {
			return errors.New("too many variables")
		}
		for key, v := range k.Env {
			if !svcEnvRe.MatchString(key) {
				return fmt.Errorf("invalid variable name %q", key)
			}
			if strings.ContainsAny(v, "\n\r\x00") || len(v) > 8192 {
				return fmt.Errorf("invalid value for %s (one line, 8 KiB at most)", key)
			}
		}
		if len(k.Command) > 64 {
			return errors.New("command too long")
		}
		for _, a := range k.Command {
			if strings.ContainsRune(a, 0) || len(a) > 4096 {
				return errors.New("invalid command argument")
			}
		}
		if len(k.Volumes) > 8 {
			return errors.New("too many volumes")
		}
		for _, v := range k.Volumes {
			if !svcVolRe.MatchString(v.Name) {
				return fmt.Errorf("invalid volume name %q", v.Name)
			}
			p := path.Clean(v.Path)
			if !strings.HasPrefix(v.Path, "/") || p == "/" || p != v.Path || len(p) > 255 || strings.ContainsAny(p, ",:\x00\n") {
				return fmt.Errorf("invalid volume path %q", v.Path)
			}
		}
		if k.MemoryMb == 0 {
			k.MemoryMb = 256
		}
		if k.MemoryMb < 16 || k.MemoryMb > 65536 {
			return fmt.Errorf("invalid memory limit for %s", k.Name)
		}
		if k.CPU == 0 {
			k.CPU = 1
		}
		if k.CPU < 0.05 || k.CPU > 64 {
			return fmt.Errorf("invalid CPU limit for %s", k.Name)
		}
	}
	if w := s.Web; w != nil {
		if !names[w.Container] {
			return fmt.Errorf("web container %q is not part of the service", w.Container)
		}
		if w.Port < 1 || w.Port > 65535 {
			return errors.New("invalid web port")
		}
		if len(w.Domains) > 20 {
			return errors.New("too many domains")
		}
		for i, d := range w.Domains {
			if strings.HasPrefix(d, "*.") {
				return fmt.Errorf("wildcard domain %q is not supported for a service", d)
			}
			n, err := checkDomain(c, d)
			if err != nil {
				return err
			}
			w.Domains[i] = n
		}
	}
	if len(s.Connections) > 50 {
		return errors.New("too many connections")
	}
	for _, x := range s.Connections {
		if err := checkSlug(x.EnvSlug); err != nil {
			return err
		}
		if !names[x.Container] || !svcAliasRe.MatchString(x.Alias) {
			return fmt.Errorf("invalid connection to %s", x.EnvSlug)
		}
	}
	return nil
}

// svcLabels: ownership, then (web container with domains) one HTTP router redirecting to HTTPS and one HTTPS router.
func svcLabels(c EngineConfig, slug string, k svcContainer, web *svcWeb) map[string]string {
	l := map[string]string{labelManaged: "true", labelSvc: slug, labelSvcContainer: k.Name, labelRole: "service", "managed-by": "navirack"}
	if web == nil || web.Container != k.Name || len(web.Domains) == 0 || c.ProxyMode == "none" {
		l["traefik.enable"] = "false"
		return l
	}
	var public []string
	for _, d := range web.Domains {
		if !strings.HasSuffix(d, ".localhost") {
			public = append(public, d)
		}
	}
	svc := "naviracksvc-" + slug
	l["traefik.enable"] = "true"
	l["traefik.docker.network"] = c.routerNetwork()
	l["traefik.http.services."+svc+".loadbalancer.server.port"] = strconv.Itoa(web.Port)
	httpR := "traefik.http.routers." + svc + "-http."
	l[httpR+"rule"] = hostRule(web.Domains)
	l[httpR+"entrypoints"] = c.EntryHTTP
	l[httpR+"service"] = svc
	if len(public) > 0 {
		l["traefik.http.middlewares."+svc+"-https.redirectscheme.scheme"] = "https"
		l["traefik.http.middlewares."+svc+"-https.redirectscheme.permanent"] = "true"
		l[httpR+"middlewares"] = svc + "-https"
		httpsR := "traefik.http.routers." + svc + "-https."
		l[httpsR+"rule"] = hostRule(public)
		l[httpsR+"entrypoints"] = c.EntryHTTPS
		l[httpsR+"service"] = svc
		l[httpsR+"tls"] = "true"
		l[httpsR+"tls.certresolver"] = c.CertResolver
	}
	return l
}

// svcRootCaps: what an image starting as root needs to drop to its own user (Apache, nginx inside an application image).
var svcRootCaps = append([]string{}, rootCaps...)

// svcCapArgs: every container may bind a port below 1024 inside its own network (NET_BIND_SERVICE). An image that
// runs as a plain user gets it through file capabilities only (apache2 with cap_net_bind_service=ep in the GLPI image):
// without it in the bounding set, exec of such a binary fails with « Operation not permitted ». Nothing else for them.
func svcCapArgs(rootUser bool) []string {
	args := []string{"--cap-drop", "ALL", "--cap-add", "NET_BIND_SERVICE"}
	if rootUser {
		for _, c := range svcRootCaps {
			args = append(args, "--cap-add", c)
		}
	}
	return append(args, "--security-opt", "no-new-privileges")
}

// svcRunArgs: `docker run` of one container of a service. No published port, no host path, no privilege.
func svcRunArgs(c EngineConfig, slug string, k svcContainer, envFile, labelFile string, rootUser bool) []string {
	args := []string{"run", "-d", "--name", svcContainerName(slug, k.Name), "--label-file", labelFile, "--env-file", envFile,
		"--restart", "unless-stopped", "--stop-timeout", "30",
		"--log-opt", "max-size=10m", "--log-opt", "max-file=3",
		"--network", svcNetwork(slug), "--network-alias", k.Name}
	args = append(args, dnsArgs(c.DNS)...)
	for _, v := range k.Volumes {
		args = append(args, "--mount", "type=volume,src="+svcVolumeName(slug, v.Name)+",dst="+v.Path)
	}
	args = append(args, limitArgs(k.CPU, k.MemoryMb, 1024)...)
	args = append(args, svcCapArgs(rootUser)...)
	args = append(args, k.Image)
	return append(args, k.Command...)
}

func (a *Agent) svcDir(slug string) string {
	d := filepath.Join(a.cfg.DataDir, "services", slug)
	_ = os.MkdirAll(d, 0o700)
	_ = os.Chmod(d, 0o700)
	return d
}

// svcOwned: the container exists and was created by Navirack for this service.
func (a *Agent) svcOwned(name, slug string) (exists, owned bool, status string) {
	st, err := a.inspectLabelled(name, labelManaged, labelSvc)
	if err != nil || !st.Exists {
		return false, false, ""
	}
	return true, st.Managed && st.Env == slug, st.Status
}

func (a *Agent) svcEnsureNetwork(slug string) error {
	n := svcNetwork(slug)
	if r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"network", "inspect", "-f", "{{.Name}}", n}, Timeout: 20 * time.Second}); err == nil && r.ExitCode == 0 {
		if a.labelValue("network", n, labelSvc) != slug {
			return fmt.Errorf("isolation: network %s was not created by Navirack for this service", n)
		}
		return nil
	}
	_, err := a.must(Cmd{Name: "docker", Args: []string{"network", "create", "--label", labelManaged + "=true", "--label", labelSvc + "=" + slug, n}, Timeout: 30 * time.Second})
	return err
}

func (a *Agent) svcEnsureVolume(slug, vol string) error {
	n := svcVolumeName(slug, vol)
	if r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"volume", "inspect", "-f", "{{.Name}}", n}, Timeout: 20 * time.Second}); err == nil && r.ExitCode == 0 {
		if a.labelValue("volume", n, labelSvc) != slug {
			return fmt.Errorf("isolation: volume %s was not created by Navirack for this service", n)
		}
		return nil
	}
	_, err := a.must(Cmd{Name: "docker", Args: []string{"volume", "create", "--label", labelManaged + "=true", "--label", labelSvc + "=" + slug, n}, Timeout: 30 * time.Second})
	return err
}

// svcConnect joins (or leaves) a site's private network. The network must be the one Navirack created for that site.
func (a *Agent) svcConnect(slug string, x svcConnection, connect bool) error {
	net := privateNetwork(x.EnvSlug)
	if connect && a.labelValue("network", net, labelEnv) != x.EnvSlug {
		return fmt.Errorf("the site %s has no private network yet: deploy it once first", x.EnvSlug)
	}
	name := svcContainerName(slug, x.Container)
	if exists, owned, _ := a.svcOwned(name, slug); !exists || !owned {
		return fmt.Errorf("container %s of the service not found", x.Container)
	}
	if !connect {
		r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"network", "disconnect", net, name}, Timeout: 30 * time.Second})
		if err != nil {
			return err
		}
		if r.ExitCode != 0 && !strings.Contains(string(r.Stderr), "is not connected") && !strings.Contains(string(r.Stderr), "not found") {
			return fmt.Errorf("docker network disconnect: %s", strings.TrimSpace(string(r.Stderr)))
		}
		return nil
	}
	r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"network", "connect", "--alias", x.Alias, net, name}, Timeout: 30 * time.Second})
	if err != nil {
		return err
	}
	if r.ExitCode != 0 && !strings.Contains(string(r.Stderr), "already exists") {
		return fmt.Errorf("docker network connect: %s", strings.TrimSpace(string(r.Stderr)))
	}
	return nil
}

// engineSvcApply creates or recreates every container of the service in the background (images pulled first, so
// that a failed download leaves the running version alone). Volumes are kept across applies.
func (a *Agent) engineSvcApply(slug string, s svcSpec) (deployResult, error) {
	if err := checkSvcSlug(slug); err != nil {
		return deployResult{}, err
	}
	c := a.ecfg()
	if err := s.validate(c); err != nil {
		return deployResult{}, err
	}
	for _, k := range s.Containers {
		if exists, owned, _ := a.svcOwned(svcContainerName(slug, k.Name), slug); exists && !owned {
			return deployResult{}, fmt.Errorf("isolation: container %s was not created by Navirack for this service", svcContainerName(slug, k.Name))
		}
	}
	id := newJobID()
	return a.startJob(slug, id, "", func(j *job) error {
		for _, k := range s.Containers {
			j.log("Téléchargement de l'image %s…", k.Image)
			lw := &lineWriter{j: j}
			res, err := a.run.Run(Cmd{Name: "docker", Args: []string{"pull", k.Image}, Stdout: lw, Stderr: lw, Timeout: 30 * time.Minute, Background: true, Cancel: j.cancel})
			lw.Flush()
			if err != nil {
				return err
			}
			if j.cancelled() {
				return nil
			}
			if res.ExitCode != 0 {
				return fmt.Errorf("impossible de télécharger %s (code %d)", k.Image, res.ExitCode)
			}
			if err := a.refuseRoutingLabels("", k.Image); err != nil {
				return err
			}
		}
		if err := a.svcEnsureNetwork(slug); err != nil {
			return err
		}
		dir := a.svcDir(slug)
		for _, k := range s.Containers {
			for _, v := range k.Volumes {
				if err := a.svcEnsureVolume(slug, v.Name); err != nil {
					return err
				}
			}
			name := svcContainerName(slug, k.Name)
			if exists, owned, _ := a.svcOwned(name, slug); exists && owned {
				if _, err := a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", name}, Timeout: 2 * time.Minute}); err != nil {
					return err
				}
			}
			envFile := filepath.Join(dir, k.Name+".env")
			labelFile := filepath.Join(dir, k.Name+".labels")
			if err := writePrivate(envFile, keyValueFile(k.Env)); err != nil {
				return err
			}
			if err := writePrivate(labelFile, keyValueFile(svcLabels(c, slug, k, s.Web))); err != nil {
				return err
			}
			j.log("Démarrage du conteneur %s…", k.Name)
			if _, err := a.must(Cmd{Name: "docker", Args: svcRunArgs(a.ecfg(), slug, k, envFile, labelFile, a.imageRunsAsRoot(k.Image)), Timeout: 5 * time.Minute, Background: true}); err != nil {
				return err
			}
			if s.Web != nil && s.Web.Container == k.Name && len(s.Web.Domains) > 0 && c.ProxyMode != "none" {
				if err := a.ensureNetwork(c.routerNetwork(), "", true); err != nil {
					return err
				}
				if _, err := a.must(Cmd{Name: "docker", Args: []string{"network", "connect", c.routerNetwork(), name}, Timeout: 30 * time.Second}); err != nil {
					return err
				}
			}
		}
		for _, x := range s.Connections {
			if err := a.svcConnect(slug, x, true); err != nil {
				j.log("Connexion au site %s impossible : %v", x.EnvSlug, err)
			} else {
				j.log("Connecté au site %s sous le nom %s.", x.EnvSlug, x.Alias)
			}
		}
		return a.svcWaitRunning(j, slug, s)
	}), nil
}

// svcWaitRunning: every container must be running and not restarting in a loop; otherwise the job fails with its last log lines.
func (a *Agent) svcWaitRunning(j *job, slug string, s svcSpec) error {
	e := a.engine()
	deadline := time.Now().Add(90 * time.Second)
	stable := 0
	for {
		bad := ""
		for _, k := range s.Containers {
			st, err := a.inspectLabelled(svcContainerName(slug, k.Name), labelManaged, labelSvc)
			if err != nil {
				return err
			}
			if st.Status != "running" || st.Restarts > 2 {
				bad = k.Name
				break
			}
		}
		if bad == "" {
			stable++
			if stable >= 3 {
				j.log("Service en marche.")
				return nil
			}
		} else {
			stable = 0
		}
		if time.Now().After(deadline) {
			if bad != "" {
				if out, err := a.run.Run(Cmd{Name: "docker", Args: []string{"logs", "--tail", "30", svcContainerName(slug, bad)}, Timeout: 20 * time.Second}); err == nil {
					for _, l := range strings.Split(strings.TrimSpace(string(out.Stdout)+string(out.Stderr)), "\n") {
						j.log("  %s", l)
					}
				}
				return fmt.Errorf("le conteneur %s ne reste pas en marche", bad)
			}
			return nil
		}
		if j.cancelled() {
			return nil
		}
		e.sleep(3 * time.Second)
	}
}

// svcContainers lists the containers of a service (label filters only): name -> container name.
func (a *Agent) svcContainers(slug string) []string {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "-a", "--filter", "label=" + labelManaged + "=true", "--filter", "label=" + labelSvc + "=" + slug,
		"--format", "{{.Names}}"}, Timeout: 20 * time.Second})
	if err != nil {
		return nil
	}
	names := strings.Fields(string(out))
	sort.Strings(names)
	return names
}

// engineSvcAction: start, stop, restart, remove (containers only, data kept) or purge (containers, volumes, network).
func (a *Agent) engineSvcAction(slug, action string) error {
	if err := checkSvcSlug(slug); err != nil {
		return err
	}
	names := a.svcContainers(slug)
	switch action {
	case "start":
		for _, n := range names {
			if _, err := a.must(Cmd{Name: "docker", Args: []string{"start", n}, Timeout: 2 * time.Minute}); err != nil {
				return err
			}
		}
		return nil
	case "stop":
		for i := len(names) - 1; i >= 0; i-- {
			if _, err := a.must(Cmd{Name: "docker", Args: []string{"stop", "-t", "30", names[i]}, Timeout: 2 * time.Minute}); err != nil {
				return err
			}
		}
		return nil
	case "restart":
		for _, n := range names {
			if _, err := a.must(Cmd{Name: "docker", Args: []string{"restart", "-t", "30", n}, Timeout: 2 * time.Minute}); err != nil {
				return err
			}
		}
		return nil
	case "remove", "purge":
		for _, n := range names {
			if _, err := a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", n}, Timeout: 2 * time.Minute}); err != nil {
				return err
			}
		}
		if action == "purge" {
			if out, err := a.must(Cmd{Name: "docker", Args: []string{"volume", "ls", "-q", "--filter", "label=" + labelSvc + "=" + slug}, Timeout: 30 * time.Second}); err == nil {
				for _, v := range strings.Fields(string(out)) {
					if a.labelOf("volume", v) == "true" {
						_, _ = a.must(Cmd{Name: "docker", Args: []string{"volume", "rm", v}, Timeout: time.Minute})
					}
				}
			}
			if a.labelValue("network", svcNetwork(slug), labelSvc) == slug {
				_, _ = a.must(Cmd{Name: "docker", Args: []string{"network", "rm", svcNetwork(slug)}, Timeout: time.Minute})
			}
			return os.RemoveAll(filepath.Join(a.cfg.DataDir, "services", slug))
		}
		return nil
	}
	return fmt.Errorf("unknown action %q", action)
}

type svcContainerStatus struct {
	Name     string `json:"name"`
	State    string `json:"state"` // running, exited, restarting, created, paused, dead
	Restarts int    `json:"restarts"`
}

func (a *Agent) engineSvcStatus(slug string) ([]svcContainerStatus, error) {
	if err := checkSvcSlug(slug); err != nil {
		return nil, err
	}
	out := []svcContainerStatus{}
	prefix := "naviracksvc-" + slug + "-"
	for _, n := range a.svcContainers(slug) {
		st, err := a.inspectLabelled(n, labelManaged, labelSvc)
		if err != nil || !st.Exists || !st.Managed || st.Env != slug {
			continue
		}
		out = append(out, svcContainerStatus{Name: strings.TrimPrefix(n, prefix), State: st.Status, Restarts: st.Restarts})
	}
	return out, nil
}

// engineSvcLogs: last lines of one container of the service (stdout and stderr).
func (a *Agent) engineSvcLogs(slug, container string, lines int) (string, error) {
	if err := checkSvcSlug(slug); err != nil {
		return "", err
	}
	if !svcNameRe.MatchString(container) {
		return "", errors.New("invalid container name")
	}
	if lines <= 0 || lines > 1000 {
		lines = 200
	}
	name := svcContainerName(slug, container)
	if exists, owned, _ := a.svcOwned(name, slug); !exists || !owned {
		return "", fmt.Errorf("container %s of the service not found", container)
	}
	r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"logs", "--tail", strconv.Itoa(lines), "--timestamps", name}, Timeout: 30 * time.Second})
	if err != nil {
		return "", err
	}
	s := string(r.Stdout) + string(r.Stderr)
	if len(s) > 512<<10 {
		s = s[len(s)-512<<10:]
	}
	return s, nil
}

// engineSvcConnect: one private connection added or removed at once (the next apply keeps the panel's list).
func (a *Agent) engineSvcConnect(slug string, x svcConnection, connect bool) error {
	if err := checkSvcSlug(slug); err != nil {
		return err
	}
	if err := checkSlug(x.EnvSlug); err != nil {
		return err
	}
	if !svcNameRe.MatchString(x.Container) || !svcAliasRe.MatchString(x.Alias) {
		return errors.New("invalid connection")
	}
	return a.svcConnect(slug, x, connect)
}
