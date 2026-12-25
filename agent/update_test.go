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

// fakeNavirack writes the same progress lines as deploy/navirack (progress_plan, stage, progress_done).
const fakeNavirack = `#!/bin/sh
p() { printf '{"at":%s,%s}\n' "$(date +%s)" "$1" >> "$NAVIRACK_PROGRESS"; }
[ "$ASSUME_YES" = 1 ] || exit 9
p '"event":"plan","steps":[{"key":"fetch","title":"Récupération"},{"key":"build","title":"Construction"},{"key":"backup","title":"Sauvegarde"},{"key":"restart","title":"Redémarrage"}]'
p '"event":"step","key":"fetch","title":"Récupération des sources (branche dev-env)"'
printf '\033[1m[1] Récupération\033[0m\n'
p '"event":"version","from":"src-aaa","to":"src-bbb"'
p '"event":"step","key":"backup","title":"Sauvegarde"'
echo "export écrit"
if [ "$FAIL" = 1 ]; then p '"event":"done","ok":false,"version":"src-aaa","message":"construction impossible"'; exit 1; fi
[ "$HANG" = 1 ] && sleep 30
p '"event":"step","key":"restart","title":"Redémarrage"'
p '"event":"done","ok":true,"version":"src-bbb","message":"Mise à jour terminée"'
`

func updateAgent(t *testing.T, stackEnv string) (*Agent, string) {
	t.Helper()
	a, _, _ := newTestAgent(t)
	home := t.TempDir()
	os.WriteFile(filepath.Join(home, "stack.env"), []byte(stackEnv), 0o644)
	bin := filepath.Join(home, "navirack")
	os.WriteFile(bin, []byte(fakeNavirack), 0o755)
	t.Setenv("AGENT_NAVIRACK_HOME", home)
	t.Setenv("AGENT_NAVIRACK_BIN", bin)
	old := spawnUpdate
	spawnUpdate = spawnSession
	t.Cleanup(func() { spawnUpdate = old })
	return a, home
}

func waitRun(t *testing.T, a *Agent, id string) *updateRun {
	t.Helper()
	for i := 0; i < 100; i++ {
		r, err := a.readRun(id)
		if err != nil {
			t.Fatal(err)
		}
		if r.State != "running" {
			return r
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("run still running")
	return nil
}

func TestPanelUpdateRunsAndReportsSteps(t *testing.T) {
	a, _ := updateAgent(t, "NAVIRACK_VERSION=src-aaa\nNAVIRACK_IMAGE=navirack-local\n")
	r, err := a.panelUpdateStart("update", "admin@exemple.fr", "")
	if err != nil {
		t.Fatal(err)
	}
	if r.By != "admin@exemple.fr" || r.From != "src-aaa" {
		t.Fatalf("%+v", r)
	}
	r = waitRun(t, a, r.ID)
	if r.State != "succeeded" || r.To != "src-bbb" || r.Message != "Mise à jour terminée" || r.ExitCode == nil || *r.ExitCode != 0 {
		t.Fatalf("%+v", r)
	}
	want := map[string]string{"fetch": "done", "build": "skipped", "backup": "done", "restart": "done"}
	for _, s := range r.Steps {
		if want[s.Key] != s.State {
			t.Fatalf("step %s: %s (%+v)", s.Key, s.State, r.Steps)
		}
	}
	if r.Steps[0].Title != "Récupération" || r.Steps[0].Detail != "Récupération des sources (branche dev-env)" {
		t.Fatalf("plan title and step detail: %+v", r.Steps[0])
	}
	d, err := a.panelUpdateRun(r.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(d.Log, "[1] Récupération\n") || strings.Contains(d.Log, "\x1b") || d.Offset != d.Size {
		t.Fatalf("log: %q %d/%d", d.Log, d.Offset, d.Size)
	}
	d2, _ := a.panelUpdateRun(r.ID, d.Offset)
	if d2.Log != "" {
		t.Fatalf("nothing new expected: %q", d2.Log)
	}
	info, err := a.panelUpdateInfo()
	if err != nil || info.Running != nil || len(info.Runs) != 1 || info.Mode != "image" || info.RollbackAvailable {
		t.Fatalf("%+v %v", info, err)
	}
}

func TestPanelUpdateFailureAndSingleRun(t *testing.T) {
	a, _ := updateAgent(t, "NAVIRACK_VERSION=src-aaa\n")
	t.Setenv("HANG", "1")
	r, err := a.panelUpdateStart("update", "a", "")
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	if _, err := a.panelUpdateStart("update", "b", ""); err == nil || !strings.Contains(err.Error(), "already running") {
		t.Fatalf("second run accepted: %v", err)
	}
	info, _ := a.panelUpdateInfo()
	if info.Running == nil || info.Running.ID != r.ID {
		t.Fatalf("running: %+v", info.Running)
	}
	// Killed without writing its end (server restarted): interrupted, and a new run may start.
	pid, _ := os.ReadFile(filepath.Join(a.updatesDir(), r.ID, "pid"))
	exec.Command("pkill", "-9", "-s", strings.TrimSpace(string(pid))).Run()
	time.Sleep(300 * time.Millisecond)
	got, _ := a.readRun(r.ID)
	if got.State != "interrupted" {
		t.Fatalf("%+v", got)
	}
	for _, s := range got.Steps {
		if s.Key == "backup" && s.State != "failed" {
			t.Fatalf("running step of an interrupted run: %+v", s)
		}
	}
	t.Setenv("HANG", "")
	t.Setenv("FAIL", "1")
	time.Sleep(1100 * time.Millisecond) // run ids are per second
	r2, err := a.panelUpdateStart("update", "c", "")
	if err != nil {
		t.Fatal(err)
	}
	r2 = waitRun(t, a, r2.ID)
	if r2.State != "failed" || r2.Message != "construction impossible" || *r2.ExitCode != 1 {
		t.Fatalf("%+v", r2)
	}
}

func TestPanelUpdateRollbackNeedsAPreviousVersion(t *testing.T) {
	a, home := updateAgent(t, "NAVIRACK_VERSION=src-aaa\n")
	if _, err := a.panelUpdateStart("rollback", "a", ""); err == nil {
		t.Fatal("rollback without a previous version")
	}
	if _, err := a.panelUpdateStart("rm -rf", "a", ""); err == nil {
		t.Fatal("unknown action accepted")
	}
	backup := filepath.Join(home, "pre.sql.gz")
	os.WriteFile(backup, []byte("x"), 0o600)
	os.WriteFile(filepath.Join(home, "stack.env"), []byte("GSM_VERSION=src-bbb\nGSM_PREVIOUS_VERSION=src-aaa\nGSM_PREVIOUS_BACKUP="+backup+"\n"), 0o644)
	info, _ := a.panelUpdateInfo()
	if !info.RollbackAvailable || info.Version != "src-bbb" {
		t.Fatalf("former GSM_* names: %+v", info)
	}
	if _, err := a.readRun("../../etc"); err == nil {
		t.Fatal("path accepted as a run id")
	}
}

func gitT(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=Dev", "GIT_AUTHOR_EMAIL=d@x", "GIT_COMMITTER_NAME=Dev", "GIT_COMMITTER_EMAIL=d@x")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func TestPanelUpdateCheckListsPendingCommits(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git missing")
	}
	up := t.TempDir()
	gitT(t, up, "init", "-q", "-b", "dev-env")
	gitT(t, up, "commit", "-q", "--allow-empty", "-m", "First")
	src := filepath.Join(t.TempDir(), "src")
	gitT(t, up, "clone", "-q", "--branch", "dev-env", up, src)
	gitT(t, up, "commit", "-q", "--allow-empty", "-m", "Add the Updates page")
	gitT(t, up, "commit", "-q", "--allow-empty", "-m", "Fix the build")
	a, _ := updateAgent(t, "NAVIRACK_VERSION=src-x\nNAVIRACK_SOURCE_DIR="+src+"\n")
	c, err := a.panelUpdateCheck()
	if err != nil {
		t.Fatal(err)
	}
	if c.Mode != "source" || c.Branch != "dev-env" || c.Behind != 2 || c.Diverged || len(c.Commits) != 2 || c.Commits[0].Subject != "Fix the build" {
		t.Fatalf("%+v", c)
	}
	if head := gitT(t, src, "rev-parse", "--short", "HEAD"); head != c.Current {
		t.Fatalf("sources moved: %s %s", head, c.Current)
	}
	info, _ := a.panelUpdateInfo()
	if info.Source == nil || info.Source.Branch != "dev-env" || info.Source.Subject != "First" {
		t.Fatalf("%+v", info.Source)
	}
}

func TestRemoteURLHidesCredentials(t *testing.T) {
	if got := remoteURL("https://x-access-token:secret@github.com/embros-inc/navirack-server.git"); got != "https://github.com/embros-inc/navirack-server.git" {
		t.Fatal(got)
	}
	if got := remoteURL("git@github.com:a/b.git"); got != "git@github.com:a/b.git" {
		t.Fatal(got)
	}
}

func TestPanelUpdateCheckFollowsReleaseTags(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git missing")
	}
	up := t.TempDir()
	gitT(t, up, "init", "-q", "-b", "main")
	gitT(t, up, "commit", "-q", "--allow-empty", "-m", "First release")
	gitT(t, up, "tag", "v1.0.0")
	src := filepath.Join(t.TempDir(), "src")
	gitT(t, up, "clone", "-q", "--branch", "v1.0.0", up, src)
	gitT(t, up, "commit", "-q", "--allow-empty", "-m", "Fix a bug")
	gitT(t, up, "tag", "v1.0.1")
	gitT(t, up, "commit", "-q", "--allow-empty", "-m", "Add a feature")
	gitT(t, up, "tag", "1.1.0")
	gitT(t, up, "commit", "-q", "--allow-empty", "-m", "Not released yet")
	gitT(t, up, "tag", "nightly")
	a, _ := updateAgent(t, "NAVIRACK_VERSION=1.0.0\nNAVIRACK_SOURCE_DIR="+src+"\n")
	c, err := a.panelUpdateCheck()
	if err != nil {
		t.Fatal(err)
	}
	if c.Channel != "tags" || c.Latest != "1.1.0" || c.Behind != 2 || len(c.Releases) != 2 || c.Releases[0].Tag != "1.1.0" || c.Releases[1].Subject != "Fix a bug" {
		t.Fatalf("%+v", c)
	}
	if len(c.Commits) != 2 || c.Commits[0].Subject != "Add a feature" {
		t.Fatalf("commits up to the newest release only: %+v", c.Commits)
	}
	info, _ := a.panelUpdateInfo()
	if info.Source.Channel != "tags" || info.Source.Tag != "v1.0.0" || info.Source.Branch != "" {
		t.Fatalf("%+v", info.Source)
	}
	gitT(t, src, "-c", "advice.detachedHead=false", "checkout", "-q", "1.1.0")
	if c, _ := a.panelUpdateCheck(); c.Behind != 0 || len(c.Releases) != 0 || c.Latest != "1.1.0" {
		t.Fatalf("up to date: %+v", c)
	}
	if !semverLess("v1.9.0", "1.10.0") || semverLess("1.10.0", "v1.9.0") {
		t.Fatal("semver order")
	}
}

// systemd expands "$" in a unit's command ("$$" becomes "$"): the pid file then held "$" and every run
// started from the panel was reported stopped two seconds in, while it went on.
func TestUpdateUnitArgsHoldNoDollar(t *testing.T) {
	dir := t.TempDir()
	for _, a := range unitArgs(dir, "/usr/local/bin/navirack", "update") {
		if strings.Contains(a, "$") {
			t.Fatalf("systemd-run argument %q holds a $", a)
		}
	}
}

func TestSpawnWritesRunScript(t *testing.T) {
	dir := t.TempDir()
	if err := spawnSession(dir, "/bin/true", "update"); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 100; i++ {
		if b, err := os.ReadFile(filepath.Join(dir, "exit")); err == nil && strings.TrimSpace(string(b)) == "0" {
			pid, _ := os.ReadFile(filepath.Join(dir, "pid"))
			if _, err := strconv.Atoi(strings.TrimSpace(string(pid))); err != nil {
				t.Fatalf("pid file holds %q", pid)
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("run did not finish")
}

// A branch rewritten upstream (force push changing commit ids, not the changes) is not local work: the update
// realigns the sources. A commit made on the server is local work: the update refuses.
func TestPanelUpdateCheckTellsARewriteFromLocalWork(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git missing")
	}
	up := t.TempDir()
	gitT(t, up, "init", "-q", "-b", "main")
	write := func(dir, name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(up, "a.txt", "one\n")
	gitT(t, up, "add", "a.txt")
	gitT(t, up, "commit", "-q", "-m", "First (Co-Authored-By: someone)")
	write(up, "b.txt", "two\n")
	gitT(t, up, "add", "b.txt")
	gitT(t, up, "commit", "-q", "-m", "Second")
	src := filepath.Join(t.TempDir(), "src")
	gitT(t, up, "clone", "-q", "--branch", "main", up, src)
	// Upstream rewrites both commits (new messages, same changes), then adds a real one.
	gitT(t, up, "-c", "core.editor=true", "rebase", "-q", "--root", "--exec", "git commit --amend -q -m rewritten")
	write(up, "c.txt", "three\n")
	gitT(t, up, "add", "c.txt")
	gitT(t, up, "commit", "-q", "-m", "Third")
	a, _ := updateAgent(t, "NAVIRACK_VERSION=src-x\nNAVIRACK_SOURCE_DIR="+src+"\n")
	c, err := a.panelUpdateCheck()
	if err != nil {
		t.Fatal(err)
	}
	if c.Diverged || !c.Rewritten || c.Behind != 1 || len(c.Commits) != 1 || c.Commits[0].Subject != "Third" {
		t.Fatalf("rewrite: %+v", c)
	}
	// A commit made on the server is not upstream: the update must not throw it away.
	write(src, "local.txt", "mine\n")
	gitT(t, src, "add", "local.txt")
	gitT(t, src, "commit", "-q", "-m", "Local fix")
	if c, err = a.panelUpdateCheck(); err != nil || !c.Diverged || c.Rewritten {
		t.Fatalf("local work: %+v %v", c, err)
	}
	// A tracked file changed by hand: same.
	gitT(t, src, "reset", "-q", "--hard", "HEAD~1")
	write(src, "a.txt", "edited\n")
	if c, err = a.panelUpdateCheck(); err != nil || !c.Diverged {
		t.Fatalf("edited file: %+v %v", c, err)
	}
}

// A new address given by the panel reaches the command as one argument, and only when it is a host name.
func TestPanelAddressRun(t *testing.T) {
	a, home := updateAgent(t, "NAVIRACK_VERSION=1.0.1\n")
	os.WriteFile(filepath.Join(home, "navirack"), []byte("#!/bin/sh\necho \"$#:$*\"\n"), 0o755)
	for _, bad := range []string{"", "panel", "--forget", "a.b;reboot", "$(id).exemple.ci", "Panel.exemple.ci", "a..ci"} {
		if _, err := a.panelUpdateStart("domain", "a", bad); err == nil {
			t.Fatalf("%q accepted", bad)
		}
	}
	for action, want := range map[string]string{"domain": "2:domain panel.exemple.ci", "domain-forget": "3:domain --forget panel.exemple.ci"} {
		r, err := a.panelUpdateStart(action, "a", "panel.exemple.ci")
		if err != nil {
			t.Fatal(err)
		}
		waitRun(t, a, r.ID)
		if d, _ := a.panelUpdateRun(r.ID, 0); strings.TrimSpace(d.Log) != want || d.Run.Action != action {
			t.Fatalf("%q, want %q (%s)", d.Log, want, d.Run.Action)
		}
	}
}
