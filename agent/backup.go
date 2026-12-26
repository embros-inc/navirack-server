package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Target is the backup destination sent by the panel (restic repository + credentials).
type Target struct {
	ID           int    `json:"id"`
	Provider     string `json:"provider"`
	Repository   string `json:"repository"`
	RepoPassword string `json:"repoPassword"`
	AccessKey    string `json:"accessKey"`
	SecretKey    string `json:"secretKey"`
	Region       string `json:"region"`
}

func (a *Agent) defaultTarget() (*Target, error) {
	if a.cfg.DefaultRepoPW == "" {
		return nil, errors.New("no backup destination: AGENT_REPO_PASSWORD is not set for the local repository")
	}
	return &Target{Provider: "local", Repository: filepath.Join(a.cfg.DataDir, "backups", "restic", "default"), RepoPassword: a.cfg.DefaultRepoPW}, nil
}

func (a *Agent) resticEnv(t *Target) []string {
	env := []string{"RESTIC_REPOSITORY=" + t.Repository, "RESTIC_PASSWORD=" + t.RepoPassword,
		"RESTIC_CACHE_DIR=" + filepath.Join(a.cfg.DataDir, "agent", "restic-cache")}
	if t.AccessKey != "" {
		env = append(env, "AWS_ACCESS_KEY_ID="+t.AccessKey, "AWS_SECRET_ACCESS_KEY="+t.SecretKey)
	}
	if t.Region != "" {
		env = append(env, "AWS_DEFAULT_REGION="+t.Region)
	}
	return env
}

var (
	errRepositoryBusy = errors.New("the backup repository is busy, try again later")
	repositoryPoll    = 500 * time.Millisecond
	// How long each command waits for the repository to be free ("tag": not at all).
	repositoryWait = map[string]time.Duration{"forget": 10 * time.Minute, "check": 2 * time.Hour}
)

// holdRepository waits for the repository to be free for this command, and returns its release. restic does not wait: a
// prune or a check fails while a backup or a restore reads or writes the repository, and the other way round.
//
// The commands that need the repository for themselves never queue in front of the others: they try until it is free,
// and give up as busy (their callers try again later), so that a restore never waits for a prune that has not started.
func (a *Agent) holdRepository(t *Target, command string) (func(), error) {
	a.repoMu.Lock()
	if a.repos == nil {
		a.repos = map[string]*sync.RWMutex{}
	}
	l := a.repos[t.Repository]
	if l == nil {
		l = &sync.RWMutex{}
		a.repos[t.Repository] = l
	}
	a.repoMu.Unlock()
	switch command {
	case "unlock", "init", "version": // take no lock
		return func() {}, nil
	case "forget", "check", "tag":
		for end := time.Now().Add(repositoryWait[command]); !l.TryLock(); time.Sleep(repositoryPoll) {
			if !time.Now().Before(end) {
				return nil, errRepositoryBusy
			}
		}
		return l.Unlock, nil
	}
	l.RLock()
	return l.RUnlock, nil
}

// waitForLock is the option that makes restic wait for another server's lock on a shared repository (restic 0.16+).
func (a *Agent) waitForLock(command string) []string {
	if command == "unlock" || command == "init" || command == "version" {
		return nil
	}
	a.retryLock.Do(func() {
		r, err := a.must(Cmd{Name: "restic", Args: []string{"version"}, Timeout: 20 * time.Second})
		var major, minor int
		if err == nil {
			_, err = fmt.Sscanf(string(r), "restic %d.%d", &major, &minor)
		}
		a.canRetry = err == nil && (major > 0 || minor >= 16)
	})
	if !a.canRetry {
		return nil
	}
	return []string{"--retry-lock", "30m"}
}

func (a *Agent) restic(t *Target, timeout time.Duration, args ...string) ([]byte, error) {
	return a.resticTold(t, timeout, nil, args...)
}

// resticTold is restic with its progress told as it goes (commands run with --json only).
func (a *Agent) resticTold(t *Target, timeout time.Duration, tell func(int), args ...string) ([]byte, error) {
	if len(args) > 0 {
		release, err := a.holdRepository(t, args[0])
		if err != nil {
			return nil, err
		}
		defer release()
		args = append(a.waitForLock(args[0]), args...)
	}
	args = append(a.backupRateArgs(), args...)
	restoring := slices.Contains(args, "restore")
	// Restores are urgent (a site is waiting); everything else runs in the background priority class.
	// restic's memory grows with the repository (index, pack buffers): far beyond the agent's limit, so it always
	// runs in a scope of its own.
	c := Cmd{Name: "restic", Args: args, Env: a.resticEnv(t), Timeout: timeout, Background: !restoring, OwnScope: true}
	if tell == nil {
		return a.must(c)
	}
	// Without a terminal restic only tells its progress when asked for a rate: here once a second.
	out := &resticOutput{tell: tell}
	c.Env, c.Stdout = append(c.Env, "RESTIC_PROGRESS_FPS=1"), out
	rest, err := a.must(c)
	return append(out.bytes(), rest...), err
}

// dropStaleLocks removes the locks left by a restic that was killed (power cut, crash, reboot). One left by a prune
// stops every later backup; one left by a backup stops every later prune, and the disk fills up. "restic unlock" only
// removes locks whose process is gone or that were not refreshed for 30 minutes: work in progress keeps its own.
func (a *Agent) dropStaleLocks(t *Target) {
	if _, err := a.restic(t, 2*time.Minute, "unlock", "--quiet"); err != nil {
		log.Printf("backup repository %s: stale locks not checked: %v", t.Repository, err)
	}
}

// target returns the destination to work with (the agent's own repository by default), free of stale locks.
func (a *Agent) target(t *Target) (*Target, error) {
	if t == nil || t.Repository == "" {
		d, err := a.defaultTarget()
		if err != nil {
			return nil, err
		}
		if _, err := a.ensureRepo(d); err != nil {
			return nil, err
		}
		a.dropStaleLocks(d)
		return d, nil
	}
	a.dropStaleLocks(t)
	return t, nil
}

type checkResult struct {
	OK          bool   `json:"ok"`
	Detail      string `json:"detail"`
	Initialized bool   `json:"initialized,omitempty"`
}

// ensureRepo opens the repository, creating it when the location is empty.
func (a *Agent) ensureRepo(t *Target) (bool, error) {
	r, err := a.run.Run(Cmd{Name: "restic", Args: []string{"cat", "config"}, Env: a.resticEnv(t), Timeout: 2 * time.Minute, OwnScope: true})
	if err != nil {
		return false, err
	}
	if r.ExitCode == 0 {
		return false, nil
	}
	msg := string(r.Stderr)
	if strings.Contains(msg, "Is there a repository") || strings.Contains(msg, "unable to open config file") || strings.Contains(msg, "repository does not exist") {
		if t.Provider == "local" {
			_ = os.MkdirAll(filepath.Dir(t.Repository), 0o700)
		}
		if _, err := a.restic(t, 2*time.Minute, "init"); err != nil {
			return false, err
		}
		return true, nil
	}
	return false, fmt.Errorf("%s", strings.TrimSpace(msg))
}

func (a *Agent) checkTarget(t Target) checkResult {
	created, err := a.ensureRepo(&t)
	if err != nil {
		return checkResult{OK: false, Detail: err.Error()}
	}
	if created {
		return checkResult{OK: true, Detail: "Dépôt créé et accessible : " + t.Repository, Initialized: true}
	}
	return checkResult{OK: true, Detail: "Dépôt accessible : " + t.Repository}
}

type snapshotResult struct {
	SnapshotRef string `json:"snapshotRef"`
	SizeBytes   int64  `json:"sizeBytes"`
	// AddedBytes is what this backup really stored (restic keeps each piece of data once), compressed.
	AddedBytes int64 `json:"addedBytes"`
}

func parseSummary(out []byte) (snapshotResult, error) {
	sc := bufio.NewScanner(bytes.NewReader(out))
	sc.Buffer(make([]byte, 1<<20), 1<<24)
	for sc.Scan() {
		var m struct {
			MessageType     string `json:"message_type"`
			SnapshotID      string `json:"snapshot_id"`
			TotalBytes      int64  `json:"total_bytes_processed"`
			DataAdded       int64  `json:"data_added"`
			DataAddedPacked *int64 `json:"data_added_packed"`
		}
		if json.Unmarshal(sc.Bytes(), &m) == nil && m.MessageType == "summary" && m.SnapshotID != "" {
			// Older restic (Debian 12 ships 0.14) only reports the size before compression.
			added := m.DataAdded
			if m.DataAddedPacked != nil {
				added = *m.DataAddedPacked
			}
			return snapshotResult{SnapshotRef: m.SnapshotID, SizeBytes: m.TotalBytes, AddedBytes: added}, nil
		}
	}
	return snapshotResult{}, errors.New("restic did not report a snapshot")
}

func (a *Agent) stagingDir(name string) (string, error) {
	d := filepath.Join(a.cfg.DataDir, "agent", "staging", name)
	if err := os.MkdirAll(d, 0o700); err != nil {
		return "", err
	}
	return d, nil
}

// backup saves the environment volume and, when there are some, a dump of its MariaDB database and of its own
// PostgreSQL database (the one added next to the site). Redis is a cache: it is not saved.
func (a *Agent) backup(slug string, dbName string, t *Target) (snapshotResult, error) {
	vol, err := a.volumePath(slug)
	if err != nil {
		return snapshotResult{}, err
	}
	tg, err := a.target(t)
	if err != nil {
		return snapshotResult{}, err
	}
	paths := []string{vol}
	a.progress.at(slug, "dump", -1)
	if dbName != "" {
		st, err := a.stagingDir(slug)
		if err != nil {
			return snapshotResult{}, err
		}
		dump := filepath.Join(st, "db.sql")
		if err := a.dumpToFile(dbName, dump); err != nil {
			return snapshotResult{}, err
		}
		defer os.Remove(dump)
		paths = append(paths, dump)
	}
	if has, err := a.hasPostgres(slug); err != nil {
		return snapshotResult{}, err
	} else if has {
		st, err := a.stagingDir(slug)
		if err != nil {
			return snapshotResult{}, err
		}
		dump := filepath.Join(st, pgDumpName)
		defer os.Remove(dump)
		if err := a.dumpPostgres(slug, dump); err != nil {
			return snapshotResult{}, err
		}
		paths = append(paths, dump)
	}
	args := append([]string{"backup", "--json", "--host", "navirack", "--tag", "navirack", "--tag", "env=" + slug}, paths...)
	a.progress.at(slug, "store", -1)
	out, err := a.resticTold(tg, 6*time.Hour, func(pct int) { a.progress.at(slug, "store", pct) }, args...)
	if err != nil {
		return snapshotResult{}, err
	}
	a.retagLegacySnapshots(tg)
	return parseSummary(out)
}

type snapshotInfo struct {
	ID    string   `json:"id"`
	Paths []string `json:"paths"`
	Tags  []string `json:"tags"`
}

func (a *Agent) snapshot(tg *Target, ref string) (snapshotInfo, error) {
	out, err := a.restic(tg, 2*time.Minute, "snapshots", "--json", ref)
	if err != nil {
		return snapshotInfo{}, err
	}
	var list []snapshotInfo
	if err := json.Unmarshal(out, &list); err != nil || len(list) == 0 {
		return snapshotInfo{}, fmt.Errorf("snapshot %s not found", ref)
	}
	return list[0], nil
}

// roomToRestore refuses a restore the disk cannot hold, before anything of the site is touched: the backup is first
// copied aside, then takes the place of the site's files. Stopped halfway, it would leave the site without its files.
func (a *Agent) roomToRestore(tg *Target, ref, vol string) error {
	size, err := a.snapshotSize(tg, ref)
	if err != nil {
		return nil // no statistics: the restore itself will tell
	}
	_, current, err := treeStats(vol)
	if err != nil {
		current = 0 // a file of the running site went away meanwhile: count without what the restore frees
	}
	return roomFor(size, current, filepath.Join(a.cfg.DataDir, "agent"), vol)
}

// roomFor: size to restore, size the site has now, folder of the copy set aside, folder of the site.
func roomFor(size, current int64, aside, vol string) error {
	const margin = 512 << 20
	grows := max(size-current, 0)
	var needAside, needVol int64 = size + size/10 + margin, grows + margin
	if sameFileSystem(aside, vol) {
		needAside += grows
		needVol = 0
	}
	for _, c := range []struct {
		dir  string
		need int64
	}{{aside, needAside}, {vol, needVol}} {
		if free, err := freeBytes(c.dir); err == nil && free < c.need {
			return fmt.Errorf("not enough free disk to restore: %d MB needed, %d MB free (the site was not touched)", c.need>>20, free>>20)
		}
	}
	return nil
}

// roomToReplace refuses to replace the files of vol with those of src when the disk cannot hold them, before the first
// one is removed: an import or a copy stopped halfway leaves the site without its files.
func roomToReplace(src, vol string) error {
	_, size, err := treeStats(src)
	if err != nil {
		return nil // the copy itself will tell
	}
	_, current, err := treeStats(vol)
	if err != nil {
		current = 0
	}
	need := max(size-current, 0) + 256<<20
	if free, err := freeBytes(vol); err == nil && free < need {
		return fmt.Errorf("not enough free disk: %d MB needed, %d MB free (the site was not touched)", need>>20, free>>20)
	}
	return nil
}

func sameFileSystem(a, b string) bool {
	var x, y syscall.Stat_t
	return syscall.Stat(a, &x) == nil && syscall.Stat(b, &y) == nil && x.Dev == y.Dev
}

// restore puts the snapshot back in place of the current files (and database), on the same or a
// new server: files are restored aside first, then swapped in. With create, the volume is made when it does not exist
// (a lost server rebuilt on a new one: the site has not been deployed there yet).
func (a *Agent) restore(slug, ref, dbName, dbUser, dbPassword string, create bool, t *Target) error {
	if !regexpHex.MatchString(ref) {
		return errors.New("invalid snapshot reference")
	}
	if dbName != "" && dbPassword == "" {
		return errNoAccount // before anything is emptied
	}
	if dbName != "" {
		if err := a.signIn(dbName, dbUser, dbPassword); err != nil {
			return err
		}
	}
	if create {
		if err := checkSlug(slug); err != nil {
			return err
		}
		if err := a.ensureVolume(a.volumeName(slug), slug); err != nil {
			return err
		}
	}
	vol, err := a.volumePath(slug)
	if err != nil {
		return err
	}
	tg, err := a.target(t)
	if err != nil {
		return err
	}
	snap, err := a.snapshot(tg, ref)
	if err != nil {
		return err
	}
	if err := a.roomToRestore(tg, ref, vol); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(filepath.Join(a.cfg.DataDir, "agent"), "restore-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	a.progress.at(slug, "read", -1)
	if _, err := a.restic(tg, 6*time.Hour, "restore", ref, "--target", tmp); err != nil {
		return err
	}
	var filesSrc, dumpSrc, pgSrc string
	for _, p := range snap.Paths {
		switch {
		case strings.HasSuffix(p, "/db.sql"):
			dumpSrc = filepath.Join(tmp, p)
		case strings.HasSuffix(p, "/"+pgDumpName):
			pgSrc = filepath.Join(tmp, p)
		default:
			filesSrc = filepath.Join(tmp, p)
		}
	}
	if filesSrc == "" {
		return errors.New("snapshot without site files")
	}
	a.progress.at(slug, "files", -1)
	if err := emptyDir(vol, nil); err != nil {
		return err
	}
	if err := copyTree(filesSrc, vol, nil); err != nil {
		return err
	}
	// The site's folder itself: in a volume just created it belongs to root, and the site could no longer write there.
	if err := copyDirAccess(filesSrc, vol); err != nil {
		return err
	}
	if dbName != "" && dumpSrc != "" {
		a.progress.at(slug, "database", -1)
		f, err := os.Open(dumpSrc)
		if err != nil {
			return err
		}
		defer f.Close()
		// Emptied first, so that tables, views and routines created since the backup do not stay. Only with a
		// complete dump; the panel has taken a safety backup of the current state before.
		if complete, err := dumpIsComplete(f); err != nil {
			return err
		} else if complete {
			if err := a.recreateDatabase(dbName); err != nil {
				return err
			}
		}
		if err := a.importAs(dbName, dbUser, dbPassword, a.progress.file(slug, "database", f)); err != nil {
			return err
		}
	}
	if pgSrc != "" {
		return a.restorePostgres(slug, pgSrc)
	}
	return nil
}

func (a *Agent) forget(refs []string, t *Target) error {
	if len(refs) == 0 {
		return nil
	}
	for _, r := range refs {
		if !regexpHex.MatchString(r) {
			return fmt.Errorf("invalid snapshot reference %q", r)
		}
	}
	tg, err := a.target(t)
	if err != nil {
		return err
	}
	_, err = a.restic(tg, 3*time.Hour, append([]string{"forget", "--prune"}, refs...)...)
	return err
}

// backupPanel saves the panel database and its secrets as two snapshots tagged navirack-panel
// (+ db / secrets): `restic dump --tag navirack-panel,secrets latest /secrets.env` reads them back.
func (a *Agent) backupPanel(t *Target) (snapshotResult, error) {
	tg, err := a.target(t)
	if err != nil {
		return snapshotResult{}, err
	}
	// The dump goes to a file, never to the agent's memory: a large panel database got the agent killed.
	st, err := a.stagingDir("panel")
	if err != nil {
		return snapshotResult{}, err
	}
	dumpPath := filepath.Join(st, "navirack.dump")
	df, err := os.OpenFile(dumpPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
	if err != nil {
		return snapshotResult{}, err
	}
	defer os.Remove(dumpPath)
	defer df.Close()
	if _, err := a.must(Cmd{Name: "docker", Args: []string{"exec", a.cfg.PanelPostgres, "pg_dump", "-Fc", "-U", a.cfg.PanelDB, a.cfg.PanelDB}, Stdout: df, Timeout: time.Hour}); err != nil {
		return snapshotResult{}, err
	}
	if fi, err := df.Stat(); err != nil || fi.Size() == 0 {
		return snapshotResult{}, errors.New("empty panel database dump")
	}
	if _, err := df.Seek(0, 0); err != nil {
		return snapshotResult{}, err
	}
	secrets, err := os.ReadFile(filepath.Join(a.cfg.DataDir, "secrets.env"))
	if err != nil {
		return snapshotResult{}, err
	}
	release, err := a.holdRepository(tg, "backup")
	if err != nil {
		return snapshotResult{}, err
	}
	defer release()
	wait := a.waitForLock("backup")
	db, err := a.must(Cmd{Name: "restic", Args: append(slices.Clone(wait), "backup", "--json", "--host", "navirack", "--tag", "navirack-panel", "--tag", "db", "--stdin", "--stdin-filename", "navirack.dump"), Background: true,
		Env: a.resticEnv(tg), Stdin: df, Timeout: time.Hour})
	if err != nil {
		return snapshotResult{}, err
	}
	sdb, err := parseSummary(db)
	if err != nil {
		return snapshotResult{}, err
	}
	sec, err := a.must(Cmd{Name: "restic", Args: append(slices.Clone(wait), "backup", "--json", "--host", "navirack", "--tag", "navirack-panel", "--tag", "secrets", "--stdin", "--stdin-filename", "secrets.env"), Background: true,
		Env: a.resticEnv(tg), Stdin: bytes.NewReader(secrets), Timeout: 10 * time.Minute})
	if err != nil {
		return snapshotResult{}, err
	}
	ssec, err := parseSummary(sec)
	if err != nil {
		return snapshotResult{}, err
	}
	return snapshotResult{SnapshotRef: sdb.SnapshotRef + "+" + ssec.SnapshotRef, SizeBytes: sdb.SizeBytes + ssec.SizeBytes}, nil
}
