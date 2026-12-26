package main

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A site can put a link in the place of any of its folders while the agent, root, writes there.
func TestCopyStaysInTheVolume(t *testing.T) {
	src, vol, outside := t.TempDir(), t.TempDir(), t.TempDir()
	os.MkdirAll(filepath.Join(src, "a", "b"), 0o755)
	os.WriteFile(filepath.Join(src, "a", "b", "x.php"), []byte("new"), 0o644)
	os.WriteFile(filepath.Join(src, "a", "y.php"), []byte("new"), 0o644)
	old := "Cr\xe9ations" // a name from an old host, not UTF-8
	os.MkdirAll(filepath.Join(src, old), 0o775)
	os.WriteFile(filepath.Join(src, old, "\xe9t\xe9.jpg"), []byte("jpg"), 0o644)
	os.Symlink(outside, filepath.Join(vol, "a"))
	if err := copyTree(src, vol, nil); err != nil {
		t.Fatal(err)
	}
	if des, _ := os.ReadDir(outside); len(des) != 0 {
		t.Fatalf("written outside the volume: %v", des)
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "a", "b", "x.php")); string(b) != "new" {
		t.Fatal("not copied")
	}
	if b, _ := os.ReadFile(filepath.Join(vol, old, "\xe9t\xe9.jpg")); string(b) != "jpg" {
		t.Fatal("a name that is not UTF-8 was not copied")
	}
	// The same under a folder swapped again and again.
	stop := make(chan struct{})
	go func() {
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			_ = os.Rename(filepath.Join(vol, "a"), filepath.Join(vol, fmt.Sprint("old", i)))
			_ = os.Symlink(outside, filepath.Join(vol, "a"))
			_ = os.Remove(filepath.Join(vol, "a"))
		}
	}()
	for i := 0; i < 300; i++ {
		_ = copyTree(src, vol, nil)
	}
	close(stop)
	if des, _ := os.ReadDir(outside); len(des) != 0 {
		t.Fatalf("written outside the volume: %v", des)
	}
}

func TestRestoredPathStaysInTheVolume(t *testing.T) {
	src, vol, outside := t.TempDir(), t.TempDir(), t.TempDir()
	os.MkdirAll(filepath.Join(src, "wp", "css"), 0o755)
	os.WriteFile(filepath.Join(src, "wp", "css", "x.css"), []byte("old"), 0o644)
	fi, _ := os.Lstat(filepath.Join(src, "wp", "css", "x.css"))
	dir, _ := os.Lstat(filepath.Join(src, "wp", "css"))
	if err := placeIn(vol, "wp/css/x.css", filepath.Join(src, "wp", "css", "x.css"), fi); err != nil {
		t.Fatal(err)
	}
	if err := placeIn(vol, "wp/css", filepath.Join(src, "wp", "css"), dir); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "wp", "css", "x.css")); string(b) != "old" {
		t.Fatal("not restored")
	}
	os.RemoveAll(filepath.Join(vol, "wp"))
	os.Symlink(outside, filepath.Join(vol, "wp"))
	if err := placeIn(vol, "wp/css/x.css", filepath.Join(src, "wp", "css", "x.css"), fi); err == nil {
		t.Fatal("followed a link out of the volume")
	}
	if err := placeIn(vol, "wp/css", filepath.Join(src, "wp", "css"), dir); err == nil {
		t.Fatal("followed a link out of the volume")
	}
	if des, _ := os.ReadDir(outside); len(des) != 0 {
		t.Fatalf("written outside the volume: %v", des)
	}
}

func TestImportSourceThroughALink(t *testing.T) {
	a, _, vol := newTestAgent(t)
	outside := t.TempDir()
	os.WriteFile(filepath.Join(outside, "other.zip"), []byte("PK\x03\x04"), 0o600)
	os.Symlink(outside, filepath.Join(vol, "import"))
	if _, err := a.importFile("boutique", vol, "/import/other.zip", t.TempDir(), "archive"); err == nil {
		t.Fatal("the file of another site was read")
	}
}

func makeZip(t *testing.T, prefix string, fill func(zw *zip.Writer)) *bytes.Reader {
	t.Helper()
	var b bytes.Buffer
	b.WriteString(prefix)
	zw := zip.NewWriter(&b)
	zw.SetOffset(int64(len(prefix)))
	fill(zw)
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return bytes.NewReader(b.Bytes())
}

func TestZipReader(t *testing.T) {
	long := strings.Repeat("contenu ", 50000)
	for _, prefix := range []string{"", "#!/bin/sh self-extracting\n"} {
		z := makeZip(t, prefix, func(zw *zip.Writer) {
			zw.Create("site/")
			w, _ := zw.Create("site/long.txt")
			io.WriteString(w, long)
			w, _ = zw.CreateHeader(&zip.FileHeader{Name: "site/plain.txt", Method: zip.Store})
			io.WriteString(w, "tel quel")
			h := &zip.FileHeader{Name: "site/link"}
			h.SetMode(os.ModeSymlink | 0o777)
			w, _ = zw.CreateHeader(h)
			io.WriteString(w, "/etc/passwd")
			h = &zip.FileHeader{Name: "site/run.sh"}
			h.SetMode(0o755)
			zw.CreateHeader(h)
		})
		var got []string
		err := eachZipEntry(z, z.Size(), func(e zipEntry) error {
			got = append(got, fmt.Sprint(e.name, " ", e.mode))
			r, err := e.open(z)
			if err != nil {
				return err
			}
			b, err := io.ReadAll(r)
			if e.name == "site/long.txt" && string(b) != long || e.name == "site/plain.txt" && string(b) != "tel quel" {
				t.Fatalf("%s: wrong content", e.name)
			}
			return err
		})
		if err != nil || strings.Join(got, "|") != "site/ drw-rw-rw-|site/long.txt -rw-rw-rw-|site/plain.txt -rw-rw-rw-|site/link Lrwxrwxrwx|site/run.sh -rwxr-xr-x" {
			t.Fatalf("%v %v", got, err)
		}
	}
	// More files than the small format can count, one entry at a time in memory.
	many := makeZip(t, "", func(zw *zip.Writer) {
		for i := 0; i < 70000; i++ {
			zw.CreateHeader(&zip.FileHeader{Name: fmt.Sprint("f", i)})
		}
	})
	n := 0
	if err := eachZipEntry(many, many.Size(), func(e zipEntry) error { n++; return nil }); err != nil || n != 70000 {
		t.Fatalf("%d %v", n, err)
	}
	// Damaged: cut short, a byte changed, sizes that lie.
	whole := make([]byte, many.Size())
	one := makeZip(t, "", func(zw *zip.Writer) {
		w, _ := zw.CreateHeader(&zip.FileHeader{Name: "a.txt", Method: zip.Store})
		io.WriteString(w, "bonjour")
	})
	whole = whole[:one.Size()]
	one.ReadAt(whole, 0)
	read := func(b []byte) error {
		z := bytes.NewReader(b)
		return eachZipEntry(z, z.Size(), func(e zipEntry) error {
			r, err := e.open(z)
			if err == nil {
				_, err = io.Copy(io.Discard, r)
			}
			return err
		})
	}
	if err := read(whole); err != nil {
		t.Fatal(err)
	}
	if read(whole[:len(whole)-10]) == nil {
		t.Fatal("cut short, accepted")
	}
	for i := range whole { // never a panic, whatever is changed
		b := bytes.Clone(whole)
		b[i] ^= 0xff
		_ = read(b)
	}
	b := bytes.Replace(whole, []byte("bonjour"), []byte("bonsoir"), 1)
	if read(b) == nil {
		t.Fatal("wrong checksum accepted")
	}
}

func FuzzZipReader(f *testing.F) {
	var b bytes.Buffer
	zw := zip.NewWriter(&b)
	w, _ := zw.Create("a.txt")
	io.WriteString(w, "bonjour")
	zw.Close()
	f.Add(b.Bytes())
	f.Fuzz(func(t *testing.T, data []byte) {
		z := bytes.NewReader(data)
		_ = eachZipEntry(z, z.Size(), func(e zipEntry) error {
			if r, err := e.open(z); err == nil {
				_, _ = io.CopyN(io.Discard, r, 1<<20)
			}
			return nil
		})
	})
}

func TestExtractLimits(t *testing.T) {
	put := func(name string, fill func(zw *zip.Writer)) string {
		p := filepath.Join(t.TempDir(), name)
		b, _ := io.ReadAll(makeZip(t, "", fill))
		os.WriteFile(p, b, 0o600)
		return p
	}
	deep := put("deep.zip", func(zw *zip.Writer) { zw.Create(strings.Repeat("d/", 100) + "x") })
	if _, _, _, err := extractArchive(deep, t.TempDir()); err == nil {
		t.Fatal("folders without end accepted")
	}
	big := put("big.zip", func(zw *zip.Writer) {
		w, _ := zw.Create("zeros")
		io.CopyN(w, zeros{}, 5<<20)
	})
	if _, _, _, err := extractWatched(big, t.TempDir(), 1<<20, func(int64, int64) {}); err != errOverPlan {
		t.Fatalf("%v", err)
	}
	if _, n, _, err := extractWatched(big, t.TempDir(), 5<<20, func(int64, int64) {}); err != nil || n != 5<<20 {
		t.Fatalf("%d %v", n, err)
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { clear(p); return len(p), nil }

func TestLocateSite(t *testing.T) {
	for name, c := range map[string]struct {
		files   []string
		webroot string
		config  string
		err     bool
	}{
		"at the top":                {[]string{"index.php", "wp-config.php", "wp-content/x"}, "", "", false},
		"in a folder":               {[]string{"site/index.php", "site/wp-config.php", "site/wp-content/x"}, "site", "", false},
		"in a folder beside others": {[]string{"logs/a", "www/index.php", "www/wp-config.php", "www/wp-content/x"}, "www", "", false},
		"under another site":        {[]string{"index.html", "blog/index.php", "blog/wp-config.php", "blog/wp-content/x"}, "blog", "", true},
		"with its settings above":   {[]string{"wp-config.php", "private.txt", "public_html/index.php", "public_html/wp-content/x", "public_html/wp-includes/x"}, "public_html", "wp-config.php", false},
		"another WordPress inside":  {[]string{"index.php", "wp-config.php", "wp-content/x", "blog/index.php", "blog/wp-config.php"}, "", "", false},
		"two side by side":          {[]string{"a/index.php", "a/wp-config.php", "b/index.php", "b/wp-config.php"}, "a", "", true},
		"a static copy of one":      {[]string{"index.html", "fr/index.html", "wp-content/x.css", "wp-includes/js/x.js"}, "", "", false},
		"only wp-content":           {[]string{"wp-content/x"}, "", "", false},
		"not a WordPress":           {[]string{"site/index.html", "site/css/a.css"}, "site", "", false},
	} {
		d := t.TempDir()
		for _, f := range c.files {
			os.MkdirAll(filepath.Dir(filepath.Join(d, f)), 0o755)
			os.WriteFile(filepath.Join(d, f), nil, 0o644)
		}
		l, err := locateSite(d)
		config := ""
		if c.config != "" {
			config = filepath.Join(d, c.config)
		}
		if (err != nil) != c.err || l.webroot != filepath.Join(d, c.webroot) || l.config != config {
			t.Errorf("%s: %+v %v", name, l, err)
		}
	}
}

func TestComputedSettings(t *testing.T) {
	src := "<?php\ndefine( 'DB_NAME', getenv_docker('WORDPRESS_DB_NAME', 'wordpress') );\ndefine('DB_USER', 'b' /* don't */ );\ndefine('DB_PASSWORD', trim(\"a)b\") . 'c');\ndefine('DB_HOST', 'h');\n" +
		"$table_prefix = getenv_docker('P', 'wp_');\nif ( $table_prefix == 'x' ) {}\n"
	want := "<?php\ndefine( 'DB_NAME', 'n' );\ndefine( 'DB_USER', 'u' );\ndefine( 'DB_PASSWORD', 'p' );\ndefine( 'DB_HOST', 'm' );\n$table_prefix = 'zz_';\nif ( $table_prefix == 'x' ) {}\n"
	got, missing := rewriteWpConfig([]byte(src), map[string]string{"DB_NAME": "n", "DB_USER": "u", "DB_PASSWORD": "p", "DB_HOST": "m"})
	if got = setTablePrefix(got, "zz_"); string(got) != want || len(missing) != 0 {
		t.Fatalf("%v\n%s", missing, got)
	}
	if got := string(setTablePrefix([]byte("<?php\nrequire 'x';\n"), "a_")); !strings.HasPrefix(got, "<?php\n$table_prefix = 'a_';\n") {
		t.Fatal(got)
	}
}

func TestCommandOutputIsBounded(t *testing.T) {
	r := execRunner{}
	if _, err := r.Run(Cmd{Name: "sh", Args: []string{"-c", "head -c 70000000 /dev/zero"}, MaxOutput: siteOutput}); err == nil {
		t.Fatal("an answer without end was kept whole")
	}
	res, err := r.Run(Cmd{Name: "sh", Args: []string{"-c", "head -c 9000000 /dev/zero >&2; echo the-error >&2; exit 3"}, MaxOutput: siteOutput})
	if err != nil || res.ExitCode != 3 || len(res.Stderr) > 3<<20 || !bytes.HasSuffix(res.Stderr, []byte("the-error\n")) {
		t.Fatalf("%d %d %v", res.ExitCode, len(res.Stderr), err)
	}
}

func TestOtherOutputIsWhole(t *testing.T) {
	res, err := execRunner{}.Run(Cmd{Name: "sh", Args: []string{"-c", "head -c 70000000 /dev/zero; head -c 9000000 /dev/zero >&2"}})
	if err != nil || len(res.Stdout) != 70000000 || len(res.Stderr) != 9000000 {
		t.Fatalf("%d %d %v", len(res.Stdout), len(res.Stderr), err)
	}
}

type slowRunner struct {
	Runner
	removed []string
}

func (s *slowRunner) Run(c Cmd) (Result, error) {
	if c.Name == "docker" && c.Args[0] == "rm" {
		s.removed = append(s.removed, c.Args[2])
		return Result{}, nil
	}
	if c.Name == "docker" && c.Args[0] == "run" {
		return execRunner{}.Run(Cmd{Name: "sleep", Args: []string{"5"}, Timeout: 20 * time.Millisecond})
	}
	return s.Runner.Run(c)
}

func TestToolOverTimeIsStopped(t *testing.T) {
	a, fr, _ := newTestAgent(t)
	fr.docker = func(c Cmd) (Result, bool) { return Result{Stdout: []byte("abc123\n")}, c.Args[0] == "ps" }
	slow := &slowRunner{Runner: fr}
	a.run = slow
	if _, err := a.searchReplace("boutique", time.Minute, "a", "b"); err == nil {
		t.Fatal("no error")
	}
	if len(slow.removed) != 1 || !strings.HasPrefix(slow.removed[0], "navirack-tool-") {
		t.Fatalf("%v", slow.removed)
	}
}

func TestUploadsShareTheDisk(t *testing.T) {
	a, _, _ := newTestAgent(t)
	id := func(c string) string { return strings.Repeat(c, 32) }
	free, err := freeBytes(a.cfg.DataDir)
	if err != nil || free < importReserve+100<<20 {
		t.Skip("disk too small")
	}
	half := (free - importReserve) * 2 / 3
	if err := a.uploadStart("boutique", id("a"), half); err != nil {
		t.Fatal(err)
	}
	if err := a.uploadStart("autre", id("c"), half); err != nil {
		t.Fatalf("a file announced and never sent keeps the others out: %v", err)
	}
	a.uploadDrop("autre", id("c"))
	a.uploadPiece("boutique", id("a"), 0, []byte("x"))
	if err := a.uploadStart("boutique", id("b"), half); err == nil {
		t.Fatal("two files that do not fit together were accepted")
	}
	a.uploadDrop("boutique", id("a"))
	if err := a.uploadStart("boutique", id("b"), half); err != nil {
		t.Fatal(err)
	}
}

// noisySite answers like a site whose command prints without end.
type noisySite struct{ kept int }

func (n *noisySite) Run(c Cmd) (Result, error) {
	if len(c.Args) > 0 && c.Args[0] == "run" {
		for i := 0; i < 100; i++ {
			c.Stdout.Write(bytes.Repeat([]byte("x"), 1<<20))
		}
		c.Stdout.Write([]byte("the end"))
		n.kept = cap(c.Stdout.(*lastOf).b)
		return Result{}, nil
	}
	return Result{Stdout: []byte("abc")}, nil
}

func TestExecKeepsTheEndOnly(t *testing.T) {
	n := &noisySite{}
	a := &Agent{cfg: &Config{ContainerLabel: "x"}, run: n}
	r, err := a.execIn("s", "yes", 5)
	if err != nil || r.ExitCode != 0 || len(r.Output) > 256<<10 || !strings.HasSuffix(r.Output, "the end") {
		t.Fatalf("%v %d %d", err, r.ExitCode, len(r.Output))
	}
	if n.kept > 8<<20 {
		t.Fatalf("%d bytes kept", n.kept)
	}
}
