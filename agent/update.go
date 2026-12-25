package main

// Panel self-update, started from the panel's Updates page.
//
// "navirack update" restarts the panel container and replaces this agent, so it cannot run inside either: each run
// is started in a transient systemd unit of its own (systemd-run), or in a new session when there is no systemd,
// and survives both restarts. Everything about a run lives in its folder $NAVIRACK_DATA/updates/<id>:
//
//	meta.json     who started what, and when
//	output.log    everything the command prints (also the detail of long commands: NAVIRACK_LOG points here)
//	events.jsonl  plan, steps, versions and result, written by navirack itself (NAVIRACK_PROGRESS)
//	pid           process of the run, written when it starts
//	exit          exit code, written when it ends
//
// The agent only reads those files back, so a run started before this agent was replaced is still followed.

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	updateKeep    = 20        // runs kept on disk
	updateLogMax  = 256 << 10 // bytes of log returned per call
	updateCheckTO = 2 * time.Minute
)

// hostRe: a full host name, the only argument a run takes from the panel (navirack domain).
var hostRe = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$`)

var runIDRe = regexp.MustCompile(`^[0-9]{8}-[0-9]{6}(-[0-9]+)?$`)

// ansiRe matches the colour codes of the navirack command, removed from the log shown in the panel.
var ansiRe = regexp.MustCompile("\x1b\\[[0-9;]*[A-Za-z]")

type updateStep struct {
	Key       string `json:"key"`
	Title     string `json:"title"`            // short title announced by the plan
	Detail    string `json:"detail,omitempty"` // the title the step was started with (paths, versions…)
	State     string `json:"state"`            // pending | running | done | failed | skipped
	StartedAt int64  `json:"startedAt,omitempty"`
	EndedAt   int64  `json:"endedAt,omitempty"`
}

type updateRun struct {
	ID         string       `json:"id"`
	Action     string       `json:"action"` // update | rollback | domain (new address of the panel) | domain-forget
	By         string       `json:"by"`
	StartedAt  int64        `json:"startedAt"`
	FinishedAt int64        `json:"finishedAt,omitempty"`
	From       string       `json:"from"`
	To         string       `json:"to"`
	State      string       `json:"state"` // running | succeeded | failed | interrupted
	ExitCode   *int         `json:"exitCode,omitempty"`
	Message    string       `json:"message"`
	Steps      []updateStep `json:"steps"`
}

type updateMeta struct {
	ID        string `json:"id"`
	Action    string `json:"action"`
	By        string `json:"by"`
	StartedAt int64  `json:"startedAt"`
	From      string `json:"from"`
}

type updateEvent struct {
	At      int64        `json:"at"`
	Event   string       `json:"event"`
	Steps   []updateStep `json:"steps"`
	Key     string       `json:"key"`
	Title   string       `json:"title"`
	From    string       `json:"from"`
	To      string       `json:"to"`
	OK      bool         `json:"ok"`
	Version string       `json:"version"`
	Message string       `json:"message"`
}

// panelInstall is what stack.env says about the installation (NAVIRACK_* keys, or GSM_* on a layout older than the rename).
type panelInstall struct {
	Version, PreviousVersion, PreviousBackup, SourceDir, Image string
}

func (a *Agent) navirackHome() string { return env("AGENT_NAVIRACK_HOME", "/opt/navirack") }
func (a *Agent) navirackBin() string  { return env("AGENT_NAVIRACK_BIN", "/usr/local/bin/navirack") }
func (a *Agent) updatesDir() string   { return filepath.Join(a.cfg.DataDir, "updates") }

func (a *Agent) readInstall() (panelInstall, error) {
	raw, err := os.ReadFile(filepath.Join(a.navirackHome(), "stack.env"))
	if err != nil {
		return panelInstall{}, fmt.Errorf("installation not found (%v)", err)
	}
	kv := map[string]string{}
	for _, l := range strings.Split(string(raw), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(l), "=")
		if !ok || strings.HasPrefix(k, "#") {
			continue
		}
		v = strings.Trim(v, `"'`)
		if strings.HasPrefix(k, "GSM_") { // former name, kept only when the current one is absent
			if _, set := kv["NAVIRACK_"+k[4:]]; !set {
				kv["NAVIRACK_"+k[4:]] = v
			}
			continue
		}
		kv[k] = v
	}
	return panelInstall{Version: kv["NAVIRACK_VERSION"], PreviousVersion: kv["NAVIRACK_PREVIOUS_VERSION"],
		PreviousBackup: kv["NAVIRACK_PREVIOUS_BACKUP"], SourceDir: kv["NAVIRACK_SOURCE_DIR"], Image: kv["NAVIRACK_IMAGE"]}, nil
}

type sourceInfo struct {
	Dir     string `json:"dir"`
	Channel string `json:"channel"` // tags (release tags vX.Y.Z, production) | branch (every commit of main, dev-env…)
	Tag     string `json:"tag"`     // release tag the sources sit on, if any
	Branch  string `json:"branch"`
	Remote  string `json:"remote"`
	Commit  string `json:"commit"`
	Subject string `json:"subject"`
	Date    string `json:"date"`
}

type updateInfo struct {
	Version           string      `json:"version"`
	PreviousVersion   string      `json:"previousVersion"`
	RollbackAvailable bool        `json:"rollbackAvailable"`
	Mode              string      `json:"mode"` // source (clone of the repository, rebuilt here) | image
	Image             string      `json:"image"`
	Source            *sourceInfo `json:"source"`
	Running           *updateRun  `json:"running"`
	Runs              []updateRun `json:"runs"`
}

func (a *Agent) git(dir string, timeout time.Duration, args ...string) (string, error) {
	out, err := a.must(Cmd{Name: "git", Args: append([]string{"-C", dir}, args...), Timeout: timeout, Env: []string{"GIT_TERMINAL_PROMPT=0"}})
	return strings.TrimSpace(string(out)), err
}

// onlyRewritten tells a branch rewritten upstream (force push: same changes, new commit ids) from work done on the
// server: no tracked file changed by hand, and every local commit either has the same patch upstream or the sources
// as they are were already a state of the branch. Same rule as sync_sources in deploy/navirack.
func (a *Agent) onlyRewritten(dir, upstream string) bool {
	if st, err := a.git(dir, 30*time.Second, "status", "--porcelain", "--untracked-files=no"); err != nil || st != "" {
		return false
	}
	if out, err := a.git(dir, 30*time.Second, "cherry", upstream, "HEAD"); err == nil {
		clean := true
		for _, l := range strings.Split(out, "\n") {
			if strings.HasPrefix(l, "+") {
				clean = false
				break
			}
		}
		if clean {
			return true
		}
	}
	tree, err := a.git(dir, 30*time.Second, "rev-parse", "HEAD^{tree}")
	if err != nil {
		return false
	}
	trees, err := a.git(dir, 60*time.Second, "log", "--format=%T", upstream)
	if err != nil {
		return false
	}
	for _, t := range strings.Split(trees, "\n") {
		if t == tree {
			return true
		}
	}
	return false
}

// remoteURL hides any credential written in the remote's address (https://user:token@host/…).
func remoteURL(u string) string {
	if i := strings.Index(u, "://"); i >= 0 {
		if j := strings.Index(u[i+3:], "@"); j >= 0 && !strings.Contains(u[i+3:i+3+j], "/") {
			return u[:i+3] + u[i+3+j+1:]
		}
	}
	return u
}

func (a *Agent) sourceInfo(dir string) *sourceInfo {
	s := &sourceInfo{Dir: dir, Channel: a.srcChannel(dir), Tag: a.headTag(dir)}
	if s.Channel == "branch" {
		s.Branch, _ = a.git(dir, 30*time.Second, "rev-parse", "--abbrev-ref", "HEAD")
	}
	if u, err := a.git(dir, 30*time.Second, "remote", "get-url", "origin"); err == nil {
		s.Remote = remoteURL(u)
	}
	if l, err := a.git(dir, 30*time.Second, "log", "-1", "--format=%h%x1f%s%x1f%cI"); err == nil {
		p := strings.Split(l, "\x1f")
		if len(p) == 3 {
			s.Commit, s.Subject, s.Date = p[0], p[1], p[2]
		}
	}
	return s
}

func (a *Agent) panelUpdateInfo() (*updateInfo, error) {
	in, err := a.readInstall()
	if err != nil {
		return nil, err
	}
	info := &updateInfo{Version: in.Version, PreviousVersion: in.PreviousVersion, Image: in.Image, Mode: "image", Runs: []updateRun{}}
	if in.PreviousVersion != "" && in.PreviousVersion != in.Version {
		_, err := os.Stat(in.PreviousBackup)
		info.RollbackAvailable = err == nil
	}
	if in.SourceDir != "" {
		info.Mode = "source"
		info.Source = a.sourceInfo(in.SourceDir)
	}
	runs, _ := a.updateRuns()
	for i := range runs {
		if runs[i].State == "running" && info.Running == nil {
			r := runs[i]
			info.Running = &r
		}
	}
	if len(runs) > 10 {
		runs = runs[:10]
	}
	info.Runs = runs
	return info, nil
}

var semverTag = regexp.MustCompile(`^v?([0-9]+)\.([0-9]+)\.([0-9]+)$`)

// srcChannel: on a branch, every commit of it is followed; detached (on a release tag), the release tags are.
func (a *Agent) srcChannel(dir string) string {
	if _, err := a.git(dir, 30*time.Second, "symbolic-ref", "-q", "HEAD"); err != nil {
		return "tags"
	}
	return "branch"
}

// releaseTags lists the release tags (vX.Y.Z or X.Y.Z), highest version first.
func (a *Agent) releaseTags(dir string, args ...string) []string {
	out, _ := a.git(dir, 30*time.Second, append([]string{"tag", "-l", "--sort=-v:refname"}, args...)...)
	var tags []string
	for _, t := range strings.Split(out, "\n") {
		if semverTag.MatchString(strings.TrimSpace(t)) {
			tags = append(tags, strings.TrimSpace(t))
		}
	}
	// "v1.2.0" and "1.10.0" together: git sorts each prefix apart, so the order is made here.
	sort.SliceStable(tags, func(i, j int) bool { return semverLess(tags[j], tags[i]) })
	return tags
}

func (a *Agent) headTag(dir string) string {
	if t := a.releaseTags(dir, "--points-at", "HEAD"); len(t) > 0 {
		return t[0]
	}
	return ""
}

type release struct {
	Tag     string `json:"tag"`
	Version string `json:"version"`
	Date    string `json:"date"`
	Subject string `json:"subject"`
}

type pendingCommit struct {
	Commit  string `json:"commit"`
	Subject string `json:"subject"`
	Author  string `json:"author"`
	Date    string `json:"date"`
}

type updateCheck struct {
	Mode      string          `json:"mode"`
	Channel   string          `json:"channel"` // tags | branch
	Branch    string          `json:"branch"`
	Releases  []release       `json:"releases"` // tags channel: the versions newer than the installed one, newest first
	Current   string          `json:"current"`
	Latest    string          `json:"latest"`
	Behind    int             `json:"behind"`
	Diverged  bool            `json:"diverged"`            // local work not on the branch: the update would lose it, so it refuses
	Rewritten bool            `json:"rewritten,omitempty"` // the branch was rewritten upstream (force push): the update realigns the sources
	Commits   []pendingCommit `json:"commits"`             // newest first, at most 50
	CheckedAt string          `json:"checkedAt"`
	Note      string          `json:"note,omitempty"`
}

// panelUpdateCheck fetches the branch the installation follows (main, dev-env… from NAVIRACK_REF at install time)
// and lists the commits the update would bring. Nothing on the server changes besides the fetched refs.
func (a *Agent) panelUpdateCheck() (*updateCheck, error) {
	in, err := a.readInstall()
	if err != nil {
		return nil, err
	}
	c := &updateCheck{Mode: "image", Commits: []pendingCommit{}, Releases: []release{}, CheckedAt: time.Now().UTC().Format(time.RFC3339)}
	if in.SourceDir == "" {
		c.Note = "image"
		return c, nil
	}
	c.Mode = "source"
	dir := in.SourceDir
	c.Channel = a.srcChannel(dir)
	c.Current, _ = a.git(dir, 30*time.Second, "rev-parse", "--short", "HEAD")
	target := "FETCH_HEAD"
	if c.Channel == "tags" {
		if _, err := a.git(dir, updateCheckTO, "fetch", "--quiet", "--tags", "--force", "origin"); err != nil {
			return nil, fmt.Errorf("cannot reach the repository: %v", err)
		}
		cur := a.headTag(dir)
		tags := a.releaseTags(dir)
		if len(tags) == 0 {
			c.Latest = strings.TrimPrefix(cur, "v")
			return c, nil
		}
		for _, t := range tags {
			if cur != "" && !semverLess(cur, t) {
				break
			}
			r := release{Tag: t, Version: strings.TrimPrefix(t, "v")}
			if l, err := a.git(dir, 30*time.Second, "log", "-1", "--format=%cI%x1f%s", t); err == nil {
				if p := strings.SplitN(l, "\x1f", 2); len(p) == 2 {
					r.Date, r.Subject = p[0], p[1]
				}
			}
			c.Releases = append(c.Releases, r)
		}
		if len(c.Releases) == 0 {
			c.Latest = strings.TrimPrefix(cur, "v") // up to date
			return c, nil
		}
		c.Latest = c.Releases[0].Version
		target = c.Releases[0].Tag
	} else {
		if c.Branch, err = a.git(dir, 30*time.Second, "rev-parse", "--abbrev-ref", "HEAD"); err != nil {
			return nil, err
		}
		if _, err := a.git(dir, updateCheckTO, "fetch", "--quiet", "origin", c.Branch); err != nil {
			return nil, fmt.Errorf("cannot reach the repository: %v", err)
		}
		c.Latest, _ = a.git(dir, 30*time.Second, "rev-parse", "--short", "FETCH_HEAD")
		if _, err := a.git(dir, 30*time.Second, "merge-base", "--is-ancestor", "HEAD", "FETCH_HEAD"); err != nil {
			if a.onlyRewritten(dir, "FETCH_HEAD") {
				c.Rewritten = true
			} else {
				c.Diverged = true
			}
		}
	}
	// After a rewrite, commits that only changed identity (same patch) are not news: only the others are counted.
	rng := []string{"HEAD.." + target}
	if c.Rewritten {
		rng = []string{"--cherry-pick", "--right-only", "HEAD..." + target}
	}
	n, _ := a.git(dir, 30*time.Second, append([]string{"rev-list", "--count"}, rng...)...)
	c.Behind, _ = strconv.Atoi(n)
	if c.Channel == "tags" && c.Behind == 0 {
		c.Behind = len(c.Releases) // a newer tag whose commits are already here (re-tag): still an update
	}
	if c.Behind > 0 {
		l, _ := a.git(dir, 30*time.Second, append([]string{"log", "--no-merges", "-n", "50", "--format=%h%x1f%s%x1f%an%x1f%cI"}, rng...)...)
		for _, line := range strings.Split(l, "\n") {
			p := strings.Split(line, "\x1f")
			if len(p) == 4 {
				c.Commits = append(c.Commits, pendingCommit{Commit: p[0], Subject: p[1], Author: p[2], Date: p[3]})
			}
		}
	}
	return c, nil
}

func semverLess(a, b string) bool {
	pa, pb := semverTag.FindStringSubmatch(a), semverTag.FindStringSubmatch(b)
	if pa == nil || pb == nil {
		return a < b
	}
	for i := 1; i <= 3; i++ {
		x, _ := strconv.Atoi(pa[i])
		y, _ := strconv.Atoi(pb[i])
		if x != y {
			return x < y
		}
	}
	return false
}

// runCommand gives the arguments of the navirack command for an action of the panel.
func runCommand(action, domain string) ([]string, error) {
	switch action {
	case "update", "rollback":
		return []string{action}, nil
	case "domain", "domain-forget":
		if len(domain) > 253 || !hostRe.MatchString(domain) {
			return nil, fmt.Errorf("invalid domain %q", domain)
		}
		if action == "domain" {
			return []string{"domain", domain}, nil
		}
		return []string{"domain", "--forget", domain}, nil
	}
	return nil, fmt.Errorf("unknown action %q", action)
}

// panelUpdateStart starts "navirack update", "rollback" or "domain" detached from the agent and the panel.
func (a *Agent) panelUpdateStart(action, by, domain string) (*updateRun, error) {
	command, err := runCommand(action, domain)
	if err != nil {
		return nil, err
	}
	in, err := a.readInstall()
	if err != nil {
		return nil, err
	}
	if action == "rollback" && (in.PreviousVersion == "" || in.PreviousVersion == in.Version) {
		return nil, errors.New("no update to undo")
	}
	if _, err := os.Stat(a.navirackBin()); err != nil {
		return nil, fmt.Errorf("navirack command not found (%s)", a.navirackBin())
	}
	runs, _ := a.updateRuns()
	for _, r := range runs {
		if r.State == "running" {
			return nil, fmt.Errorf("an update is already running (started %s)", time.Unix(r.StartedAt, 0).UTC().Format(time.RFC3339))
		}
	}
	if len(by) > 200 {
		by = by[:200]
	}
	now := time.Now()
	id := now.UTC().Format("20060102-150405")
	dir := filepath.Join(a.updatesDir(), id)
	for i := 2; ; i++ {
		if err := os.MkdirAll(a.updatesDir(), 0o700); err != nil {
			return nil, err
		}
		if err := os.Mkdir(dir, 0o700); err == nil {
			break
		} else if !os.IsExist(err) || i > 9 {
			return nil, err
		}
		id = fmt.Sprintf("%s-%d", now.UTC().Format("20060102-150405"), i)
		dir = filepath.Join(a.updatesDir(), id)
	}
	meta := updateMeta{ID: id, Action: action, By: by, StartedAt: now.Unix(), From: in.Version}
	mb, _ := json.Marshal(meta)
	if err := os.WriteFile(filepath.Join(dir, "meta.json"), mb, 0o600); err != nil {
		return nil, err
	}
	if err := spawnUpdate(dir, a.navirackBin(), command...); err != nil {
		_ = os.WriteFile(filepath.Join(dir, "output.log"), []byte("Lancement impossible : "+err.Error()+"\n"), 0o600)
		_ = os.WriteFile(filepath.Join(dir, "exit"), []byte("127\n"), 0o600)
		return nil, fmt.Errorf("cannot start the update: %v", err)
	}
	a.pruneUpdateRuns()
	// The run writes its pid at once: wait a little so the answer already says "running".
	for i := 0; i < 20; i++ {
		if _, err := os.Stat(filepath.Join(dir, "pid")); err == nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	return a.readRun(id)
}

// updateScript is run by /bin/sh with the run folder, then the navirack command and its arguments.
// It is written to run.sh in the run folder and never passed on a command line: systemd expands "$" in the
// command of a unit ("$$" becomes "$"), which made the pid file hold "$" and every run look stopped at once.
const updateScript = `dir=$1; shift
echo $$ > "$dir/pid"
"$@" >> "$dir/output.log" 2>&1 </dev/null
echo $? > "$dir/exit"`

func updateEnv(dir string) []string {
	return []string{
		"NAVIRACK_PROGRESS=" + filepath.Join(dir, "events.jsonl"),
		"NAVIRACK_LOG=" + filepath.Join(dir, "output.log"),
		"ASSUME_YES=1",
		"HOME=/root", // git and docker read their settings there; a system unit has no HOME
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	}
}

// spawnUpdate is replaced in tests.
var spawnUpdate = func(dir, bin string, command ...string) error {
	if err := os.WriteFile(filepath.Join(dir, "run.sh"), []byte(updateScript+"\n"), 0o700); err != nil {
		return err
	}
	if _, err := os.Stat("/run/systemd/system"); err == nil {
		if sr, err := exec.LookPath("systemd-run"); err == nil {
			if out, err := exec.Command(sr, unitArgs(dir, bin, command...)...).CombinedOutput(); err != nil {
				return fmt.Errorf("systemd-run: %v: %s", err, strings.TrimSpace(string(out)))
			}
			return nil
		}
	}
	return spawnSession(dir, bin, command...)
}

// unitArgs are the systemd-run arguments of a run. None may hold a "$": systemd would expand it.
func unitArgs(dir, bin string, command ...string) []string {
	args := []string{"--unit", "navirack-update-" + filepath.Base(dir), "--collect", "--quiet", "--description", "Navirack " + command[0]}
	for _, e := range updateEnv(dir) {
		args = append(args, "--setenv="+e)
	}
	return append(append(args, "/bin/sh", filepath.Join(dir, "run.sh"), dir, bin), command...)
}

// spawnSession starts the run in a new session (no systemd): it outlives this agent, not a reboot.
func spawnSession(dir, bin string, command ...string) error {
	script := filepath.Join(dir, "run.sh")
	if _, err := os.Stat(script); err != nil {
		if err := os.WriteFile(script, []byte(updateScript+"\n"), 0o700); err != nil {
			return err
		}
	}
	cmd := exec.Command("/bin/sh", append([]string{script, dir, bin}, command...)...)
	cmd.Env = append(os.Environ(), updateEnv(dir)...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }() // reaped if it ends while this agent still runs
	return nil
}

// alive says whether the run's process still exists (and is still that run, not a reused pid).
var alive = func(dir string, pid int) bool {
	if pid <= 0 {
		return false
	}
	cl, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	if err != nil {
		return false
	}
	return bytes.Contains(cl, []byte(dir))
}

func (a *Agent) updateRunIDs() []string {
	ents, _ := os.ReadDir(a.updatesDir())
	var ids []string
	for _, e := range ents {
		if e.IsDir() && runIDRe.MatchString(e.Name()) {
			ids = append(ids, e.Name())
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(ids)))
	return ids
}

// updateRuns lists the runs, newest first.
func (a *Agent) updateRuns() ([]updateRun, error) {
	out := []updateRun{}
	for _, id := range a.updateRunIDs() {
		if r, err := a.readRun(id); err == nil {
			out = append(out, *r)
		}
	}
	return out, nil
}

func (a *Agent) pruneUpdateRuns() {
	ids := a.updateRunIDs()
	for i := updateKeep; i < len(ids); i++ {
		_ = os.RemoveAll(filepath.Join(a.updatesDir(), ids[i]))
	}
}

func (a *Agent) readRun(id string) (*updateRun, error) {
	if !runIDRe.MatchString(id) {
		return nil, fmt.Errorf("invalid run %q", id)
	}
	dir := filepath.Join(a.updatesDir(), id)
	mb, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil {
		return nil, fmt.Errorf("run %s not found", id)
	}
	var m updateMeta
	if err := json.Unmarshal(mb, &m); err != nil {
		return nil, err
	}
	r := &updateRun{ID: id, Action: m.Action, By: m.By, StartedAt: m.StartedAt, From: m.From, State: "running", Steps: []updateStep{}}
	done := false
	if f, err := os.Open(filepath.Join(dir, "events.jsonl")); err == nil {
		sc := bufio.NewScanner(f)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			var ev updateEvent
			if json.Unmarshal(sc.Bytes(), &ev) != nil {
				continue
			}
			done = applyEvent(r, ev) || done
		}
		f.Close()
	}
	exitRaw, exitErr := os.ReadFile(filepath.Join(dir, "exit"))
	if exitErr == nil {
		code, _ := strconv.Atoi(strings.TrimSpace(string(exitRaw)))
		r.ExitCode = &code
		if st, err := os.Stat(filepath.Join(dir, "exit")); err == nil && r.FinishedAt == 0 {
			r.FinishedAt = st.ModTime().Unix()
		}
		if !done {
			if code == 0 {
				r.State = "succeeded"
			} else {
				r.State = "failed"
				if r.Message == "" {
					r.Message = fmt.Sprintf("exit code %d", code)
				}
			}
		} else if code != 0 && r.State == "succeeded" {
			r.State = "failed"
		}
	} else if !done {
		pidRaw, err := os.ReadFile(filepath.Join(dir, "pid"))
		pid, _ := strconv.Atoi(strings.TrimSpace(string(pidRaw)))
		young := time.Since(time.Unix(m.StartedAt, 0)) < 15*time.Second
		if (err != nil && !young) || (err == nil && !alive(dir, pid)) {
			// Stopped without writing its end: server restarted, process killed…
			r.State = "interrupted"
			if r.Message == "" {
				r.Message = "interrupted"
			}
		}
	}
	finishSteps(r)
	return r, nil
}

// applyEvent folds one progress event into the run; true when it was the final one.
func applyEvent(r *updateRun, ev updateEvent) bool {
	switch ev.Event {
	case "plan":
		for _, s := range ev.Steps {
			if s.Key == "" || stepIndex(r, s.Key) >= 0 {
				continue
			}
			r.Steps = append(r.Steps, updateStep{Key: s.Key, Title: s.Title, State: "pending"})
		}
	case "step":
		for i := range r.Steps {
			if r.Steps[i].State == "running" && r.Steps[i].Key != ev.Key {
				r.Steps[i].State, r.Steps[i].EndedAt = "done", ev.At
			}
		}
		i := stepIndex(r, ev.Key)
		if i < 0 {
			r.Steps = append(r.Steps, updateStep{Key: ev.Key})
			i = len(r.Steps) - 1
		}
		// Steps of the plan that were passed over (not needed on this run) are skipped.
		for j := 0; j < i; j++ {
			if r.Steps[j].State == "pending" {
				r.Steps[j].State = "skipped"
			}
		}
		if r.Steps[i].StartedAt == 0 {
			r.Steps[i].StartedAt = ev.At
		}
		if r.Steps[i].Title == "" {
			r.Steps[i].Title = ev.Title
		}
		r.Steps[i].State, r.Steps[i].Detail, r.Steps[i].EndedAt = "running", ev.Title, 0
	case "version":
		r.From, r.To = ev.From, ev.To
	case "done":
		r.FinishedAt, r.Message = ev.At, ev.Message
		if ev.OK {
			r.State = "succeeded"
		} else {
			r.State = "failed"
		}
		if r.To == "" && ev.OK {
			r.To = ev.Version
		}
		return true
	}
	return false
}

func stepIndex(r *updateRun, key string) int {
	for i, s := range r.Steps {
		if s.Key == key {
			return i
		}
	}
	return -1
}

// finishSteps settles the steps of a run that has ended.
func finishSteps(r *updateRun) {
	if r.State == "running" {
		return
	}
	for i := range r.Steps {
		s := &r.Steps[i]
		switch s.State {
		case "running":
			if r.State == "succeeded" {
				s.State = "done"
			} else {
				s.State = "failed"
			}
			if s.EndedAt == 0 {
				s.EndedAt = r.FinishedAt
			}
		case "pending":
			s.State = "skipped"
		}
	}
}

type updateRunDetail struct {
	Run    *updateRun `json:"run"`
	Log    string     `json:"log"`
	Offset int64      `json:"offset"` // where the next read starts
	Size   int64      `json:"size"`
}

// panelUpdateRun returns a run and its log from a byte offset (the page reads the log as it grows).
func (a *Agent) panelUpdateRun(id string, offset int64) (*updateRunDetail, error) {
	r, err := a.readRun(id)
	if err != nil {
		return nil, err
	}
	d := &updateRunDetail{Run: r}
	f, err := os.Open(filepath.Join(a.updatesDir(), id, "output.log"))
	if err != nil {
		return d, nil
	}
	defer f.Close()
	st, _ := f.Stat()
	d.Size = st.Size()
	if offset < 0 || offset > d.Size {
		offset = 0
	}
	if d.Size-offset > updateLogMax && offset == 0 {
		offset = d.Size - updateLogMax // first read of a long log: its end
	}
	n := d.Size - offset
	if n > updateLogMax {
		n = updateLogMax
	}
	buf := make([]byte, n)
	k, _ := f.ReadAt(buf, offset)
	buf = buf[:k]
	// Stop at the last complete line so a line is never cut in two between reads.
	if i := bytes.LastIndexByte(buf, '\n'); i >= 0 && r.State == "running" {
		buf = buf[:i+1]
	}
	d.Offset = offset + int64(len(buf))
	d.Log = ansiRe.ReplaceAllString(string(buf), "")
	return d, nil
}

// panelUpdate dispatches the update methods (their arguments are read here, apart from the shared Args).
func (a *Agent) panelUpdate(method string, raw json.RawMessage) (interface{}, error) {
	var x struct {
		Action string `json:"action"`
		By     string `json:"by"`
		Domain string `json:"domain"`
		ID     string `json:"id"`
		Offset int64  `json:"offset"`
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &x); err != nil {
			return nil, fmt.Errorf("invalid arguments: %v", err)
		}
	}
	switch method {
	case "panelUpdateInfo":
		return a.panelUpdateInfo()
	case "panelUpdateCheck":
		return a.panelUpdateCheck()
	case "panelUpdateStart":
		return a.panelUpdateStart(x.Action, x.By, x.Domain)
	default:
		return a.panelUpdateRun(x.ID, x.Offset)
	}
}
