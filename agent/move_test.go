package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func sealed(t *testing.T, key []byte, context string, plain []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	w, err := newSealWriter(&b, key, context)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write(plain); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestSealRefusesWhatChanged(t *testing.T) {
	key := bytes.Repeat([]byte{7}, 32)
	plain := make([]byte, 3*sealChunk+17)
	rand.New(rand.NewSource(1)).Read(plain)
	for _, size := range []int{0, 1, sealChunk, sealChunk + 1, len(plain)} {
		got, err := io.ReadAll(newSealReader(bytes.NewReader(sealed(t, key, "a", plain[:size])), key, "a"))
		if err != nil || !bytes.Equal(got, plain[:size]) {
			t.Fatalf("%d bytes: %v", size, err)
		}
	}
	s := sealed(t, key, "a", plain)
	chunk := 4 + sealChunk + 16
	bad := map[string][]byte{
		"changed":  append(append(append([]byte{}, s[:100]...), s[100]^1), s[101:]...),
		"cut":      s[:sealSalt+2*chunk],
		"cut in":   s[:len(s)-3],
		"swapped":  append(append(append(append([]byte{}, s[:sealSalt]...), s[sealSalt+chunk:sealSalt+2*chunk]...), s[sealSalt:sealSalt+chunk]...), s[sealSalt+2*chunk:]...),
		"repeated": append(append(append([]byte{}, s[:sealSalt+chunk]...), s[sealSalt:sealSalt+chunk]...), s[sealSalt+chunk:]...),
	}
	early := append([]byte{}, s[:sealSalt+chunk]...)
	early[sealSalt] |= 0x80 // says it is the last chunk
	bad["ended early"] = early
	for name, b := range bad {
		if _, err := io.ReadAll(newSealReader(bytes.NewReader(b), key, "a")); err == nil {
			t.Fatalf("%s: accepted", name)
		}
	}
	if _, err := io.ReadAll(newSealReader(bytes.NewReader(s), key, "b")); err == nil {
		t.Fatal("answer to another request accepted")
	}
	if _, err := io.ReadAll(newSealReader(bytes.NewReader(s), bytes.Repeat([]byte{8}, 32), "a")); err == nil {
		t.Fatal("other key accepted")
	}
}

// The panel (apps/api/src/lib/seal.test.ts) opens this same file.
func TestSealSharedWithThePanel(t *testing.T) {
	b, err := os.ReadFile("testdata/seal.json")
	if err != nil {
		t.Fatal(err)
	}
	var g struct {
		Key, Sealed   []byte
		Context, Text string
		Repeat        int
	}
	if err := json.Unmarshal(b, &g); err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(newSealReader(bytes.NewReader(g.Sealed), g.Key, g.Context))
	if err != nil || string(got) != strings.Repeat(g.Text, g.Repeat) {
		t.Fatal(err, len(got))
	}
}

// oldServer answers as the panel of the old server does, with its agent behind it. limit cuts an answer after so many bytes.
type oldServer struct {
	*httptest.Server
	a        *Agent
	key      []byte
	limit    atomic.Int64
	requests atomic.Int64
	db       string
	ops      func(op string)
}

func newOldServer(t *testing.T, a *Agent) *oldServer {
	o := &oldServer{a: a, key: bytes.Repeat([]byte{9}, 32), db: "navirack_boutique"}
	o.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		o.requests.Add(1)
		b, err := io.ReadAll(newSealReader(r.Body, o.key, "request|"+r.Header.Get("X-Navirack-Transfer")))
		if err != nil {
			writeJSON(w, 403, reply{Error: "refused"})
			return
		}
		var q struct {
			Op, Nonce, Peer, Kind, Action, Dump string
			Env, Svc                            int
			Volume                              string
			Offset                              int64
			Items                               []moveItem
		}
		if err := json.Unmarshal(b, &q); err != nil || (q.Env != 4 && q.Svc != 4) || q.Peer != strings.Repeat("p", 40) {
			writeJSON(w, 403, reply{Error: "refused"})
			return
		}
		if o.ops != nil {
			o.ops(q.Op)
		}
		x := Args{EnvSlug: "boutique", Move: moveSpec{Key: o.key, Context: "answer|" + q.Nonce, Items: q.Items, Dump: q.Dump, Offset: q.Offset}}
		if q.Svc != 0 {
			x.EnvSlug, x.SvcSlug, x.Move.Volume = "", "svc-n8n-ab12cd", q.Volume
		}
		if q.Op == "dump" {
			d, err := o.a.moveDumpCall("boutique", o.db, q.Kind, q.Action, q.Dump)
			if err != nil {
				writeJSON(w, 422, reply{Error: err.Error()})
				return
			}
			b, _ := json.Marshal(d)
			w.Write(sealed(t, o.key, x.Move.Context, b))
			return
		}
		raw, _ := json.Marshal(x)
		body, _, err := o.a.openStream(map[string]string{"list": "moveList", "files": "moveFiles", "dumpRead": "moveDumpRead"}[q.Op], raw)
		if err != nil {
			writeJSON(w, 422, reply{Error: err.Error()})
			return
		}
		defer body.Close()
		w.WriteHeader(200)
		if n := o.limit.Load(); n > 0 {
			io.CopyN(w, body, n)
			w.(http.Flusher).Flush()
			panic(http.ErrAbortHandler)
		}
		io.Copy(w, body)
	}))
	t.Cleanup(o.Close)
	return o
}

func (o *oldServer) spec() moveSpec {
	return moveSpec{Key: o.key, URL: o.URL, ID: "t1", Peer: strings.Repeat("p", 40), Remote: 4}
}

func moveSetup(t *testing.T) (*oldServer, string, *Agent, *fakeRunner, string) {
	t.Helper()
	t.Setenv("AGENT_SSRF_ALLOW", "127.0.0.0/8")
	pause, poll := movePause, movePoll
	movePause, movePoll = func(int) time.Duration { return time.Millisecond }, 5*time.Millisecond
	t.Cleanup(func() { movePause, movePoll = pause, poll })
	src, sf, from := newTestAgent(t)
	sf.sql["navirack_boutique"] = "CREATE TABLE t (id int);\n-- Dump completed on 2026-12-26\n"
	sf.docker = func(c Cmd) (Result, bool) {
		if contains(c.Args, "mariadb") && contains(c.Args, "-N") {
			return Result{Stdout: []byte("1000\n")}, true
		}
		return Result{}, false
	}
	dst, df, to := newTestAgent(t)
	return newOldServer(t, src), from, dst, df, to
}

func write(t *testing.T, root, name, content string, mode os.FileMode) {
	t.Helper()
	p := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
	os.Chmod(p, mode)
	old := time.Unix(1700000000, 123456789)
	os.Chtimes(p, old, old)
}

// snapshot describes a tree: names, types, rights, dates, contents.
func snapshot(t *testing.T, root string) map[string]string {
	t.Helper()
	m := map[string]string{}
	err := filepath.Walk(root, func(p string, fi os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		switch {
		case fi.IsDir():
			m[rel] = "d " + fi.Mode().String()
		case fi.Mode()&os.ModeSymlink != 0:
			l, _ := os.Readlink(p)
			m[rel] = "l " + l
		case fi.Mode().IsRegular():
			b, _ := os.ReadFile(p)
			m[rel] = "f " + fi.Mode().String() + " " + fi.ModTime().UTC().String() + " " + string(b)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func sameTree(t *testing.T, from, to string) {
	t.Helper()
	a, b := snapshot(t, from), snapshot(t, to)
	for k, v := range a {
		if b[k] != v {
			t.Errorf("%q: %.200q here, %.200q on the old server", k, b[k], v)
		}
	}
	for k := range b {
		if _, ok := a[k]; !ok {
			t.Errorf("%q should not be here", k)
		}
	}
}

func TestMoveFilesMakesTheSameTree(t *testing.T) {
	o, from, dst, _, to := moveSetup(t)
	write(t, from, "wp-content/uploads/é t'é.jpg", "photo", 0o640)
	write(t, from, "wp-content/\xff\xfe.txt", "not utf-8", 0o644)
	write(t, from, "wp-content/empty", "", 0o600)
	write(t, from, "bin/run", "#!/bin/sh", 0o755)
	os.MkdirAll(filepath.Join(from, "cache/deep/er"), 0o750)
	os.Chmod(filepath.Join(from, "cache"), 0o2775|os.ModeSetgid)
	os.Symlink("wp-content/uploads", filepath.Join(from, "media"))
	os.Symlink("/etc/passwd", filepath.Join(from, "outside"))
	os.Symlink("..", filepath.Join(from, "wp-content", "loop"))
	syscall.Mkfifo(filepath.Join(from, "pipe"), 0o644)
	// The new server already holds other things, of other kinds.
	write(t, to, "old/file.txt", "removed", 0o644)
	write(t, to, "bin/run/was-a-folder", "x", 0o644)
	write(t, to, "cache", "was a file", 0o644)
	outside := t.TempDir()
	write(t, outside, "keep.txt", "of the host", 0o644)
	os.RemoveAll(filepath.Join(to, "wp-content"))
	os.Symlink(outside, filepath.Join(to, "wp-content"))

	r, err := dst.movePull(&Args{EnvSlug: "boutique", Move: o.spec()})
	if err != nil {
		t.Fatal(err)
	}
	if !r.Done || r.Files != 6 || r.Skipped != 1 || r.Changed != 0 || r.Left != 0 {
		t.Fatalf("%+v", r)
	}
	os.Remove(filepath.Join(from, "pipe"))
	sameTree(t, from, to)
	if b, _ := os.ReadFile(filepath.Join(outside, "keep.txt")); string(b) != "of the host" {
		t.Fatal("a file outside the site was touched")
	}
	// Second pass: only the differences.
	write(t, from, "index.php", "<?php echo 'v2';", 0o644)
	os.Chmod(filepath.Join(from, "wp-content/empty"), 0o644)
	os.Remove(filepath.Join(from, "bin/run"))
	r, err = dst.movePull(&Args{EnvSlug: "boutique", Move: o.spec()})
	if err != nil || r.Copied != 1 || r.Deleted != 1 {
		t.Fatalf("%v %+v", err, r)
	}
	sameTree(t, from, to)
}

func TestMoveFilesGoesOnAfterCuts(t *testing.T) {
	o, from, dst, _, to := moveSetup(t)
	big := make([]byte, moveBatch+3<<20)
	rand.New(rand.NewSource(2)).Read(big)
	write(t, from, "backup.bin", string(big), 0o644)
	for _, n := range []string{"a", "b", "c"} {
		write(t, from, "x/"+n, strings.Repeat(n, 100_000), 0o644)
	}
	// Every answer with files is cut after 20 MB: the large file still arrives, from where it was.
	o.ops = func(op string) {
		o.limit.Store(0)
		if op == "files" {
			o.limit.Store(20 << 20)
		}
	}
	r, err := dst.movePull(&Args{EnvSlug: "boutique", Move: o.spec()})
	if err != nil || !r.Done {
		t.Fatalf("%v %+v", err, r)
	}
	sameTree(t, from, to)
	if r.Received > int64(len(big))+2<<20 {
		t.Fatalf("%d bytes received for %d: parts were asked for again", r.Received, len(big))
	}

	// No time left: the call gives back what it has, the next one finishes.
	os.Remove(filepath.Join(to, "backup.bin"))
	spec := o.spec()
	o.ops = nil
	o.limit.Store(0)
	p := &puller{a: dst, slug: "boutique", res: movePullResult{}}
	if p.peer, err = newMovePeer(spec); err != nil {
		t.Fatal(err)
	}
	if p.root, err = os.OpenRoot(to); err != nil {
		t.Fatal(err)
	}
	defer p.root.Close()
	needs := filepath.Join(t.TempDir(), "needs")
	if err := p.compare(needs); err != nil {
		t.Fatal(err)
	}
	if done, err := p.fetchAll(needs, time.Now().Add(-time.Second)); err != nil || done {
		t.Fatal(done, err)
	}
	if r, err = dst.movePull(&Args{EnvSlug: "boutique", Move: spec}); err != nil || !r.Done {
		t.Fatalf("%v %+v", err, r)
	}
	sameTree(t, from, to)
}

func TestMoveFilesWhileTheSiteWrites(t *testing.T) {
	o, from, dst, _, to := moveSetup(t)
	write(t, from, "gone.txt", "x", 0o644)
	write(t, from, "log.txt", "one\n", 0o644)
	first := true
	o.ops = func(op string) {
		if op == "files" && first {
			first = false
			os.Remove(filepath.Join(from, "gone.txt"))
			write(t, from, "log.txt", "one\ntwo\n", 0o644)
		}
	}
	r, err := dst.movePull(&Args{EnvSlug: "boutique", Move: o.spec()})
	if err != nil || !r.Done {
		t.Fatalf("%v %+v", err, r)
	}
	sameTree(t, from, to)

	// A large file that changes between two parts is taken whole.
	big := strings.Repeat("0123456789abcdef", (moveBatch+1<<20)/16)
	write(t, from, "big.log", big, 0o644)
	n := 0
	o.ops = func(op string) {
		if op == "files" {
			if n++; n == 2 {
				os.WriteFile(filepath.Join(from, "big.log"), []byte(big+"more"), 0o644)
			}
		}
	}
	if r, err = dst.movePull(&Args{EnvSlug: "boutique", Move: o.spec()}); err != nil || !r.Done {
		t.Fatalf("%v %+v", err, r)
	}
	sameTree(t, from, to)
}

// A file still written to while it is sent is marked by its date, so that the next pass takes it again.
func TestMoveMarksFilesThatChangedMeanwhile(t *testing.T) {
	_, _, vol := newTestAgent(t)
	root, _ := os.OpenRoot(vol)
	defer root.Close()
	p := &puller{root: root}
	n := moveNeed{Path: []byte("index.php"), Mode: 0o644, UID: os.Getuid(), GID: os.Getgid()}
	root.MkdirAll(moveWork, 0o700)
	root.WriteFile(n.work(), []byte("half"), 0o600)
	at := time.Unix(1700000000, 0)
	if err := p.place(n, fileHead{Mtime: at.UnixNano()}, false); err != nil {
		t.Fatal(err)
	}
	fi, _ := os.Stat(filepath.Join(vol, "index.php"))
	if fi.ModTime().Equal(at) || p.res.Changed != 1 {
		t.Fatal("looks unchanged")
	}
}

func TestMoveRefusesAHostileList(t *testing.T) {
	_, _, dst, _, to := moveSetup(t)
	key := bytes.Repeat([]byte{9}, 32)
	for _, name := range []string{"../evil", "..", "a/b", ""} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			b, _ := io.ReadAll(newSealReader(r.Body, key, "request|t1"))
			var q struct{ Nonce string }
			json.Unmarshal(b, &q)
			list, _ := json.Marshal(moveEntry{Dir: &moveDir{Mode: 0o755, UID: os.Getuid(), GID: os.Getgid()}})
			line, _ := json.Marshal(moveEntry{Name: []byte(name), Type: "l", Link: []byte("/etc")})
			w.Write(sealed(t, key, "answer|"+q.Nonce, append(append(list, '\n'), line...)))
		}))
		_, err := dst.movePull(&Args{EnvSlug: "boutique", Move: moveSpec{Key: key, URL: srv.URL, ID: "t1", Peer: strings.Repeat("p", 40)}})
		srv.Close()
		if err == nil {
			t.Fatalf("%q accepted", name)
		}
	}
	if _, err := os.Lstat(filepath.Join(filepath.Dir(to), "evil")); err == nil {
		t.Fatal("written outside the site")
	}
	// A list that stops before its end removes nothing.
	if _, err := os.Stat(filepath.Join(to, "index.php")); err != nil {
		t.Fatal(err)
	}
}

func TestMoveDatabase(t *testing.T) {
	o, _, dst, df, _ := moveSetup(t)
	r, err := dst.moveDatabase("boutique", "mariadb", "navirack_boutique", "u", "secret", o.spec())
	if err != nil || !r.Done {
		t.Fatalf("%v %+v", err, r)
	}
	if got := df.imported["navirack_boutique"]; !strings.Contains(got, "CREATE TABLE t") {
		t.Fatalf("%q", got)
	}
	if left, _ := filepath.Glob(filepath.Join(o.a.cfg.DataDir, "agent", "staging", "*")); len(left) != 0 {
		t.Fatal("export left on the old server", left)
	}
	if left, _ := filepath.Glob(filepath.Join(dst.cfg.DataDir, "agent", "staging", "*")); len(left) != 0 {
		t.Fatal("export left on the new server", left)
	}
	// An export that was cut is never loaded.
	fr := o.a.run.(*fakeRunner)
	fr.sql["navirack_boutique"] = "CREATE TABLE t (id int);\n"
	df.imported = nil
	if _, err := dst.moveDatabase("boutique", "mariadb", "navirack_boutique", "u", "secret", o.spec()); err == nil || !strings.Contains(err.Error(), "not complete") {
		t.Fatal(err)
	}
	if df.imported != nil {
		t.Fatal("database touched")
	}
}

func TestMoveDatabaseGoesOnAfterCuts(t *testing.T) {
	o, _, dst, df, _ := moveSetup(t)
	raw := make([]byte, 6<<20)
	rand.New(rand.NewSource(3)).Read(raw)
	text := "-- " + base64.StdEncoding.EncodeToString(raw)
	o.a.run.(*fakeRunner).sql["navirack_boutique"] = text + "\n-- Dump completed\n"
	reads := 0
	o.ops = func(op string) {
		o.limit.Store(0)
		if op == "dumpRead" {
			reads++
			o.limit.Store(2 << 20)
		}
	}
	r, err := dst.moveDatabase("boutique", "mariadb", "navirack_boutique", "u", "secret", o.spec())
	if err != nil || !r.Done || reads < 3 {
		t.Fatalf("%v %+v %d", err, r, reads)
	}
	if !strings.Contains(df.imported["navirack_boutique"], text[:1000]) {
		t.Fatal("not loaded")
	}
}

func TestMoveStopsWhenRefused(t *testing.T) {
	o, _, dst, _, _ := moveSetup(t)
	spec := o.spec()
	spec.Key = bytes.Repeat([]byte{1}, 32)
	_, err := dst.movePull(&Args{EnvSlug: "boutique", Move: spec})
	var p permanentError
	if !errors.As(err, &p) || o.requests.Load() != 1 {
		t.Fatal(err, o.requests.Load())
	}
	t.Setenv("AGENT_SSRF_ALLOW", "")
	if _, err := dst.movePull(&Args{EnvSlug: "boutique", Move: o.spec()}); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Fatal("private address reached", err)
	}
}

func TestSettleWpConfig(t *testing.T) {
	src := "<?php\n// config\ndefine( 'DB_NAME', 'old' );\ndefine(\"DB_USER\", \"old_u\");\ndefine('DB_PASSWORD', 'a\\'b$1');\ndefine('DB_HOST', getenv('DB_HOST'));\n"
	before := map[string]string{"DB_NAME": "old", "DB_USER": "old_u", "DB_PASSWORD": "a'b$1", "DB_HOST": "h"}
	after := map[string]string{"DB_NAME": "new", "DB_USER": "new_u", "DB_PASSWORD": `p$2\'`, "DB_HOST": "h2"}
	out := string(settleWpConfig([]byte(src), before, after, "https://essai.example"))
	for _, want := range []string{"define( 'DB_NAME', 'new' );", `define("DB_USER", 'new_u');`, `define('DB_PASSWORD', 'p$2\\\'');`, "define('DB_HOST', getenv('DB_HOST'));", "<?php\ndefine( 'WP_HOME', 'https://essai.example' );"} {
		if !strings.Contains(out, want) {
			t.Errorf("%s missing in\n%s", want, out)
		}
	}
	// Its own address is set aside, and comes back as it was; doing it twice changes nothing more.
	own := "<?php\r\ndefine('WP_HOME', 'https://boutique.ci'); // main\r\n  define( \"WP_SITEURL\", 'https://boutique.ci' );\r\n$x = 1;\r\n"
	trial := settleWpConfig([]byte(own), nil, nil, "https://essai.example")
	if strings.Count(string(trial), "\ndefine") != 1 || !strings.Contains(string(trial), "  // navirack transfer, set aside: define( \"WP_SITEURL\"") {
		t.Fatal(string(trial))
	}
	if got := settleWpConfig(trial, nil, nil, "https://essai.example"); string(got) != string(trial) {
		t.Fatal(string(got))
	}
	if got := string(settleWpConfig(trial, nil, nil, "")); got != own {
		t.Fatalf("%q", got)
	}
	// The switch takes the trial address away, and nothing else.
	if got := string(settleWpConfig([]byte(out), nil, nil, "")); strings.Contains(got, "WP_HOME") || !strings.Contains(got, "// config") {
		t.Fatal(got)
	}
	if got := string(settleWpConfig([]byte(src), before, before, "")); got != src {
		t.Fatal("changed for nothing")
	}
}

func TestMoveSettleKeepsRights(t *testing.T) {
	a, _, vol := newTestAgent(t)
	write(t, vol, "wp-config.php", "<?php\ndefine('DB_NAME','a');\n", 0o640)
	r, err := a.moveSettle("boutique", moveSpec{Before: map[string]string{"DB_NAME": "a"}, After: map[string]string{"DB_NAME": "b"}})
	if err != nil || r.Config != "changed" {
		t.Fatal(err, r)
	}
	b, _ := os.ReadFile(filepath.Join(vol, "wp-config.php"))
	fi, _ := os.Stat(filepath.Join(vol, "wp-config.php"))
	if !strings.Contains(string(b), "'b'") || fi.Mode().Perm() != 0o640 {
		t.Fatal(string(b), fi.Mode())
	}
}

// Nothing an old server says may reach MariaDB's own databases or accounts.
func TestSiteDatabaseNames(t *testing.T) {
	for _, c := range [][2]string{{"mysql", "u1_a"}, {"MySQL", "u1_a"}, {"navirack_1_a", "root"}, {"sys", "u1_a"}, {"a`b", "u1_a"}} {
		if siteDatabaseNames(c[0], c[1]) == nil {
			t.Errorf("%v accepted", c)
		}
	}
	if err := siteDatabaseNames("navirack_1_boutique", "u1_boutique"); err != nil {
		t.Fatal(err)
	}
}

// More bytes than announced are refused: they would fill the disk.
func TestMoveReceiveStopsAtTheAnnouncedSize(t *testing.T) {
	var b bytes.Buffer
	for i := 0; i < 3; i++ {
		_ = binary.Write(&b, binary.BigEndian, uint32(1000))
		b.Write(make([]byte, 1000))
	}
	a, _, vol := newTestAgent(t)
	f, err := os.Create(filepath.Join(vol, "x"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	p := &puller{a: a, slug: "boutique"}
	if _, err := p.receive(&b, f, make([]byte, sealChunk), 1500); err == nil || !strings.Contains(err.Error(), "invalid answer") {
		t.Fatal(err)
	}
	if fi, _ := f.Stat(); fi.Size() > 1500 {
		t.Fatal(fi.Size())
	}
}

// svcVolumes answers for the volumes and containers of one service, kept in folders.
func svcVolumes(slug, dir string, running *bool) func(c Cmd) (Result, bool) {
	return func(c Cmd) (Result, bool) {
		a := strings.Join(c.Args, " ")
		out := func(s string) (Result, bool) { return Result{Stdout: []byte(s + "\n")}, true }
		switch {
		case strings.HasPrefix(a, "volume ls"):
			return out(svcVolumeName(slug, "data"))
		case strings.HasPrefix(a, "volume create"):
			return out("")
		case strings.HasPrefix(a, "volume inspect"):
			name := c.Args[len(c.Args)-1]
			switch {
			case !strings.HasPrefix(name, svcVolumeName(slug, "")):
				return Result{ExitCode: 1}, true
			case strings.Contains(a, "Mountpoint"):
				return out(dir)
			case strings.Contains(a, "Labels"):
				return out(slug)
			}
			return out(name)
		case strings.HasPrefix(a, "ps -a"):
			if *running {
				return out(svcContainerName(slug, "app"))
			}
			return out("")
		case strings.HasPrefix(a, "inspect") || strings.HasPrefix(a, "container inspect"):
			return out(`{"exists":true}`)
		}
		return Result{}, false
	}
}

func TestMoveServiceVolume(t *testing.T) {
	o, site, dst, df, _ := moveSetup(t)
	from, to, stopped := t.TempDir(), t.TempDir(), false
	src := o.a.run.(*fakeRunner)
	src.docker, df.docker = svcVolumes("svc-n8n-ab12cd", from, &stopped), svcVolumes("svc-n8n-ff00ff", to, &stopped)
	write(t, from, "pgdata/base/1", "rows", 0o600)
	write(t, from, "config", "{}", 0o644)
	os.Chmod(filepath.Join(from, "pgdata"), 0o700)
	write(t, to, "config", "of a former copy", 0o644)
	write(t, site, "index.php", "the site", 0o644)
	spec := o.spec()
	spec.Volume = "data"
	r, err := dst.movePull(&Args{SvcSlug: "svc-n8n-ff00ff", Move: spec})
	if err != nil || !r.Done || r.Files != 2 {
		t.Fatalf("%v %+v", err, r)
	}
	sameTree(t, from, to)
	for _, bad := range []string{"../x", "other volume", "/data"} {
		spec.Volume = bad
		if _, err := dst.movePull(&Args{SvcSlug: "svc-n8n-ff00ff", Move: spec}); err == nil {
			t.Fatalf("%q accepted", bad)
		}
	}
	spec.Volume = "data"
	if _, err := dst.movePull(&Args{SvcSlug: "boutique", Move: spec}); err == nil {
		t.Fatal("a site taken for a service")
	}
}

func TestServiceRoutesRelayThenGo(t *testing.T) {
	a, _, _ := newTestAgent(t)
	dir := t.TempDir()
	a.cfg.Engine.RoutesDir = dir
	m := middlewares{Relay: &relaySpec{To: "203.0.114.9", Token: strings.Repeat("t", 40)}}
	r, err := a.engineSvcRoutes("svc-n8n-ab12cd", []string{"n8n.exemple.ci"}, m)
	if err != nil {
		t.Fatal(err)
	}
	if !r.Applied {
		t.Fatal("not applied")
	}
	f := routeFile(a.ecfg(), "svc-n8n-ab12cd")
	if b, err := os.ReadFile(f); err != nil || !strings.Contains(string(b), "203.0.114.9") {
		t.Fatal(err, string(b))
	}
	if _, err := a.engineSvcRoutes("svc-n8n-ab12cd", []string{"n8n.exemple.ci"}, middlewares{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(f); err == nil {
		t.Fatal("the route file is still there")
	}
	if _, err := a.engineSvcRoutes("boutique", nil, m); err == nil {
		t.Fatal("a site taken for a service")
	}
}
