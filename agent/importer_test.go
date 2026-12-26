package main

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeTarGz(t *testing.T, file string, entries map[string]string, extra func(tw *tar.Writer)) {
	t.Helper()
	f, _ := os.Create(file)
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	for name, body := range entries {
		tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
		tw.Write([]byte(body))
	}
	if extra != nil {
		extra(tw)
	}
	tw.Close()
	gz.Close()
	f.Close()
}

func TestExtractRefusesEscapesAndSkipsLinks(t *testing.T) {
	d := t.TempDir()
	a := filepath.Join(d, "a.tar.gz")
	writeTarGz(t, a, map[string]string{"ok/index.php": "x"}, func(tw *tar.Writer) {
		tw.WriteHeader(&tar.Header{Name: "ok/link", Linkname: "/etc/passwd", Typeflag: tar.TypeSymlink})
	})
	out := filepath.Join(d, "x")
	files, _, skipped, err := extractArchive(a, out)
	if err != nil || files != 1 || skipped != 1 {
		t.Fatalf("files=%d skipped=%d err=%v", files, skipped, err)
	}
	if _, err := os.Lstat(filepath.Join(out, "ok", "link")); err == nil {
		t.Fatal("symlink extracted")
	}
	bad := filepath.Join(d, "b.tar.gz")
	writeTarGz(t, bad, map[string]string{"../../evil.php": "x"}, nil)
	if _, _, _, err := extractArchive(bad, filepath.Join(d, "y")); err == nil || !strings.Contains(err.Error(), "unsafe") {
		t.Fatalf("escape accepted: %v", err)
	}
	// zip with an absolute path
	z := filepath.Join(d, "c.zip")
	f, _ := os.Create(z)
	zw := zip.NewWriter(f)
	w, _ := zw.Create("/abs.php")
	w.Write([]byte("x"))
	zw.Close()
	f.Close()
	if _, _, _, err := extractArchive(z, filepath.Join(d, "z")); err == nil {
		t.Fatal("absolute zip path accepted")
	}
	junk := filepath.Join(d, "junk.bin")
	os.WriteFile(junk, []byte("not an archive at all"), 0o644)
	if _, _, _, err := extractArchive(junk, filepath.Join(d, "j")); err == nil || !strings.Contains(err.Error(), "unknown archive") {
		t.Fatalf("junk: %v", err)
	}
}

func TestRewriteWpConfigKeepsTheRest(t *testing.T) {
	src := "<?php\ndefine('DB_NAME', 'old_db');\ndefine( \"DB_USER\", \"old\" );\ndefine('DB_PASSWORD', 'p\\'w');\ndefine('DB_HOST', 'localhost');\ndefine('AUTH_KEY', 'salt');\n$table_prefix = 'xy_';\n"
	out, missing := rewriteWpConfig([]byte(src), map[string]string{"DB_NAME": "navirack_shop", "DB_USER": "navirack_shop", "DB_PASSWORD": "a'b\\c", "DB_HOST": "mariadb"})
	s := string(out)
	if len(missing) != 0 || !strings.Contains(s, "define( 'DB_NAME', 'navirack_shop' )") || !strings.Contains(s, `define( 'DB_PASSWORD', 'a\'b\\c' )`) ||
		!strings.Contains(s, "define( 'DB_HOST', 'mariadb' )") || !strings.Contains(s, "define('AUTH_KEY', 'salt');") || strings.Contains(s, "old_db") || strings.Contains(s, `p\'w`) {
		t.Fatalf("rewrite:\n%s", s)
	}
}

func TestImportCpanelBackup(t *testing.T) {
	a, fr, vol := newTestAgent(t)
	os.MkdirAll(filepath.Join(vol, "import"), 0o755)
	arch := filepath.Join(vol, "import", "cpmove-boulangerie.tar.gz")
	writeTarGz(t, arch, map[string]string{
		"cpmove-boulangerie/homedir/public_html/index.php":                "<?php require 'wp-blog-header.php';",
		"cpmove-boulangerie/homedir/public_html/wp-config.php":            "<?php\ndefine('DB_NAME', 'boul_wp');\ndefine('DB_USER', 'boul_u');\ndefine('DB_PASSWORD', 'secret');\ndefine('DB_HOST', 'localhost');\n$table_prefix = 'bk_';\n",
		"cpmove-boulangerie/homedir/public_html/wp-content/uploads/a.jpg": "jpg",
		"cpmove-boulangerie/homedir/mail/inbox":                           "mail",
		"cpmove-boulangerie/mysql/boul_wp.sql":                            "CREATE TABLE bk_options (x int);\nCREATE TABLE bk_posts (x int);\n-- http://boulangerie-kouadio.ci/a //boulangerie-kouadio.ci/b\n",
		"cpmove-boulangerie/mysql/boul_stats.sql":                         strings.Repeat("-- larger but not the site's\n", 50),
	}, nil)
	var replaced [][]string
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "ps" {
			return Result{Stdout: []byte("abc123\n")}, true
		}
		if c.Args[0] == "exec" && contains(c.Args, "-N") {
			if q, _ := io.ReadAll(c.Stdin); strings.Contains(string(q), "'siteurl'") {
				return Result{Stdout: []byte("home\thttp://boulangerie-kouadio.ci\nsiteurl\thttp://boulangerie-kouadio.ci\n")}, true
			}
			return Result{}, true
		}
		if c.Args[0] == "run" && contains(c.Args, "download") {
			return Result{}, true
		}
		if c.Args[0] == "run" && contains(c.Args, "search-replace") {
			i := 0
			for j, x := range c.Args {
				if x == "search-replace" {
					i = j
				}
			}
			replaced = append(replaced, []string{c.Args[i+1], c.Args[i+2]})
			return Result{Stdout: []byte("12\n")}, true
		}
		return Result{}, false
	}
	var spec importSpec
	spec.Source, spec.URL = "/import/cpmove-boulangerie.tar.gz", "https://boulangerie.example.ci"
	spec.DB.Host, spec.DB.Name, spec.DB.User, spec.DB.Password = "mariadb", "navirack_boutique", "navirack_boutique", "n3w"
	rep, err := a.importSite("boutique", spec)
	if err != nil {
		t.Fatal(err)
	}
	if rep.Kind != "cpanel" || rep.SQLFile != "cpmove-boulangerie/mysql/boul_wp.sql" || rep.TablePrefix != "bk_" || rep.OldURL != "http://boulangerie-kouadio.ci" || rep.Replacements != 24 {
		t.Fatalf("report %+v", rep)
	}
	if fr.imported["navirack_boutique"] != "CREATE TABLE bk_options (x int);\nCREATE TABLE bk_posts (x int);\n-- http://boulangerie-kouadio.ci/a //boulangerie-kouadio.ci/b\n" {
		t.Fatalf("imported %q", fr.imported["navirack_boutique"])
	}
	if len(replaced) != 2 || replaced[0][0] != "//boulangerie-kouadio.ci" || replaced[0][1] != "//boulangerie.example.ci" || replaced[1][0] != "http://boulangerie.example.ci" || replaced[1][1] != "https://boulangerie.example.ci" {
		t.Fatalf("replacements %v", replaced)
	}
	b, _ := os.ReadFile(filepath.Join(vol, "wp-config.php"))
	if !strings.Contains(string(b), "'navirack_boutique'") || strings.Contains(string(b), "secret") {
		t.Fatalf("wp-config %s", b)
	}
	// Old site content and the uploaded archive are gone; mail and dumps never reach the web root.
	for _, p := range []string{"import", "mail", "mysql", "boul_wp.sql"} {
		if _, err := os.Stat(filepath.Join(vol, p)); err == nil {
			t.Fatalf("%s left in the web root", p)
		}
	}
	if _, err := os.Stat(filepath.Join(vol, "wp-content", "uploads", "a.jpg")); err != nil {
		t.Fatal("uploads not copied")
	}
	if rep.Files != 3 {
		t.Fatalf("files %d", rep.Files)
	}
}

func TestImportStaticZipFromSite(t *testing.T) {
	a, _, vol := newTestAgent(t)
	z := filepath.Join(vol, "site.zip")
	f, _ := os.Create(z)
	zw := zip.NewWriter(f)
	for name, body := range map[string]string{"vitrine/index.html": "<h1>Bonjour</h1>", "vitrine/css/s.css": "h1{}"} {
		w, _ := zw.Create(name)
		w.Write([]byte(body))
	}
	zw.Close()
	f.Close()
	var spec importSpec
	spec.Source, spec.URL = "/site.zip", "https://vitrine.example.ci"
	rep, err := a.importSite("boutique", spec)
	if err != nil || rep.Kind != "files" || rep.Files != 2 {
		t.Fatalf("%+v %v", rep, err)
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "index.html")); string(b) != "<h1>Bonjour</h1>" {
		t.Fatal("single top folder not used as web root")
	}
	if _, err := a.importSite("boutique", importSpec{Source: "/../../etc/shadow", URL: "https://x.ci"}); err == nil {
		t.Fatal("source outside the site accepted")
	}
}
