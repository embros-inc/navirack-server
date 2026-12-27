package main

// Terminal of a site, relayed by the agent like the root terminal (hostterm_linux.go): no SSH gateway to install, no
// port to open. The shell never runs on the server: it runs in a short-lived container made from the site's own image
// (same PHP or Node, same extensions), with the site's files and network, as the unprivileged user its files belong to,
// under the limits of the other tool containers (docker.go). The panel checks who may open one before calling here.

import (
	"encoding/json"
	"errors"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const roleTerminal = "terminal"

// siteShell starts bash when the image has it, sh otherwise. Neither reads a start-up file: the prompt is PS1.
const siteShell = `if command -v bash >/dev/null 2>&1; then exec bash --norc --noprofile -i; else exec sh -i; fi`

var errSiteNotRunning = errors.New("the site is not running: start it, then open the terminal again")

const siteTermRetry = 1500 * time.Millisecond

var errSiteChanging = errors.New("the site is being deployed, restarted or stopped: open the terminal again in a moment")

// Both under termsMu: sites whose terminals may not open right now, and how many times those of a site were closed.
var (
	siteClosing = map[string]int{}
	siteTurns   = map[string]int{}
)

// siteTermMax: site terminals open at once on the server, each one may take 512 MB.
func siteTermMax() int {
	if n, err := strconv.Atoi(os.Getenv("AGENT_SITE_TERMINALS")); err == nil && n > 0 {
		return n
	}
	return 20
}

// An underscore: no site container (navirack-<slug>) can have this name.
func siteTermName(session string) string { return "navirack_term_" + session }

type siteTermSpec struct {
	cid, image, user, workdir, envFile, wp string
}

func siteTermArgs(c *Config, x termArgs, s siteTermSpec) []string {
	args := []string{"run", "--rm", "-i", "-t", "--name", siteTermName(x.Session), "--pull", "never",
		// Docker's own detach keys start with Ctrl-P, which the shell uses for its history.
		"--detach-keys", "ctrl-^,ctrl-^,ctrl-^",
		"--volumes-from", s.cid, "--network", "container:" + s.cid, "--user", s.user, "-w", s.workdir,
		"--memory", "512m", "--memory-swap", "512m", "--cpus", "1", "--cpu-shares", "256", "--pids-limit", "256",
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--no-healthcheck", "--log-driver", "none",
		"--label", "managed-by=navirack-agent", "--label", labelRole + "=" + roleTerminal, "--label", c.ContainerLabel + "=" + x.EnvSlug}
	if s.envFile != "" {
		args = append(args, "--env-file", s.envFile)
	}
	args = append(args, "-e", "HOME=/tmp", "-e", "TERM=xterm-256color", "-e", "PS1="+x.EnvSlug+":$PWD$ ")
	if s.wp != "" {
		args = append(args, "--mount", "type=bind,src="+s.wp+",dst=/usr/local/bin/wp,readonly")
	}
	return append(args, "--entrypoint", "sh", s.image, "-c", siteShell)
}

func (a *Agent) openSiteTerm(x termArgs) error {
	if err := checkSlug(x.EnvSlug); err != nil {
		return err
	}
	termsMu.Lock()
	turn := siteTurns[x.EnvSlug]
	termsMu.Unlock()
	cid, err := a.container(x.EnvSlug)
	if err != nil {
		return errSiteNotRunning
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"inspect", "-f", "{{.Image}}\t{{.Config.WorkingDir}}", cid}, Timeout: 20 * time.Second})
	if err != nil {
		return err
	}
	image, workdir, _ := strings.Cut(strings.TrimSpace(string(out)), "\t")
	s := siteTermSpec{cid: cid, image: image, workdir: workdir, user: a.siteOwner(x.EnvSlug)}
	if s.workdir == "" || s.workdir == "/" {
		s.workdir = a.siteFolder(x.EnvSlug)
	}
	if x.Static {
		a.ownStaticFolder(x.EnvSlug)
	}
	if f := filepath.Join(a.engineDir(x.EnvSlug), "env"); isFile(f) {
		s.envFile = f
	}
	if x.WordPress {
		s.wp = a.wpProgram()
	}
	go a.sweepSiteTerms()
	cmd := exec.Command("docker", siteTermArgs(a.cfg, x, s)...)
	return startTerm(x, cmd, x.EnvSlug, func() error {
		// The site was stopped, replaced or removed while this was being prepared, or is about to be.
		if siteClosing[x.EnvSlug] > 0 || siteTurns[x.EnvSlug] != turn {
			return errSiteChanging
		}
		return nil
	}, func() {
		// The end of the docker command does not always stop its container (session closed from the browser), and one
		// closed at once may leave a container Docker was still creating: looked for again a moment later.
		for _, wait := range []time.Duration{0, siteTermRetry} {
			time.Sleep(wait)
			_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"rm", "-f", siteTermName(x.Session)}, Timeout: time.Minute})
		}
	})
}

func isFile(f string) bool {
	fi, err := os.Stat(f)
	return err == nil && fi.Mode().IsRegular()
}

// siteOwner is the "uid:gid" the site's files belong to, so that what the terminal writes stays the site's. Never root.
func (a *Agent) siteOwner(slug string) string {
	uid, gid := a.siteOwnerIDs(slug)
	return strconv.Itoa(uid) + ":" + strconv.Itoa(gid)
}

func (a *Agent) siteOwnerIDs(slug string) (int, int) {
	uid, gid := a.cfg.SiteUID, a.cfg.SiteUID
	if uid <= 0 {
		uid, gid = 33, 33
	}
	if p, err := a.volumePath(slug); err == nil {
		if fi, err := os.Stat(p); err == nil {
			if u, g := ownerOf(fi); u > 0 && g > 0 {
				uid, gid = u, g
			}
		}
	}
	return uid, gid
}

// ownStaticFolder gives the files of a static site to the site's user. The nginx image leaves the folder to root: the file
// manager and SFTP write there all the same, the terminal could not. Done once, by the agent itself: no program of the
// site's image ever runs as root for this.
func (a *Agent) ownStaticFolder(slug string) {
	p, err := a.volumePath(slug)
	if err != nil {
		return
	}
	if fi, err := os.Stat(p); err != nil {
		return
	} else if u, _ := ownerOf(fi); u != 0 {
		return
	}
	uid, gid := a.siteOwnerIDs(slug)
	if err := chownTreeNoFollow(p, uid, gid, time.Now().Add(30*time.Second)); err != nil {
		log.Printf("terminal of %s: some of the site's files stay read-only there: %v", slug, err)
	}
}

// siteFolder is where the site's volume is mounted, for the images that name no folder of their own.
func (a *Agent) siteFolder(slug string) string {
	var r runSpec
	raw, err := os.ReadFile(filepath.Join(a.engineDir(slug), "spec.json"))
	if err != nil || json.Unmarshal(raw, &r) != nil || !mountRe.MatchString(r.VolumePath) {
		return a.cfg.WebRoot
	}
	return r.VolumePath
}

// wpProgram is WP-CLI on the host, taken out of the image the agent already uses for WordPress; "" when that image is
// not there (nothing is downloaded for a terminal).
func (a *Agent) wpProgram() string {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"image", "inspect", "-f", "{{.Id}}", a.cfg.WPCLIImage}, Timeout: 20 * time.Second})
	id := strings.TrimPrefix(strings.TrimSpace(string(out)), "sha256:")
	if err != nil || len(id) < 12 {
		return ""
	}
	dir := filepath.Join(a.cfg.DataDir, "tools")
	file := filepath.Join(dir, "wp-"+id[:12])
	if isFile(file) {
		return file
	}
	if os.MkdirAll(dir, 0o755) != nil {
		return ""
	}
	name := toolName()
	if _, err := a.must(Cmd{Name: "docker", Args: []string{"create", "--name", name, "--pull", "never", a.cfg.WPCLIImage}, Timeout: time.Minute}); err != nil {
		return ""
	}
	defer func() { _, _ = a.must(Cmd{Name: "docker", Args: []string{"rm", "-f", name}, Timeout: time.Minute}) }()
	tmp := filepath.Join(dir, name)
	defer os.Remove(tmp)
	if _, err := a.must(Cmd{Name: "docker", Args: []string{"cp", "-L", name + ":/usr/local/bin/wp", tmp}, Timeout: time.Minute}); err != nil {
		return ""
	}
	if os.Chmod(tmp, 0o755) != nil {
		return ""
	}
	old, _ := filepath.Glob(filepath.Join(dir, "wp-*"))
	if os.Rename(tmp, file) != nil {
		return ""
	}
	for _, f := range old {
		_ = os.Remove(f)
	}
	return file
}

func (a *Agent) siteTermContainers(filters ...string) []string {
	args := []string{"ps", "-a", "--filter", "label=" + labelRole + "=" + roleTerminal, "--format", "{{.Names}}"}
	for _, f := range filters {
		args = append(args, "--filter", f)
	}
	out, err := a.must(Cmd{Name: "docker", Args: args, Timeout: 20 * time.Second})
	if err != nil {
		return nil
	}
	var names []string
	for _, n := range strings.Fields(string(out)) {
		// What is listed here gets removed: never anything but a terminal, whatever Docker answered.
		if strings.HasPrefix(n, siteTermName("")) {
			names = append(names, n)
		}
	}
	return names
}

// sweepSiteTerms removes the terminal containers no session holds any more (agent restarted meanwhile).
func (a *Agent) sweepSiteTerms() {
	found := a.siteTermContainers()
	termsMu.Lock()
	var lost []string
	for _, n := range found {
		if _, ok := terms[strings.TrimPrefix(n, siteTermName(""))]; !ok {
			lost = append(lost, n)
		}
	}
	termsMu.Unlock()
	for _, n := range lost {
		_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"rm", "-f", n}, Timeout: time.Minute})
	}
}

// closeSiteTerms ends the terminals of a site and waits for their containers to go, so that they hold neither its volume
// nor its network. None opens again until the returned function is called, once the site's container has changed.
func (a *Agent) closeSiteTerms(slug string) (reopen func()) {
	termsMu.Lock()
	siteClosing[slug]++
	siteTurns[slug]++
	var open []*hostTerm
	for id, t := range terms {
		if t.site == slug {
			open = append(open, t)
			delete(terms, id)
		}
	}
	termsMu.Unlock()
	for _, t := range open {
		t.end()
	}
	limit := time.After(10 * time.Second)
	for _, t := range open {
		select {
		case <-t.done:
		case <-limit:
			limit = time.After(0)
		}
	}
	// Those no session holds any more are removed as well.
	for try := 0; try < 20; try++ {
		left := a.siteTermContainers("label=" + a.cfg.ContainerLabel + "=" + slug)
		if len(left) == 0 {
			break
		}
		for _, n := range left {
			_, _ = a.run.Run(Cmd{Name: "docker", Args: []string{"rm", "-f", n}, Timeout: time.Minute})
		}
		time.Sleep(200 * time.Millisecond)
	}
	return func() {
		termsMu.Lock()
		defer termsMu.Unlock()
		if siteClosing[slug]--; siteClosing[slug] <= 0 {
			delete(siteClosing, slug)
		}
	}
}
