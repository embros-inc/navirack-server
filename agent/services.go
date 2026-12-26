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
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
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
	// Only downloads the images: a service brought from another server then opens without waiting for them.
	PullOnly    bool `json:"pullOnly"`
	LocalImages bool `json:"localImages"` // an image already here is used as it is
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
	blankComposeLabels(l)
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

// svcEarlyChecks: an image that checks itself often does it once a minute, and the proxy sends nobody to it before the
// first success. While it starts, Docker checks every two seconds instead. An image without a check of its own is not
// affected. Docker 25 or newer: an older one waits for the first check of the image.
func (a *Agent) svcEarlyChecks() []string {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"version", "-f", "{{.Server.Version}}"}, Timeout: 20 * time.Second})
	if err != nil {
		return nil
	}
	major, _, _ := strings.Cut(strings.TrimSpace(string(out)), ".")
	if n, _ := strconv.Atoi(major); n < 25 {
		return nil
	}
	return []string{"--health-start-period", "5m", "--health-start-interval", "2s"}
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
	args := []string{"network", "create", "--label", labelManaged + "=true", "--label", labelSvc + "=" + slug}
	if s := a.svcSubnet(); s != "" {
		args = append(args, "--subnet", s)
	}
	_, err := a.must(Cmd{Name: "docker", Args: append(args, n), Timeout: 30 * time.Second})
	return err
}

// svcSubnet picks a small free range (14 addresses) for the network of a service. Docker's own choice takes a large one
// out of about thirty for the whole server, which the sites need. "": nothing free there, Docker chooses.
// AGENT_SVC_NETWORKS changes the range they are taken from.
func (a *Agent) svcSubnet() string {
	pool, err := netip.ParsePrefix(os.Getenv("AGENT_SVC_NETWORKS"))
	if err != nil || !pool.Addr().Is4() || pool.Bits() > 28 {
		pool = netip.MustParsePrefix("10.213.0.0/16")
	}
	var used []netip.Prefix
	ids, err := a.must(Cmd{Name: "docker", Args: []string{"network", "ls", "-q"}, Timeout: 20 * time.Second})
	if err != nil {
		return ""
	}
	if l := strings.Fields(string(ids)); len(l) > 0 {
		out, err := a.must(Cmd{Name: "docker", Args: append([]string{"network", "inspect", "-f", "{{range .IPAM.Config}}{{.Subnet}} {{end}}"}, l...), Timeout: 30 * time.Second})
		if err != nil {
			return ""
		}
		for _, f := range strings.Fields(string(out)) {
			if p, err := netip.ParsePrefix(f); err == nil {
				used = append(used, p)
			}
		}
	}
	routes, _ := os.ReadFile("/proc/net/route") // the server's own networks and VPNs
	return freeSubnet(pool, append(used, parseRoutes(string(routes))...))
}

// freeSubnet: the first /28 of the pool that touches none of the used ranges.
func freeSubnet(pool netip.Prefix, used []netip.Prefix) string {
	pool = pool.Masked()
	for ip := pool.Addr(); ip.IsValid() && pool.Contains(ip); {
		p := netip.PrefixFrom(ip, 28)
		free := true
		for _, u := range used {
			if u.Overlaps(p) {
				free = false
				break
			}
		}
		if free {
			return p.String()
		}
		for i := 0; i < 16; i++ {
			ip = ip.Next()
		}
	}
	return ""
}

// parseRoutes reads /proc/net/route (destination and mask in little-endian hexadecimal), without the default route.
func parseRoutes(s string) []netip.Prefix {
	var out []netip.Prefix
	for _, l := range strings.Split(s, "\n") {
		f := strings.Fields(l)
		if len(f) < 8 {
			continue
		}
		d, err1 := hex.DecodeString(f[1])
		m, err2 := hex.DecodeString(f[7])
		if err1 != nil || err2 != nil || len(d) != 4 || len(m) != 4 {
			continue
		}
		bits := 0
		for _, b := range m {
			for ; b != 0; b &= b - 1 {
				bits++
			}
		}
		if bits > 0 {
			out = append(out, netip.PrefixFrom(netip.AddrFrom4([4]byte{d[3], d[2], d[1], d[0]}), bits).Masked())
		}
	}
	return out
}

// svcImageVolumes: the data folders the image declares and the template does not name. Without a name, Docker would
// keep them in volumes nobody finds again after the next update.
func (a *Agent) svcImageVolumes(k *svcContainer) error {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"image", "inspect", "-f", "{{json .Config.Volumes}}", k.Image}, Timeout: 20 * time.Second})
	if err != nil {
		return err
	}
	var declared map[string]struct{}
	_ = json.Unmarshal(out, &declared)
	paths := []string{}
	for p := range declared {
		paths = append(paths, path.Clean(p))
	}
	sort.Strings(paths)
	for _, p := range paths {
		named := !strings.HasPrefix(p, "/") || p == "/" || strings.ContainsAny(p, ",:\x00\n")
		for _, v := range k.Volumes {
			named = named || v.Path == p
		}
		if !named {
			h := sha256.Sum256([]byte(k.Name + p))
			k.Volumes = append(k.Volumes, svcVolume{Name: "image-" + hex.EncodeToString(h[:6]), Path: p})
		}
	}
	return nil
}

// svcSettle cancels the installation under way, if any, and waits for its end: an action on containers it is still
// creating would leave some of them behind.
func (a *Agent) svcSettle(slug string) error {
	e := a.engine()
	busy := func() (l []*job) {
		e.mu.Lock()
		defer e.mu.Unlock()
		for _, j := range e.jobs {
			if j.Slug != slug {
				continue
			}
			if s := j.view().Status; s == "queued" || s == "running" {
				l = append(l, j)
			}
		}
		return l
	}
	for _, j := range busy() {
		j.cancelOnce.Do(func() { close(j.cancel) })
	}
	for i := 0; i < 600; i++ {
		if len(busy()) == 0 {
			return nil
		}
		time.Sleep(200 * time.Millisecond)
	}
	return errors.New("l'installation en cours ne s'arrête pas : réessayez dans une minute")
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
	if connect { // a site not deployed yet gets its network now: its first deployment finds it
		if err := a.ensureNetwork(net, x.EnvSlug, false); err != nil {
			return err
		}
		if a.labelValue("network", net, labelEnv) != x.EnvSlug {
			return fmt.Errorf("isolation: network %s was not created by Navirack for this site", net)
		}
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
	// Closed to its visitors meanwhile: an image already here is not asked for again, and nothing waits for the downloads of others.
	local, slot := map[string]bool{}, a.engine().svcSlot
	if s.LocalImages {
		for _, k := range s.Containers {
			r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"image", "inspect", "-f", "{{.Id}}", k.Image}, Timeout: 20 * time.Second})
			if err == nil && r.ExitCode == 0 {
				local[k.Image] = true
			}
		}
		if !slices.ContainsFunc(s.Containers, func(k svcContainer) bool { return !local[k.Image] }) {
			slot = make(chan struct{}, 1)
		}
	}
	id := newJobID()
	return a.startJobOn(slot, slug, id, "", func(j *job) error {
		for _, k := range s.Containers {
			if !local[k.Image] {
				if err := a.svcPull(j, k.Image); err != nil {
					return err
				}
			}
			if j.cancelled() {
				return nil
			}
			// The labels of an image are the container's too: the proxy would obey them (any domain, the panel's included).
			bad, err := a.reservedLabels(slug, k.Image)
			if err != nil {
				return err
			}
			if len(bad) > 0 {
				return fmt.Errorf("l'image %s utilise des étiquettes réservées au serveur (%s) : elle ne peut pas être installée ici", k.Image, strings.Join(bad, ", "))
			}
		}
		if s.PullOnly {
			return nil
		}
		if err := a.svcEnsureNetwork(slug); err != nil {
			return err
		}
		dir := a.svcDir(slug)
		for _, k := range s.Containers {
			if j.cancelled() {
				return nil
			}
			if err := a.svcImageVolumes(&k); err != nil {
				return err
			}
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
			if _, err := a.must(Cmd{Name: "docker", Args: append([]string{"run"}, append(a.svcEarlyChecks(), svcRunArgs(a.ecfg(), slug, k, envFile, labelFile, a.imageRunsAsRoot(k.Image))[1:]...)...), Timeout: 5 * time.Minute, Background: true}); err != nil {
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
		var unplugged error
		for _, x := range s.Connections {
			if err := a.svcConnect(slug, x, true); err != nil {
				unplugged = fmt.Errorf("connexion au site %s impossible : %v", x.EnvSlug, err)
				j.log("%v", unplugged)
			} else {
				j.log("Connecté au site %s sous le nom %s.", x.EnvSlug, x.Alias)
			}
		}
		if err := a.svcWaitRunning(j, slug, s); err != nil {
			return err
		}
		return unplugged // said, or the site would wait for a service it cannot reach
	}), nil
}

// svcPull downloads an image. Nothing is said of a download that was cancelled.
func (a *Agent) svcPull(j *job, image string) error {
	j.log("Téléchargement de l'image %s…", image)
	lw := &lineWriter{j: j}
	res, err := a.run.Run(Cmd{Name: "docker", Args: []string{"pull", image}, Stdout: lw, Stderr: lw, Timeout: 30 * time.Minute, Background: true, Cancel: j.cancel})
	lw.Flush()
	if err == nil && res.ExitCode != 0 && !j.cancelled() {
		err = fmt.Errorf("impossible de télécharger %s (code %d)", image, res.ExitCode)
	}
	return err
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
func (a *Agent) svcContainers(slug string) ([]string, error) {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "-a", "--filter", "label=" + labelManaged + "=true", "--filter", "label=" + labelSvc + "=" + slug,
		"--format", "{{.Names}}"}, Timeout: 20 * time.Second})
	if err != nil {
		return nil, err
	}
	names := strings.Fields(string(out))
	sort.Strings(names)
	return names, nil
}

// engineSvcAction: start, stop, restart, remove (containers only, data kept) or purge (containers, volumes, network).
func (a *Agent) engineSvcAction(slug, action string) error {
	if err := checkSvcSlug(slug); err != nil {
		return err
	}
	if action != "start" {
		if err := a.svcSettle(slug); err != nil {
			return err
		}
	}
	names, err := a.svcContainers(slug)
	if err != nil {
		return err
	}
	if len(names) == 0 && (action == "start" || action == "restart") {
		return errors.New("le service n'a plus de conteneur : redéployez-le")
	}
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
	case "remove", "hold", "purge": // hold: the images stay too, the service is expected back
		images := map[string]bool{}
		for _, n := range names {
			if r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"inspect", "-f", "{{.Config.Image}}", n}, Timeout: 20 * time.Second}); err == nil && r.ExitCode == 0 {
				images[strings.TrimSpace(string(r.Stdout))] = true
			}
			if _, err := a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", "-v", n}, Timeout: 2 * time.Minute}); err != nil {
				return err
			}
		}
		for i := range images { // kept by Docker when something else still uses it
			if i != "" && action != "hold" {
				_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"image", "rm", i}, Timeout: 2 * time.Minute})
			}
		}
		if action == "purge" {
			// Whatever stays is an error: the panel then keeps the service, and its removal can be tried again.
			mine := []string{"--filter", "label=" + labelManaged + "=true", "--filter", "label=" + labelSvc + "=" + slug}
			for _, kind := range []string{"volume", "network"} {
				out, err := a.must(Cmd{Name: "docker", Args: append([]string{kind, "ls", "-q"}, mine...), Timeout: 30 * time.Second})
				if err != nil {
					return err
				}
				for _, v := range strings.Fields(string(out)) {
					if _, err := a.must(Cmd{Name: "docker", Args: []string{kind, "rm", v}, Timeout: time.Minute}); err != nil {
						return err
					}
				}
			}
			_ = os.RemoveAll(a.engineDir(slug)) // the installation logs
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
	Health   string `json:"health,omitempty"` // the proxy sends nobody to a container before it is healthy
}

func (a *Agent) engineSvcStatus(slug string) ([]svcContainerStatus, error) {
	if err := checkSvcSlug(slug); err != nil {
		return nil, err
	}
	out := []svcContainerStatus{}
	prefix := "naviracksvc-" + slug + "-"
	names, err := a.svcContainers(slug)
	if err != nil {
		return nil, err
	}
	for _, n := range names {
		st, err := a.inspectLabelled(n, labelManaged, labelSvc)
		if err != nil || !st.Exists || !st.Managed || st.Env != slug {
			continue
		}
		out = append(out, svcContainerStatus{Name: strings.TrimPrefix(n, prefix), State: st.Status, Restarts: st.Restarts, Health: st.Health})
	}
	return out, nil
}

// engineSvcDisk: megabytes held by the service: its volumes, its images and what its containers wrote beside them.
func (a *Agent) engineSvcDisk(slug string) (float64, error) {
	if err := checkSvcSlug(slug); err != nil {
		return 0, err
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"volume", "ls", "-q", "--filter", "label=" + labelSvc + "=" + slug}, Timeout: 30 * time.Second})
	if err != nil {
		return 0, err
	}
	total := 0.0
	for _, v := range strings.Fields(string(out)) {
		p, err := a.must(Cmd{Name: "docker", Args: []string{"volume", "inspect", "-f", "{{.Mountpoint}}", v}, Timeout: 20 * time.Second})
		mp := strings.TrimSpace(string(p))
		if err != nil || !strings.HasPrefix(mp, "/") {
			continue
		}
		if du, err := a.must(Cmd{Name: "du", Args: []string{"-sb", mp}, Timeout: 2 * time.Minute, Background: true}); err == nil {
			if f := strings.Fields(string(du)); len(f) > 0 {
				b, _ := strconv.ParseFloat(f[0], 64)
				total += b / 1048576
			}
		}
	}
	names, err := a.svcContainers(slug)
	if err != nil {
		return 0, err
	}
	for _, n := range names {
		if out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "-s", "-f", "{{.SizeRootFs}}", n}, Timeout: 2 * time.Minute, Background: true}); err == nil {
			b, _ := strconv.ParseFloat(strings.TrimSpace(string(out)), 64)
			total += b / 1048576
		}
	}
	return round1(total), nil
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
