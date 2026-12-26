package main

// Moving a server installed before the rename to Navirack. Its sites, its proxy and their shared network carry the
// product's former names: gsm-<slug> containers, gsm_net_<slug> networks, gsm_vol_<slug> and gsmdb_<kind>_<slug>
// volumes, gsm.* labels, the gsm-proxy container, the gsm-edge network, the gsmle/gsmcf certificate resolvers and the
// gsm-waf firewall middleware. This file is the only place that knows them.
//
// At start the agent moves everything to the current names, once, without losing anything:
//   1. proxy: navirack-edge network, shared MariaDB reachable on both networks, proxy files rewritten (certificate
//      resolvers renamed in the ACME storage too, so no certificate is requested again), proxy recreated as
//      navirack-proxy on both networks (a few seconds without proxy);
//   2. each site in turn: its databases and its files copied into volumes under the new names (copy checked: same
//      number of entries, same size), containers recreated under the new names, then the site must answer before
//      its routes switch to it. On any failure the new containers are removed and the former ones started again,
//      untouched. The former containers, network and volumes are removed only once the new site answers;
//   3. once no former site is left: the proxy stops accepting the former labels and the gsm-edge network goes.
// A call of the panel about a site that has not moved yet moves it first (ensureMigrated).

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Labels of a terminal or SFTP session container (created by the panel) and the shared firewall middleware.
const (
	labelSession  = "navirack.session-user"
	wafMiddleware = "navirack-waf@file"
)

type labelSet struct{ managed, env, role, session string }

// Former names.
const (
	legacyName          = "gsm"
	legacyEdgeNetwork   = legacyName + "-edge"
	legacyProxy         = legacyName + "-proxy"
	legacyWafMiddleware = legacyName + "-waf@file"
	legacyWafFile       = legacyName + "-waf.yaml"
)

var legacyLabels = labelSet{managed: legacyName + ".managed", env: legacyName + ".env", role: legacyName + ".role", session: legacyName + ".session-user"}

// legacyResolvers: former certificate resolver → current one (traefik.yml, ACME storage, route files).
var legacyResolvers = [][2]string{{legacyName + "le", "navirackle"}, {legacyName + "cf", "navirackcf"}}

func legacyContainer(slug string) string         { return legacyName + "-" + slug }
func legacyNetwork(slug string) string           { return legacyName + "_net_" + slug }
func legacyDbContainer(slug, kind string) string { return legacyName + "db-" + kind + "-" + slug }
func legacyDbVolume(slug, kind string) string    { return legacyName + "db_" + kind + "_" + slug }
func legacySiteVolume(slug string) string        { return legacyName + "_vol_" + slug }
func legacyHomeVolume(slug string) string        { return legacyName + "_home_" + slug }
func homeVolume(slug string) string              { return "navirack_home_" + slug } // terminal sessions' home (panel)
func legacyConstraint() string                   { return "Label(`" + legacyLabels.managed + "`,`true`)" }
func currentConstraint() string                  { return "Label(`" + labelManaged + "`,`true`)" }
func transitionConstraint() string               { return currentConstraint() + " || " + legacyConstraint() }
func legacyMiddlewarePrefix(slug string) string  { return legacyName + "-" + slug + "-" }
func currentMiddlewarePrefix(slug string) string { return "navirack-" + slug + "-" }

// renameState: sites still under their former names, one lock per site, and the edge network once moved.
type renameState struct {
	mu       sync.Mutex
	pending  map[string]bool
	locks    map[string]*sync.Mutex
	edge     string // current edge network, once the former one has been replaced (agent.env still says gsm-edge)
	ready    bool   // proxy and shared network moved: sites can move
	listed   bool   // pending is known
	errs     map[string]string
	retagged map[string]bool // repositories whose site snapshots carry the current tag
	// rsync: whether rsync is on the host (copies in two passes, the second one short); cp otherwise.
	rsync func() bool
}

func (a *Agent) renames() *renameState {
	a.renameOnce.Do(func() {
		a.ren = &renameState{pending: map[string]bool{}, locks: map[string]*sync.Mutex{}, errs: map[string]string{}, retagged: map[string]bool{},
			rsync: func() bool { _, err := exec.LookPath("rsync"); return err == nil }}
	})
	return a.ren
}

// adoptLegacyEngine adjusts the engine settings while the server moves: the edge network once replaced, and the
// certificate resolvers under the names the proxy's static configuration still declares.
func (a *Agent) adoptLegacyEngine(c *EngineConfig) {
	r := a.renames()
	r.mu.Lock()
	edge := r.edge
	r.mu.Unlock()
	if edge != "" && c.EdgeNetwork == legacyEdgeNetwork {
		c.EdgeNetwork = edge
	}
	if c.ProxyMode != "navirack" {
		return
	}
	raw, err := os.ReadFile(filepath.Join(a.cfg.DataDir, "proxy", "traefik.yml"))
	if err != nil {
		return
	}
	static := string(raw)
	for _, p := range legacyResolvers {
		for _, v := range []*string{&c.CertResolver, &c.WildcardResolver} {
			declared := func(n string) bool { return strings.Contains(static, "\n  "+n+":") }
			switch {
			case *v == p[1] && !declared(p[1]) && declared(p[0]):
				*v = p[0]
			case *v == p[0] && !declared(p[0]) && declared(p[1]):
				*v = p[1]
			}
		}
	}
}

// startRename lists the sites still under their former names (before the first call is served), then moves the
// server in the background.
func (a *Agent) startRename() {
	if err := a.listLegacy(); err != nil {
		log.Printf("rename: cannot list the sites under their former names yet: %v", err)
		go a.renameLoop()
		return
	}
	r := a.renames()
	r.mu.Lock()
	n := len(r.pending)
	r.mu.Unlock()
	if n > 0 || a.legacyProxyLeft() {
		go a.renameLoop()
	}
}

// listLegacy records the sites still under their former names (once).
func (a *Agent) listLegacy() error {
	r := a.renames()
	r.mu.Lock()
	listed := r.listed
	r.mu.Unlock()
	if listed {
		return nil
	}
	slugs, err := a.legacySites()
	if err != nil {
		return err
	}
	r.mu.Lock()
	for _, s := range slugs {
		r.pending[s] = true
	}
	r.listed = true
	r.mu.Unlock()
	return nil
}

func (a *Agent) renameLoop() {
	wait := time.Minute
	for {
		if err := a.renameAll(); err == nil {
			return
		} else {
			log.Printf("rename: %v (next attempt in %s)", err, wait)
		}
		a.engine().sleep(wait)
		if wait < 30*time.Minute {
			wait *= 2
		}
	}
}

// renameAll runs the three steps; nil once nothing is left under the former names.
func (a *Agent) renameAll() error {
	if err := a.listLegacy(); err != nil {
		return err
	}
	if err := a.legacyProxyToCurrent(); err != nil {
		a.writeRenameStatus()
		return fmt.Errorf("proxy: %w", err)
	}
	r := a.renames()
	r.mu.Lock()
	r.ready = true
	var slugs []string
	for s := range r.pending {
		slugs = append(slugs, s)
	}
	r.mu.Unlock()
	failed := 0
	for _, s := range slugs {
		if err := a.ensureMigrated(s); err != nil {
			failed++
		}
	}
	a.writeRenameStatus()
	if failed > 0 {
		return fmt.Errorf("%d site(s) not moved yet", failed)
	}
	if err := a.legacyFinish(); err != nil {
		return err
	}
	a.writeRenameStatus()
	return nil
}

// writeRenameStatus: engine/rename-status.json, read by "navirack status" and "navirack rollback".
func (a *Agent) writeRenameStatus() {
	r := a.renames()
	r.mu.Lock()
	st := struct {
		Pending []string          `json:"pending"`
		Errors  map[string]string `json:"errors"`
		At      string            `json:"at"`
	}{Pending: []string{}, Errors: r.errs, At: time.Now().UTC().Format(time.RFC3339)}
	for s := range r.pending {
		st.Pending = append(st.Pending, s)
	}
	b, _ := json.Marshal(st)
	r.mu.Unlock()
	_ = os.MkdirAll(filepath.Join(a.cfg.DataDir, "engine"), 0o700)
	_ = writePrivate(filepath.Join(a.cfg.DataDir, "engine", "rename-status.json"), b)
}

// legacySites: slugs of the site and database containers still carrying the former labels.
func (a *Agent) legacySites() ([]string, error) {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"ps", "-a", "--filter", "label=" + legacyLabels.managed + "=true",
		"--format", `{{.Label "` + legacyLabels.env + `"}}` + "\t" + `{{.Label "` + legacyLabels.role + `"}}`}, Timeout: 30 * time.Second})
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	var slugs []string
	sc := bufio.NewScanner(strings.NewReader(string(out)))
	for sc.Scan() {
		f := strings.Split(strings.TrimSpace(sc.Text()), "\t")
		if len(f) < 2 || (f[1] != "site" && f[1] != "db") || checkSlug(f[0]) != nil || seen[f[0]] {
			continue
		}
		seen[f[0]] = true
		slugs = append(slugs, f[0])
	}
	return slugs, nil
}

// legacyProxyLeft: the proxy or the shared network still under its former name.
func (a *Agent) legacyProxyLeft() bool {
	if a.exists("network", legacyEdgeNetwork) || a.exists("container", legacyProxy) {
		return true
	}
	raw, err := os.ReadFile(filepath.Join(a.cfg.DataDir, "proxy", "traefik.yml"))
	return err == nil && strings.Contains(string(raw), legacyConstraint())
}

func (a *Agent) exists(kind, name string) bool {
	field := "{{.Name}}"
	if kind == "image" {
		field = "{{.Id}}"
	}
	r, err := a.run.Run(Cmd{Name: "docker", Args: []string{kind, "inspect", "-f", field, name}, Timeout: 20 * time.Second})
	return err == nil && r.ExitCode == 0
}

// ensureMigrated moves a site still under its former names before any call about it. Refused while the proxy has
// not moved (the site would not be reachable under its new network).
func (a *Agent) ensureMigrated(slug string) error {
	if slug == "" {
		return nil
	}
	if err := a.listLegacy(); err != nil {
		return fmt.Errorf("Docker does not answer: %w", err)
	}
	r := a.renames()
	r.mu.Lock()
	if !r.pending[slug] {
		r.mu.Unlock()
		return nil
	}
	ready := r.ready
	l := r.locks[slug]
	if l == nil {
		l = &sync.Mutex{}
		r.locks[slug] = l
	}
	r.mu.Unlock()
	if !ready {
		return fmt.Errorf("site %s: its containers still carry the product's former names and move once the proxy has moved (see the agent's log)", slug)
	}
	l.Lock()
	defer l.Unlock()
	r.mu.Lock()
	still := r.pending[slug]
	r.mu.Unlock()
	if !still {
		return nil
	}
	err := a.migrateSite(slug)
	r.mu.Lock()
	if err == nil {
		delete(r.pending, slug)
		delete(r.errs, slug)
	} else {
		r.errs[slug] = err.Error()
	}
	r.mu.Unlock()
	if err != nil {
		log.Printf("rename: site %s not moved, it keeps running under its former names: %v", slug, err)
		return fmt.Errorf("site %s not moved to its new names yet: %w", slug, err)
	}
	log.Printf("rename: site %s moved to its new names", slug)
	return nil
}

// ---------------------------------------------------------------------------------------------
// Step 1: proxy and shared network.

func (a *Agent) legacyProxyToCurrent() error {
	c := a.cfg.Engine.withDefaults()
	r := a.renames()
	r.mu.Lock()
	moved := r.ready
	r.mu.Unlock()
	if moved {
		return nil
	}
	edge := c.EdgeNetwork
	if edge == legacyEdgeNetwork {
		edge = "navirack-edge"
	}
	if err := a.ensureNetwork(edge, "", false); err != nil {
		return err
	}
	legacyEdge := a.exists("network", legacyEdgeNetwork)
	// The shared MariaDB answers as "mariadb" on both networks while the sites move.
	if a.cfg.MariaDB != "" && a.exists("container", a.cfg.MariaDB) {
		for _, n := range []string{edge, legacyEdgeNetwork} {
			if n == legacyEdgeNetwork && !legacyEdge {
				continue
			}
			a.connect(n, a.cfg.MariaDB, "mariadb")
		}
	}
	if c.ProxyMode == "coolify" {
		if err := copyLegacyWaf(coolifyDynamic()); err != nil {
			return err
		}
	}
	if c.ProxyMode == "navirack" {
		if err := a.legacyProxyFiles(edge); err != nil {
			return err
		}
		if err := a.recreateLegacyProxy(edge, legacyEdge); err != nil {
			return err
		}
	}
	if c.EdgeNetwork == legacyEdgeNetwork {
		if err := a.setAgentEnv("AGENT_EDGE_NETWORK", legacyEdgeNetwork, edge); err != nil {
			return err
		}
		r.mu.Lock()
		r.edge = edge
		r.mu.Unlock()
	}
	return nil
}

// connect joins a container to a network (with an alias), nothing done when it is already there.
func (a *Agent) connect(network, container, alias string) {
	args := []string{"network", "connect"}
	if alias != "" {
		args = append(args, "--alias", alias)
	}
	_, _ = a.run.Run(Cmd{Name: "docker", Args: append(args, network, container), Timeout: 30 * time.Second})
}

// legacyProxyFiles rewrites the proxy's files to the current names, keeping what the sites still running under the
// former names need: the former label in the docker provider's constraint, the former firewall middleware.
func (a *Agent) legacyProxyFiles(edge string) error {
	dir := filepath.Join(a.cfg.DataDir, "proxy")
	static := filepath.Join(dir, "traefik.yml")
	if err := rewriteFile(static, func(s string) string {
		if !strings.Contains(s, currentConstraint()) {
			s = strings.ReplaceAll(s, legacyConstraint(), transitionConstraint())
		}
		s = strings.ReplaceAll(s, "network: "+legacyEdgeNetwork+"\n", "network: "+edge+"\n")
		s = strings.ReplaceAll(s, "Static configuration of "+legacyProxy, "Static configuration of navirack-proxy")
		for _, p := range legacyResolvers {
			s = strings.ReplaceAll(s, "\n  "+p[0]+":\n", "\n  "+p[1]+":\n")
		}
		return s
	}); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	// ACME storage: the certificates already issued stay under the renamed resolver (no new request).
	acme, _ := filepath.Glob(filepath.Join(dir, "acme", "*.json"))
	for _, f := range acme {
		if err := rewriteFile(f, func(s string) string {
			for _, p := range legacyResolvers {
				s = strings.ReplaceAll(s, `"`+p[0]+`":`, `"`+p[1]+`":`)
			}
			return s
		}); err != nil {
			return err
		}
	}
	dyn := filepath.Join(dir, "dynamic")
	if err := copyLegacyWaf(dyn); err != nil {
		return err
	}
	routes, _ := filepath.Glob(filepath.Join(dyn, "*.y*ml"))
	for _, f := range routes {
		if filepath.Base(f) == legacyWafFile {
			continue
		}
		if err := rewriteFile(f, func(s string) string {
			for _, p := range legacyResolvers {
				s = strings.ReplaceAll(s, "certResolver: "+p[0]+"\n", "certResolver: "+p[1]+"\n")
				s = strings.ReplaceAll(s, `"certResolver": "`+p[0]+`"`, `"certResolver": "`+p[1]+`"`)
			}
			return strings.ReplaceAll(s, legacyWafMiddleware, wafMiddleware)
		}); err != nil {
			return err
		}
	}
	return rewriteFile(filepath.Join(dir, "run.sh"), func(s string) string {
		return strings.NewReplacer(
			legacyProxy, "navirack-proxy",
			legacyLabels.managed+"=", labelManaged+"=",
			legacyLabels.role+"=", labelRole+"=",
			`"`+legacyLabels.role+`"`, `"`+labelRole+`"`,
			"managed-by="+legacyName+" ", "managed-by=navirack ",
			`"`+legacyEdgeNetwork+`"`, `"`+edge+`"`,
			" "+legacyEdgeNetwork+" ", " "+edge+" ",
		).Replace(s)
	})
}

// copyLegacyWaf: the shared firewall middleware under its new name next to the former one (still used by the sites
// that have not moved).
func copyLegacyWaf(dyn string) error {
	raw, err := os.ReadFile(filepath.Join(dyn, legacyWafFile))
	if err != nil {
		return nil
	}
	waf := wafFailsOpen(strings.ReplaceAll(string(raw), legacyName+"-waf:", "navirack-waf:"))
	return writeLike(filepath.Join(dyn, "navirack-waf.yaml"), filepath.Join(dyn, legacyWafFile), waf)
}

// coolifyDynamic: Coolify's dynamic proxy configuration, where "navirack waf-setup" writes the firewall in
// interconnection mode.
func coolifyDynamic() string { return env("AGENT_COOLIFY_DYNAMIC", "/data/coolify/proxy/dynamic") }

// recreateLegacyProxy replaces gsm-proxy by navirack-proxy (run.sh already rewritten), joined to the former network
// too while sites still use it. If the new proxy does not start, the former one is started again.
func (a *Agent) recreateLegacyProxy(edge string, legacyEdge bool) error {
	runSh := filepath.Join(a.cfg.DataDir, "proxy", "run.sh")
	if st, _ := a.inspectLabelled(legacyProxy, legacyLabels.managed, legacyLabels.role); st.Exists {
		if st.Managed && st.Env == "proxy" {
			_, _ = a.must(Cmd{Name: "docker", Args: []string{"stop", "-t", "10", legacyProxy}, Timeout: time.Minute})
			if _, err := a.must(Cmd{Name: "sh", Args: []string{runSh}, Timeout: 5 * time.Minute}); err != nil {
				_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"rm", "-f", "navirack-proxy"}, Timeout: time.Minute})
				_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"start", legacyProxy}, Timeout: time.Minute})
				return fmt.Errorf("navirack-proxy does not start, %s started again: %w", legacyProxy, err)
			}
			_, _ = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", legacyProxy}, Timeout: time.Minute})
		}
	}
	if legacyEdge && a.exists("container", "navirack-proxy") {
		a.connect(legacyEdgeNetwork, "navirack-proxy", "")
	}
	if a.exists("container", "navirack-proxy") {
		a.connect(edge, "navirack-proxy", "")
	}
	return nil
}

// setAgentEnv replaces KEY=from by KEY=to in agent.env (read again at the agent's next start).
func (a *Agent) setAgentEnv(key, from, to string) error {
	err := rewriteFile(filepath.Join(a.cfg.DataDir, "agent.env"), func(s string) string {
		return strings.ReplaceAll(s, key+"="+from+"\n", key+"="+to+"\n")
	})
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

func rewriteFile(file string, f func(string) string) error {
	raw, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	s := f(string(raw))
	if s == string(raw) {
		return nil
	}
	return writeLike(file, file, s)
}

// writeLike writes a file atomically with the mode of another one (0600 when unknown).
func writeLike(file, like, content string) error {
	mode := os.FileMode(0o600)
	if fi, err := os.Stat(like); err == nil {
		mode = fi.Mode().Perm()
	}
	tmp := file + ".tmp"
	if err := os.WriteFile(tmp, []byte(content), mode); err != nil {
		return err
	}
	_ = os.Chmod(tmp, mode)
	return os.Rename(tmp, file)
}

// ---------------------------------------------------------------------------------------------
// Step 2: one site.

func (a *Agent) migrateSite(slug string) error {
	c := a.ecfg()
	old := legacyContainer(slug)
	st, err := a.inspectLabelled(old, legacyLabels.managed, legacyLabels.env)
	if err != nil {
		return err
	}
	site := st.Exists && st.Managed && st.Env == slug
	if st.Exists && !site {
		return fmt.Errorf("isolation: container %s was not created by Navirack for %s, it is left untouched", old, slug)
	}
	var kinds []string
	for _, k := range []string{"postgresql", "redis"} {
		if d, _ := a.inspectLabelled(legacyDbContainer(slug, k), legacyLabels.managed, legacyLabels.env); d.Exists && d.Managed && d.Env == slug {
			kinds = append(kinds, k)
		}
	}
	if cur, _ := a.inspectContainer(containerName(slug)); cur.Exists {
		if !cur.Managed || cur.Env != slug {
			return fmt.Errorf("isolation: container %s exists and was not created by Navirack for %s", containerName(slug), slug)
		}
		if site {
			// A previous attempt got as far as the new site: only the former containers are left to remove.
			return a.removeLegacySite(slug, site, kinds)
		}
	}
	dir := a.engineDirMust(slug)
	var spec runSpec
	if site {
		raw, err := os.ReadFile(filepath.Join(dir, "spec.json"))
		if err != nil {
			return fmt.Errorf("settings of the site not found (%v): deploy it again from the panel", err)
		}
		if err := json.Unmarshal(raw, &spec); err != nil {
			return err
		}
	}
	var undo []func()
	rollback := func(err error) error {
		for i := len(undo) - 1; i >= 0; i-- {
			undo[i]()
		}
		return err
	}
	if err := a.ensureNetwork(privateNetwork(slug), slug, false); err != nil {
		return err
	}
	for _, n := range extraNetworks(c) {
		if err := a.ensureNetwork(n, "", n == c.CoolifyNetwork && c.ProxyMode == "coolify"); err != nil {
			return err
		}
	}
	// Site files: a first copy while the site still runs, so that the final one (site stopped) is short.
	volume := a.volumeName(slug)
	moveFiles := site && volume != legacySiteVolume(slug) && a.exists("volume", legacySiteVolume(slug))
	if moveFiles {
		if err := a.copyVolume(legacySiteVolume(slug), volume, slug, true); err != nil {
			return err
		}
	}
	// Databases: stopped, copied, started under their new names.
	for _, k := range kinds {
		oldDb := legacyDbContainer(slug, k)
		was, _ := a.inspectLabelled(oldDb, legacyLabels.managed, legacyLabels.env)
		mem := a.memoryMb(oldDb, 256)
		_, _ = a.must(Cmd{Name: "docker", Args: []string{"stop", "-t", "30", oldDb}, Timeout: 2 * time.Minute})
		undo = append(undo, func() {
			_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"rm", "-f", dbContainer(slug, k)}, Timeout: time.Minute})
			if was.Status == "running" {
				_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"start", oldDb}, Timeout: 2 * time.Minute})
			}
		})
		if err := a.copyVolume(legacyDbVolume(slug, k), dbVolume(slug, k), slug, false); err != nil {
			return rollback(err)
		}
		envFile := filepath.Join(dir, "db-"+k+".env")
		if _, err := os.Stat(envFile); err != nil {
			return rollback(fmt.Errorf("settings of the %s database not found: %v", k, err))
		}
		if _, err := a.must(Cmd{Name: "docker", Args: dbRunArgs(c, slug, k, mem, envFile), Timeout: 10 * time.Minute}); err != nil {
			return rollback(err)
		}
		if was.Status != "running" {
			_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"stop", dbContainer(slug, k)}, Timeout: 2 * time.Minute})
		}
	}
	// The site's variables name its databases by their container: the new names.
	envFile, labelFile := filepath.Join(dir, "env"), filepath.Join(dir, "labels")
	if raw, err := os.ReadFile(envFile); err == nil && len(kinds) > 0 {
		s := string(raw)
		for _, k := range kinds {
			s = strings.ReplaceAll(s, legacyDbContainer(slug, k), dbContainer(slug, k))
		}
		if s != string(raw) {
			if err := writePrivate(envFile, []byte(s)); err != nil {
				return rollback(err)
			}
			undo = append(undo, func() { _ = writePrivate(envFile, raw) })
		}
	}
	if site {
		spec.Middlewares = renameMiddlewares(slug, spec.Middlewares)
		if _, err := os.Stat(envFile); err != nil {
			if err := writePrivate(envFile, nil); err != nil {
				return rollback(err)
			}
		}
		if err := writePrivate(labelFile, keyValueFile(siteLabels(c, slug, spec))); err != nil {
			return rollback(err)
		}
		_, _ = a.must(Cmd{Name: "docker", Args: []string{"stop", "-t", "20", old}, Timeout: 2 * time.Minute})
		undo = append(undo, func() {
			if st.Status == "running" {
				_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"start", old}, Timeout: 2 * time.Minute})
			}
		})
		if moveFiles {
			if err := a.copyVolume(legacySiteVolume(slug), volume, slug, false); err != nil {
				return rollback(err)
			}
		}
		if a.exists("volume", legacyHomeVolume(slug)) {
			if err := a.copyVolume(legacyHomeVolume(slug), homeVolume(slug), slug, false); err != nil {
				return rollback(err)
			}
		}
		a.retagLegacyImages(slug)
		if strings.HasPrefix(spec.Image, legacyImageRepo) {
			spec.Image = imageRepo + strings.TrimPrefix(spec.Image, legacyImageRepo)
		}
		name := containerName(slug)
		if _, err := a.must(Cmd{Name: "docker", Args: siteCreateArgs(c, slug, name, spec.Image, volume, envFile, labelFile, spec, a.imageRunsAsRoot(spec.Image)), Timeout: 2 * time.Minute}); err != nil {
			return rollback(err)
		}
		undo = append(undo, func() { _, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"rm", "-f", name}, Timeout: time.Minute}) })
		for _, n := range extraNetworks(c) {
			if _, err := a.must(Cmd{Name: "docker", Args: []string{"network", "connect", n, name}, Timeout: 30 * time.Second}); err != nil {
				return rollback(err)
			}
		}
		if st.Status == "running" {
			if _, err := a.must(Cmd{Name: "docker", Args: []string{"start", name}, Timeout: 2 * time.Minute}); err != nil {
				return rollback(err)
			}
			j := &job{cancel: make(chan struct{})}
			if err := a.waitHealthy(j, name, c.EdgeNetwork, spec); err != nil {
				return rollback(err)
			}
		}
		e := a.engine()
		e.routesMu.Lock()
		if c.fileRoutes() {
			prev, perr := os.ReadFile(routeFile(c, slug))
			if err := a.writeRoutes(slug, spec); err != nil {
				e.routesMu.Unlock()
				return rollback(err)
			}
			if perr == nil {
				undo = append(undo, func() { _ = writePrivate(routeFile(c, slug), prev) })
			}
		}
		b, _ := json.Marshal(spec)
		err := writePrivate(filepath.Join(dir, "spec.json"), b)
		e.routesMu.Unlock()
		if err != nil {
			return rollback(err)
		}
	}
	return a.removeLegacySite(slug, site, kinds)
}

// renameMiddlewares: the site's own middlewares and the shared firewall under their new names.
func renameMiddlewares(slug string, m middlewares) middlewares {
	oldP, newP := legacyMiddlewarePrefix(slug), currentMiddlewarePrefix(slug)
	out := m
	out.Chain = nil
	for _, n := range m.Chain {
		switch {
		case n == legacyWafMiddleware:
			n = wafMiddleware
		case strings.HasPrefix(n, oldP):
			n = newP + strings.TrimPrefix(n, oldP)
		}
		out.Chain = append(out.Chain, n)
	}
	if m.Labels != nil {
		out.Labels = map[string]string{}
		for k, v := range m.Labels {
			k = strings.Replace(k, "traefik.http.middlewares."+oldP, "traefik.http.middlewares."+newP, 1)
			out.Labels[k] = v
		}
	}
	return out
}

// retagLegacyImages gives the site's images (the current one and those kept for rollbacks) their new repository
// name; the former name is removed with the former containers.
func (a *Agent) retagLegacyImages(slug string) {
	for _, img := range a.legacyImages(slug) {
		_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"tag", img, imageRepo + strings.TrimPrefix(img, legacyImageRepo)}, Timeout: time.Minute})
	}
}

func (a *Agent) legacyImages(slug string) []string {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"image", "ls", "--filter", "reference=" + legacyImageRepo + slug, "--format", "{{.Repository}}:{{.Tag}}"}, Timeout: 30 * time.Second})
	if err != nil {
		return nil
	}
	var imgs []string
	for _, img := range strings.Fields(string(out)) {
		if strings.HasPrefix(img, legacyImageRepo+slug+":") {
			imgs = append(imgs, img)
		}
	}
	return imgs
}

// removeLegacySite removes what the site left under its former names, once it runs under the new ones.
func (a *Agent) removeLegacySite(slug string, site bool, kinds []string) error {
	for _, img := range a.legacyImages(slug) {
		if a.exists("image", imageRepo+strings.TrimPrefix(img, legacyImageRepo)) {
			_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"image", "rm", img}, Timeout: time.Minute})
		}
	}
	if site {
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", legacyContainer(slug)}, Timeout: 2 * time.Minute}); err != nil {
			return err
		}
	}
	for _, k := range kinds {
		_, _ = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", legacyDbContainer(slug, k)}, Timeout: 2 * time.Minute})
	}
	vols := []string{legacyDbVolume(slug, "postgresql"), legacyDbVolume(slug, "redis"), legacyHomeVolume(slug)}
	if a.volumeName(slug) != legacySiteVolume(slug) {
		vols = append(vols, legacySiteVolume(slug))
	}
	for _, v := range vols {
		if a.labelValue("volume", v, legacyLabels.managed) == "true" || (v == legacyHomeVolume(slug) && a.exists("volume", v)) {
			_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"volume", "rm", v}, Timeout: time.Minute})
		}
	}
	if a.labelValue("network", legacyNetwork(slug), legacyLabels.managed) == "true" {
		_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"network", "rm", legacyNetwork(slug)}, Timeout: time.Minute})
	}
	return nil
}

// memoryMb: memory limit of a container in MiB (def when unknown).
func (a *Agent) memoryMb(name string, def int) int {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "-f", "{{.HostConfig.Memory}}", name}, Timeout: 20 * time.Second})
	if err != nil {
		return def
	}
	n, err := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64)
	if err != nil || n < 32<<20 {
		return def
	}
	return int(n >> 20)
}

// copyVolume copies a volume into another one (created with this site's labels), then checks the copy: same number
// of entries, same total size. live: a first pass while the source is still in use (checked by the final pass).
func (a *Agent) copyVolume(from, to, slug string, live bool) error {
	if !a.exists("volume", to) {
		if err := a.ensureVolume(to, slug); err != nil {
			return err
		}
	}
	src, err := a.mountpoint(from)
	if err != nil {
		return err
	}
	dst, err := a.mountpoint(to)
	if err != nil {
		return err
	}
	if a.renames().rsync() {
		if _, err := a.must(Cmd{Name: "rsync", Args: []string{"-aHAX", "--numeric-ids", "--delete", src + "/", dst + "/"}, Timeout: 6 * time.Hour, Background: live}); err != nil {
			return fmt.Errorf("copy of %s: %w", from, err)
		}
	} else {
		if live {
			return nil // without rsync, a single copy once the site is stopped
		}
		if err := emptyDir(dst, nil); err != nil {
			return err
		}
		if _, err := a.must(Cmd{Name: "cp", Args: []string{"-a", src + "/.", dst + "/"}, Timeout: 6 * time.Hour}); err != nil {
			return fmt.Errorf("copy of %s: %w", from, err)
		}
	}
	if live {
		return nil
	}
	sn, ss, err := treeStats(src)
	if err != nil {
		return err
	}
	dn, ds, err := treeStats(dst)
	if err != nil {
		return err
	}
	if sn != dn || ss != ds {
		return fmt.Errorf("copy of %s to %s incomplete (%d entries / %d bytes, %d / %d copied)", from, to, sn, ss, dn, ds)
	}
	return nil
}

func (a *Agent) mountpoint(volume string) (string, error) {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"volume", "inspect", "-f", "{{.Mountpoint}}", volume}, Timeout: 20 * time.Second})
	if err != nil {
		return "", err
	}
	p := strings.TrimSpace(string(out))
	if p == "" || !strings.HasPrefix(p, "/") {
		return "", fmt.Errorf("volume %s has no mount point", volume)
	}
	return p, nil
}

// treeStats: number of entries and total size of the regular files under a directory.
func treeStats(root string) (n int, size int64, err error) {
	err = filepath.Walk(root, func(p string, fi os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if p == root {
			return nil
		}
		n++
		if fi.Mode().IsRegular() {
			size += fi.Size()
		}
		return nil
	})
	return n, size, err
}

// ---------------------------------------------------------------------------------------------
// Step 3: nothing left under the former names.

func (a *Agent) legacyFinish() error {
	dir := filepath.Join(a.cfg.DataDir, "proxy")
	if err := rewriteFile(filepath.Join(dir, "traefik.yml"), func(s string) string {
		return strings.ReplaceAll(s, transitionConstraint(), currentConstraint())
	}); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	for _, dyn := range []string{filepath.Join(dir, "dynamic"), coolifyDynamic()} {
		if _, err := os.Stat(filepath.Join(dyn, "navirack-waf.yaml")); err == nil {
			_ = os.Remove(filepath.Join(dyn, legacyWafFile))
		}
	}
	if a.exists("network", legacyEdgeNetwork) && a.labelValue("network", legacyEdgeNetwork, legacyLabels.managed) == "true" {
		out, _ := a.must(Cmd{Name: "docker", Args: []string{"network", "inspect", "-f", "{{range .Containers}}{{.Name}} {{end}}", legacyEdgeNetwork}, Timeout: 20 * time.Second})
		for _, ctr := range strings.Fields(string(out)) {
			_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"network", "disconnect", legacyEdgeNetwork, ctr}, Timeout: 30 * time.Second})
		}
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"network", "rm", legacyEdgeNetwork}, Timeout: time.Minute}); err != nil {
			return err
		}
	}
	log.Printf("rename: nothing is left under the product's former names")
	return nil
}

// retagLegacySnapshots: site snapshots taken before the rename are tagged "gsm"; they get the current tag (restic
// rewrites only their metadata, the data is not touched), once per repository. Panel snapshots keep theirs: the
// restore reads both (navirack restore-platform).
func (a *Agent) retagLegacySnapshots(tg *Target) {
	r := a.renames()
	r.mu.Lock()
	done := r.retagged[tg.Repository]
	r.retagged[tg.Repository] = true
	r.mu.Unlock()
	if done {
		return
	}
	if _, err := a.restic(tg, time.Hour, "tag", "--tag", legacyName, "--add", "navirack", "--remove", legacyName); err != nil {
		log.Printf("rename: snapshots of %s keep their former tag: %v", tg.Repository, err)
		if errors.Is(err, errRepositoryBusy) { // next time
			r.mu.Lock()
			delete(r.retagged, tg.Repository)
			r.mu.Unlock()
		}
	}
}
