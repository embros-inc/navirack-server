package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeRunner answers docker commands from a script and runs real tools (restic) for the rest.
type fakeRunner struct {
	mu       sync.Mutex
	calls    []Cmd
	volume   map[string]string // volume name → host dir
	sql      map[string]string // database → dump content
	imported map[string]string
	pgDump   string
	docker   func(c Cmd) (Result, bool)
	du       func(path string) string
}

func (f *fakeRunner) Run(c Cmd) (Result, error) {
	f.mu.Lock()
	f.calls = append(f.calls, c)
	f.mu.Unlock()
	if c.Name == "du" && f.du != nil {
		c.Stdout.Write([]byte(f.du(c.Args[len(c.Args)-1])))
		return Result{}, nil
	}
	if c.Name == "docker" {
		if f.docker != nil {
			if r, ok := f.docker(c); ok {
				if c.Stdout != nil { // as the real runner: a streamed output is not captured as well
					c.Stdout.Write(r.Stdout)
					r.Stdout = nil
				}
				return r, nil
			}
		}
		a := c.Args
		switch {
		case a[0] == "ps" && contains(a, "label="+legacyLabels.managed+"=true"): // no site under the former names
			return Result{}, nil
		case len(a) >= 5 && a[0] == "volume" && a[1] == "inspect":
			if d, ok := f.volume[a[4]]; ok {
				return Result{Stdout: []byte(d + "\n")}, nil
			}
			return Result{ExitCode: 1, Stderr: []byte("no such volume")}, nil
		case a[0] == "exec" && contains(a, "mariadb-dump"):
			db := a[len(a)-1]
			io.WriteString(c.Stdout, f.sql[db])
			return Result{}, nil
		case a[0] == "exec" && contains(a, "mariadb"):
			b, _ := io.ReadAll(c.Stdin)
			if f.imported == nil {
				f.imported = map[string]string{}
			}
			if string(b) != "DO 0;\n" { // only asks whether the account can sign in
				f.imported[a[len(a)-1]] += string(b)
			}
			return Result{}, nil
		case a[0] == "exec" && contains(a, "pg_dump"):
			io.WriteString(c.Stdout, f.pgDump)
			return Result{}, nil
		}
		return Result{ExitCode: 1, Stderr: []byte("unexpected docker call")}, nil
	}
	if c.Name == "zstd" { // identity "compression" for the test
		io.Copy(c.Stdout, c.Stdin)
		return Result{}, nil
	}
	return execRunner{}.Run(c)
}

func contains(a []string, s string) bool {
	for _, x := range a {
		if x == s {
			return true
		}
	}
	return false
}

func newTestAgent(t *testing.T) (*Agent, *fakeRunner, string) {
	t.Helper()
	data := t.TempDir()
	vol := filepath.Join(data, "volumes", "boutique")
	os.MkdirAll(filepath.Join(vol, "wp-content"), 0o755)
	os.WriteFile(filepath.Join(vol, "index.php"), []byte("<?php echo 'v1';"), 0o644)
	os.WriteFile(filepath.Join(vol, "wp-config.php"), []byte("<?php // config"), 0o644)
	fr := &fakeRunner{volume: map[string]string{"navirack_vol_boutique": vol}, sql: map[string]string{"navirack_boutique": "CREATE TABLE t (id int);\n"}}
	cfg := &Config{Token: strings.Repeat("x", 32), DataDir: data, VolumePattern: "navirack_vol_{slug}", ContainerLabel: "navirack.env",
		WebRoot: "/var/www/html", WPCLIImage: "wordpress:cli", MariaDB: "navirack-mariadb", PanelPostgres: "navirack-postgres-1", DefaultRepoPW: "mot-de-passe-du-depot",
		QuarantineKey: deriveKey("k"), SiteUID: os.Getuid()}
	return &Agent{cfg: cfg, run: fr}, fr, vol
}

func TestResolveRefusesEscapes(t *testing.T) {
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, "a"), 0o755)
	outside := t.TempDir()
	os.Symlink(outside, filepath.Join(root, "a", "evil"))
	for _, p := range []string{"/../etc/passwd", "/a/../../x", "/a/evil/secret", "/a/evil"} {
		full, err := resolve(root, p)
		if p == "/../etc/passwd" || p == "/a/../../x" {
			if err != nil || !strings.HasPrefix(full, root) { // cleaned back under the root
				t.Fatalf("%s: %v %s", p, err, full)
			}
			continue
		}
		if err == nil {
			t.Fatalf("%s should be refused", p)
		}
	}
}

func TestFilesRoundTrip(t *testing.T) {
	root := t.TempDir()
	uid := os.Getuid()
	if err := fsMkdir(root, "/wp-content/uploads", uid); err != nil {
		t.Fatal(err)
	}
	if err := fsWrite(root, "/wp-content/uploads/a.txt", []byte("bonjour"), uid); err != nil {
		t.Fatal(err)
	}
	b, err := fsRead(root, "/wp-content/uploads/a.txt", 1<<20)
	if err != nil || string(b) != "bonjour" {
		t.Fatal(err, string(b))
	}
	if err := fsRename(root, "/wp-content/uploads/a.txt", "/wp-content/uploads/b.txt"); err != nil {
		t.Fatal(err)
	}
	list, _ := fsList(root, "/wp-content/uploads")
	if len(list) != 1 || list[0].Name != "b.txt" || list[0].Size != 7 {
		t.Fatalf("%+v", list)
	}
	if err := fsDelete(root, "/"); err == nil {
		t.Fatal("root deletion must be refused")
	}
	if err := fsDelete(root, "/wp-content"); err != nil {
		t.Fatal(err)
	}
	if st, _ := fsStat(root, "/wp-content"); st != nil {
		t.Fatal("not deleted")
	}
}

// Real restic: back up a site (files + database dump), change it, restore, forget.
func TestBackupRestoreForgetWithRestic(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, fr, vol := newTestAgent(t)
	snap, err := a.backup("boutique", "navirack_boutique", nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(snap.SnapshotRef) < 8 || snap.SizeBytes <= 0 {
		t.Fatalf("%+v", snap)
	}
	os.WriteFile(filepath.Join(vol, "index.php"), []byte("<?php echo 'piraté';"), 0o644)
	os.WriteFile(filepath.Join(vol, "shell.php"), []byte("<?php system($_GET['c']);"), 0o644)
	if err := a.restore("boutique", snap.SnapshotRef, "navirack_boutique", "navirack_boutique", "pw", false, nil); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(filepath.Join(vol, "index.php"))
	if string(b) != "<?php echo 'v1';" {
		t.Fatalf("index.php not restored: %s", b)
	}
	if _, err := os.Stat(filepath.Join(vol, "shell.php")); err == nil {
		t.Fatal("file added after the backup must be gone")
	}
	if !strings.Contains(fr.imported["navirack_boutique"], "CREATE TABLE t") {
		t.Fatal("database dump not imported")
	}
	if strings.Contains(fr.imported["-uroot"], "DROP DATABASE") {
		t.Fatal("a dump cut short must not empty the database")
	}
	// A complete dump: the database is emptied first, so that tables added since the backup do not stay.
	fr.sql["navirack_boutique"] += "\n-- Dump completed on 2026-12-22\n"
	if snap, err = a.backup("boutique", "navirack_boutique", nil); err != nil {
		t.Fatal(err)
	}
	if err := a.restore("boutique", snap.SnapshotRef, "navirack_boutique", "navirack_boutique", "pw", false, nil); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(fr.imported["-uroot"], "DROP DATABASE IF EXISTS `navirack_boutique`") {
		t.Fatal("database not emptied before a full restore")
	}
	if err := a.forget([]string{snap.SnapshotRef}, nil); err != nil {
		t.Fatal(err)
	}
	if err := a.restore("boutique", snap.SnapshotRef, "", "", "", false, nil); err == nil {
		t.Fatal("forgotten snapshot must be gone")
	}
}

func TestCheckTargetCreatesRepositoryAndRejectsWrongPassword(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, _, _ := newTestAgent(t)
	repo := filepath.Join(t.TempDir(), "repo")
	r := a.checkTarget(Target{Provider: "local", Repository: repo, RepoPassword: "secret-one"})
	if !r.OK || !r.Initialized {
		t.Fatalf("%+v", r)
	}
	if r := a.checkTarget(Target{Provider: "local", Repository: repo, RepoPassword: "secret-one"}); !r.OK || r.Initialized {
		t.Fatalf("%+v", r)
	}
	if r := a.checkTarget(Target{Provider: "local", Repository: repo, RepoPassword: "wrong"}); r.OK {
		t.Fatal("wrong password must fail")
	}
}

// The panel snapshot must be readable exactly the way `navirack restore-platform` reads it.
func TestPanelSnapshotReadableByRestorePlatform(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, fr, _ := newTestAgent(t)
	fr.pgDump = "PGDMP-fake-dump"
	os.WriteFile(filepath.Join(a.cfg.DataDir, "secrets.env"), []byte("APP_KEY=abc\n"), 0o600)
	s, err := a.backupPanel(nil)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(s.SnapshotRef, "+") {
		t.Fatal(s.SnapshotRef)
	}
	tg, _ := a.defaultTarget()
	for _, c := range []struct{ tag, file, want string }{{"navirack-panel,secrets", "/secrets.env", "APP_KEY=abc"}, {"navirack-panel,db", "/navirack.dump", "PGDMP-fake-dump"}} {
		cmd := exec.Command("restic", "dump", "--tag", c.tag, "latest", c.file)
		cmd.Env = append(os.Environ(), a.resticEnv(tg)...)
		out, err := cmd.Output()
		if err != nil || !strings.Contains(string(out), c.want) {
			t.Fatalf("%s: %v %q", c.tag, err, out)
		}
	}
}

func TestToolContainerCommand(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "ps" {
			return Result{Stdout: []byte("abc123\n")}, true
		}
		if c.Args[0] == "run" {
			return Result{Stdout: []byte("6.8.3\n")}, true
		}
		return Result{}, false
	}
	if _, err := a.wp("boutique", time.Minute, "core", "version"); err != nil {
		t.Fatal(err)
	}
	last := strings.Join(fr.calls[len(fr.calls)-1].Args, " ")
	for _, want := range []string{"--volumes-from abc123", "--network container:abc123", "--cap-drop ALL", "--security-opt no-new-privileges", "wordpress:cli wp --path=/var/www/html core version"} {
		if !strings.Contains(last, want) {
			t.Fatalf("missing %q in %s", want, last)
		}
	}
	if err := a.wpSetPassword("boutique", "awa", "Secret-Pa55"); err != nil {
		t.Fatal(err)
	}
	c := fr.calls[len(fr.calls)-1]
	if strings.Contains(strings.Join(c.Args, " "), "Secret-Pa55") {
		t.Fatal("password must never be on the command line")
	}
	if b, _ := io.ReadAll(c.Stdin); string(b) != "Secret-Pa55\n" {
		t.Fatal("password must go through stdin")
	}
	if _, err := a.volumePath("../etc"); err == nil {
		t.Fatal("invalid slug must be refused")
	}
}

func TestParsers(t *testing.T) {
	apt := "Listing...\nopenssl/stable-security 3.0.15 amd64 [upgradable from: 3.0.14]\ncurl/stable 7.88 amd64 [upgradable from: 7.87]\nlibc6/stable-security,stable 2.36 amd64 [upgradable from: 2.35]\n"
	if n, s := parseAptUpgradable([]byte(apt)); n != 3 || s != 2 {
		t.Fatalf("%d %d", n, s)
	}
	j := `{"MESSAGE":"Accepted publickey for deploy from 41.202.219.10 port 51234 ssh2: ED25519 SHA256:x","__REALTIME_TIMESTAMP":"1764421200000000"}
{"MESSAGE":"Failed password for root from 203.0.113.45 port 2222 ssh2","__REALTIME_TIMESTAMP":"1764421201000000"}
{"MESSAGE":"Failed password for invalid user oracle from 198.51.100.7 port 4444 ssh2","__REALTIME_TIMESTAMP":"1764421202000000"}
{"MESSAGE":"Invalid user test from 198.51.100.7 port 4445","__REALTIME_TIMESTAMP":"1764421203000000"}
{"MESSAGE":"Connection closed by 1.2.3.4 port 1","__REALTIME_TIMESTAMP":"1764421204000000"}`
	ev := parseJournal([]byte(j))
	if len(ev) != 4 || ev[0].Kind != "success" || ev[0].Method != "publickey" || ev[1].Kind != "failure" || ev[2].User != "oracle" || ev[3].Kind != "invalid_user" {
		t.Fatalf("%+v", ev)
	}
	if ev[0].At != "2025-11-29T13:00:00Z" {
		t.Fatal(ev[0].At)
	}
	d := `[{"events_count":12,"decisions":[{"id":42,"origin":"crowdsec","scenario":"crowdsecurity/ssh-bf","value":"203.0.113.45","duration":"3h59m","type":"ban"}]}]`
	ds := parseDecisions([]byte(d), time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC))
	if len(ds) != 1 || ds[0].ID != "42" || ds[0].Until != "2026-11-29T15:59:00Z" || ds[0].Events != 12 {
		t.Fatalf("%+v", ds)
	}
	root := t.TempDir()
	os.WriteFile(filepath.Join(root, "x.php"), []byte("bad"), 0o644)
	c := parseClamscan([]byte(root+"/x.php: Php.Webshell-1 FOUND\n"), root, root)
	if len(c) != 1 || c[0].Path != "/x.php" || c[0].Signature != "Php.Webshell-1" || len(c[0].Sha256) != 64 {
		t.Fatalf("%+v", c)
	}
}

func TestQuarantineRoundTrip(t *testing.T) {
	a, _, vol := newTestAgent(t)
	os.WriteFile(filepath.Join(vol, "shell.php"), []byte("<?php evil();"), 0o644)
	ref, err := a.quarantine("boutique", "/shell.php")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(vol, "shell.php")); err == nil {
		t.Fatal("file must leave the site")
	}
	enc, _ := os.ReadFile(filepath.Join(a.cfg.DataDir, "quarantine", ref+".bin"))
	if bytes.Contains(enc, []byte("evil")) {
		t.Fatal("quarantine must be encrypted")
	}
	if err := a.restoreQuarantined("boutique", ref, "/shell.php"); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "shell.php")); string(b) != "<?php evil();" {
		t.Fatal("not restored")
	}
}

func TestArchiveLogs(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	a.cfg.Engine.ProxyMode = "coolify" // interconnection: Coolify's proxy serves the sites (default: navirack-proxy)
	if (EngineConfig{}).withDefaults().proxyContainer() != "navirack-proxy" {
		t.Fatal("Navirack's own proxy by default")
	}
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "logs" && c.Args[len(c.Args)-1] == "coolify-proxy" {
			return Result{Stdout: []byte("GET / 200\nGET /wp-login.php 403\n")}, true
		}
		if c.Args[0] == "logs" {
			return Result{ExitCode: 1, Stderr: []byte("No such container")}, true
		}
		return Result{}, false
	}
	old := fr.docker
	_ = old
	list, err := a.archiveLogs("2026-11-28")
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, l := range list {
		names = append(names, l.Name)
	}
	if !contains(names, "proxy") || contains(names, "panel") {
		t.Fatalf("%v", names)
	}
	p := filepath.Join(a.cfg.DataDir, "archives", "2026", "11", "proxy-2026-11-28.log.zst")
	if _, err := os.Stat(p); err != nil {
		t.Fatal(err)
	}
	if err := a.deleteArchives([]struct{ Day, Name string }{{"2026-11-28", "proxy"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(p); err == nil {
		t.Fatal("not deleted")
	}
	if err := a.deleteArchives([]struct{ Day, Name string }{{"2026-11-28", "../../etc"}}); err == nil {
		t.Fatal("traversal must be refused")
	}
}

func TestHTTPAuthAndDispatch(t *testing.T) {
	a, _, _ := newTestAgent(t)
	srv := httptest.NewServer(a.handler())
	defer srv.Close()
	post := func(token, body string) (int, reply) {
		req, _ := http.NewRequest("POST", srv.URL+"/v1/call", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var r reply
		json.NewDecoder(res.Body).Decode(&r)
		return res.StatusCode, r
	}
	if code, _ := post("wrong", `{"method":"fsList"}`); code != 401 {
		t.Fatal(code)
	}
	if _, r := post(a.cfg.Token, `{"method":"nope"}`); r.OK || !strings.Contains(r.Error, "unknown method") {
		t.Fatalf("%+v", r)
	}
	if _, r := post(a.cfg.Token, `{"method":"fsList","args":{"envSlug":"boutique","path":"/"}}`); !r.OK {
		t.Fatalf("%+v", r)
	}
	if _, r := post(a.cfg.Token, `{"method":"fsWrite","args":{"envSlug":"boutique","path":"/hello.txt","data":"Ym9uam91cg=="}}`); !r.OK {
		t.Fatalf("%+v", r)
	}
	if _, r := post(a.cfg.Token, `{"method":"fsRead","args":{"envSlug":"boutique","path":"/hello.txt"}}`); !r.OK || r.Result != "Ym9uam91cg==" {
		t.Fatalf("%+v", r)
	}
}

func TestBackgroundWrapsWithNiceAndIonice(t *testing.T) {
	name, args := background(Cmd{Name: "restic", Args: []string{"backup", "/x"}})
	if _, err := exec.LookPath("nice"); err == nil && !strings.HasSuffix(name, "nice") {
		t.Fatalf("nice not used: %s %v", name, args)
	}
	joined := strings.Join(args, " ")
	if !strings.HasSuffix(joined, "restic backup /x") {
		t.Fatalf("command lost: %s", joined)
	}
	if _, err := exec.LookPath("ionice"); err == nil && !strings.Contains(joined, "-c 3 restic") {
		t.Fatalf("idle I/O class missing: %s", joined)
	}
	// Real run through the wrapper still works.
	r, err := execRunner{}.Run(Cmd{Name: "echo", Args: []string{"ok"}, Background: true})
	if err != nil || strings.TrimSpace(string(r.Stdout)) != "ok" {
		t.Fatalf("%v %q", err, r.Stdout)
	}
}
