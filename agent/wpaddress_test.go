package main

import (
	"bytes"
	"compress/gzip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func passesOf(t *testing.T, dump string, olds []string, newURL string) []addressPass {
	t.Helper()
	newKey := addressKey(newURL)
	keys := oldAddresses(olds, newKey)
	found, err := findAddresses(strings.NewReader(dump), keys, newKey)
	if err != nil {
		t.Fatal(err)
	}
	return addressPasses(keys, newKey, found)
}

func inJSON(s string) string { return strings.NewReplacer(`\`, `\\`, `/`, `\/`).Replace(s) }

// apply does to a value what the passes of WP-CLI do.
func apply(v string, passes []addressPass) string {
	for _, p := range passes {
		v = strings.ReplaceAll(v, p.from, p.to)
		// WP-CLI also replaces the JSON version of what it is given.
		if from := inJSON(p.from); from != p.from {
			v = strings.ReplaceAll(v, from, inJSON(p.to))
		}
	}
	return v
}

func TestAddressPasses(t *testing.T) {
	for name, c := range map[string]struct {
		olds   []string
		new    string
		values map[string]string
		passes int
	}{
		"every form": {[]string{"http://www.old.ci"}, "https://new.ci", map[string]string{
			"http://www.old.ci/a":          "https://new.ci/a",
			"https://old.ci/a":             "https://new.ci/a",
			"//old.ci/a.png":               "//new.ci/a.png",
			`{"url":"http:\/\/old.ci\/x"}`: `{"url":"https:\/\/new.ci\/x"}`,
			`https:\/\/www.old.ci\/x`:      `https:\/\/new.ci\/x`,
			"?u=http%3A%2F%2Fold.ci%2Fx":   "?u=https%3A%2F%2Fnew.ci%2Fx",
			"contact@old.ci":               "contact@old.ci",
		}, 8},
		"same domain, only https to set":        {[]string{"http://old.ci"}, "https://old.ci", map[string]string{"http://old.ci/a": "https://old.ci/a"}, 1},
		"same domain in https, nothing to do":   {[]string{"https://old.ci"}, "https://old.ci", map[string]string{"https://old.ci/a": "https://old.ci/a"}, 0},
		"the new address starts with the old":   {[]string{"https://old.ci"}, "https://old.ci.preview.host", map[string]string{"https://old.ci/a": "https://old.ci.preview.host/a", "https://www.old.ci/a": "https://old.ci.preview.host/a"}, 4},
		"the new one is the old one with www":   {[]string{"https://old.ci"}, "https://www.old.ci", map[string]string{"https://old.ci/a": "https://www.old.ci/a", "https://www.old.ci/b": "https://www.old.ci/b"}, 1},
		"in a folder, seen from a local server": {[]string{"http://localhost/shop"}, "https://new.ci", map[string]string{"http://localhost/shop/a": "https://new.ci/a", `http:\/\/localhost\/shop\/a`: `https:\/\/new.ci\/a`}, 4},
		"longer addresses are other sites": {[]string{"https://old.co"}, "https://new.ci", map[string]string{"https://old.co/a": "https://new.ci/a", "https://old.com/a": "https://old.com/a", "https://old.co.uk": "https://old.co.uk",
			"see https://old.co.": "see https://new.ci.", "https://old.co": "https://new.ci", "https://old.co:8080/x": "https://old.co:8080/x", "http://old.co/b": "https://new.ci/b", `http:\/\/old.com\/x`: `http:\/\/old.com\/x`, `http:\/\/old.co\/x`: `https:\/\/new.ci\/x`}, 12},
		"a longer ending":                       {[]string{"https://old.co"}, "https://old.com", map[string]string{"https://old.co/a": "https://old.com/a", `https:\/\/old.co\/a`: `https:\/\/old.com\/a`, `https:\\\/\\\/old.co\\\/a`: `https:\\\/\\\/old.com\\\/a`, "https%3A%2F%2Fold.co%2Fa": "https%3A%2F%2Fold.com%2Fa"}, 12},
		"a neighbour seen in JSON only":         {[]string{"https://old.co"}, "https://new.ci", map[string]string{"https://old.co/a": "https://new.ci/a", `https:\/\/old.company\/a`: `https:\/\/old.company\/a`, "http://old.co/b": "https://new.ci/b"}, 7},
		"to a folder, in JSON":                  {[]string{"https://old.ci"}, "https://old.ci/new", map[string]string{"https://old.ci/a": "https://old.ci/new/a", `https:\/\/old.ci\/a`: `https:\/\/old.ci\/new\/a`, `https:\/\/old.ci\/newer`: `https:\/\/old.ci\/new\/newer`}, 8},
		"a folder and its neighbours":           {[]string{"https://old.ci/blog"}, "https://new.ci", map[string]string{"https://old.ci/blog/a": "https://new.ci/a", "https://old.ci/blogs/a": "https://old.ci/blogs/a", "https://old.ci/blog": "https://new.ci"}, 3},
		"partly moved already":                  {[]string{"https://old.ci"}, "https://old.ci.preview.host", map[string]string{"https://old.ci/a": "https://old.ci.preview.host/a", "https://old.ci.preview.host/b": "https://old.ci.preview.host/b"}, 3},
		"partly moved to a folder":              {[]string{"https://old.ci"}, "https://old.ci/new", map[string]string{"https://old.ci/a": "https://old.ci/new/a", "https://old.ci/new/b": "https://old.ci/new/b", "https://old.ci/newer": "https://old.ci/new/newer"}, 4},
		"a folder in JSON only, and its domain": {[]string{"https://old.co/blogs", "https://old.co"}, "https://new.ci", map[string]string{"https://old.co/a": "https://new.ci/a", `https:\/\/old.co\/blogs\/b`: `https:\/\/new.ci\/b`}, 4},
		"WordPress in a folder of the site":     {[]string{"https://old.ci"}, "https://new.ci", map[string]string{"https://old.ci/wp/wp-content/x": "https://new.ci/wp/wp-content/x"}, 1},
	} {
		var dump strings.Builder
		dump.WriteString(strings.Repeat("INSERT INTO x VALUES (1,'padding');\n", 40000)) // over one block
		for v := range c.values {
			dump.WriteString("INSERT INTO wp_x VALUES ('" + strings.ReplaceAll(v, `\`, `\\`) + "');\n")
		}
		p := passesOf(t, dump.String(), c.olds, c.new)
		if len(p) != c.passes {
			t.Errorf("%s: %d passes, not %d: %v", name, len(p), c.passes, p)
		}
		for v, want := range c.values {
			if got := apply(v, p); got != want {
				t.Errorf("%s: %s became %s, not %s", name, v, got, want)
			}
		}
	}
}

func TestCheckDump(t *testing.T) {
	d := t.TempDir()
	put := func(name string, b []byte) string {
		p := filepath.Join(d, name)
		os.WriteFile(p, b, 0o600)
		return p
	}
	body := "-- MySQL dump 10.13\nCREATE TABLE `x_options` (a int);\n" + strings.Repeat("INSERT INTO `x_options` VALUES ('some text');\n", 60000) + "CREATE TABLE `x_posts` (a int);\nCREATE TABLE `x_plugin_options` (a int);\n"
	whole := body + "-- Dump completed on 2026-12-26\n"
	got, err := checkDump(put("ok.sql", []byte(whole)), 1<<40)
	if err != nil || len(got.prefixes) != 1 || got.prefixes[0] != "x_" || got.bytes != int64(len(whole)) {
		t.Fatalf("%+v %v", got, err)
	}
	var z bytes.Buffer
	zw := gzip.NewWriter(&z)
	zw.Write([]byte(whole))
	zw.Close()
	if got, err := checkDump(put("ok.sql.gz", z.Bytes()), 1<<40); err != nil || len(got.prefixes) != 1 {
		t.Fatalf("%+v %v", got, err)
	}
	for name, c := range map[string]struct {
		data []byte
		want string
	}{
		"cut.sql":    {[]byte(body), "incomplete"},
		"cut.sql.gz": {z.Bytes()[:z.Len()/2], "incomplete"},
		"photo.sql":  {[]byte("\x89PNG\x00\x00\x00"), "not an SQL export"},
		"page.sql":   {[]byte("<html>Sign in</html>"), "not an SQL export"},
		"empty.sql":  {nil, "not an SQL export"},
	} {
		if _, err := checkDump(put(name, c.data), 1<<40); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// phpMyAdmin does not mark the end of its exports.
	if _, err := checkDump(put("pma.sql", []byte("-- phpMyAdmin SQL Dump\nCREATE TABLE `wp_options` (a int);\n")), 1<<40); err != nil {
		t.Fatal(err)
	}
}

func TestConfigAddresses(t *testing.T) {
	in := "<?php\ndefine('WP_HOME','http://old.ci');\n  define( \"WP_SITEURL\", \"http://old.ci/wp\" );\ndefine('WP_CONTENT_URL', WP_HOME . '/c');\n"
	want := "<?php\ndefine( 'WP_HOME', 'https://new.ci' );\n  define( 'WP_SITEURL', 'https://new.ci/wp' );\ndefine('WP_CONTENT_URL', WP_HOME . '/c');\n"
	if got := string(replaceInConfig([]byte(in), "http://old.ci", "https://new.ci")); got != want {
		t.Fatalf("%s", got)
	}
	// A computed address already follows the site.
	in = "<?php\ndefine('WP_HOME', 'https://' . $_SERVER['HTTP_HOST']);\n"
	if got := string(replaceInConfig([]byte(in), "http://old.ci", "https://new.ci")); got != in {
		t.Fatalf("%s", got)
	}
}

func TestAdaptHostFiles(t *testing.T) {
	d := t.TempDir()
	os.MkdirAll(filepath.Join(d, "wp-content"), 0o755)
	os.WriteFile(filepath.Join(d, "wp-content", "object-cache.php"), []byte("<?php"), 0o644)
	os.WriteFile(filepath.Join(d, ".htaccess"), []byte("RewriteEngine On\n# php -- BEGIN cPanel-generated handler\n<IfModule mime_module>\n  AddHandler application/x-httpd-ea-php74___lsphp .php .php7 .phtml\n</IfModule>\nAddType text/css .css\nphp_value memory_limit 256M\nphp_value auto_prepend_file '/home/x/wordfence-waf.php'\n"), 0o644)
	os.WriteFile(filepath.Join(d, ".user.ini"), []byte("memory_limit = 256M\nauto_prepend_file = '/home/x/public_html/wordfence-waf.php'\n"), 0o644)
	var rep importReport
	if err := adaptHostFiles(d, true, &rep); err != nil {
		t.Fatal(err)
	}
	ht, _ := os.ReadFile(filepath.Join(d, ".htaccess"))
	if string(ht) != "RewriteEngine On\n# php -- BEGIN cPanel-generated handler\n<IfModule mime_module>\n  # AddHandler application/x-httpd-ea-php74___lsphp .php .php7 .phtml\n</IfModule>\nAddType text/css .css\nphp_value memory_limit 256M\n# php_value auto_prepend_file '/home/x/wordfence-waf.php'\n" {
		t.Fatalf("%s", ht)
	}
	ini, _ := os.ReadFile(filepath.Join(d, ".user.ini"))
	if string(ini) != "memory_limit = 256M\n; auto_prepend_file = '/home/x/public_html/wordfence-waf.php'\n" {
		t.Fatalf("%s", ini)
	}
	if fileExists(filepath.Join(d, "wp-content", "object-cache.php")) || len(rep.Notes) != 3 {
		t.Fatalf("%+v", rep.Notes)
	}
}

func TestUploadPieces(t *testing.T) {
	a, _, _ := newTestAgent(t)
	id := strings.Repeat("ab", 16)
	if err := a.uploadStart("boutique", id, 10); err != nil {
		t.Fatal(err)
	}
	piece := func(at int64, data string, want int64) {
		t.Helper()
		if n, err := a.uploadPiece("boutique", id, at, []byte(data)); err != nil || n != want {
			t.Fatalf("%d %v", n, err)
		}
	}
	piece(0, "hello", 5)
	piece(0, "hello", 5) // the answer was lost, the piece comes again
	piece(9, "x", 5)     // a hole
	piece(5, "world", 10)
	p, err := a.uploadPath("boutique", id)
	if b, _ := os.ReadFile(p); err != nil || string(b) != "helloworld" {
		t.Fatalf("%s %v", b, err)
	}
	if _, err := a.uploadPath("autre", id); err == nil {
		t.Fatal("the file of another site was given")
	}
	if _, err := a.uploadPiece("boutique", "../../../etc/passwd", 0, nil); err == nil {
		t.Fatal("path accepted as an id")
	}
	a.sweepUploads(timeNowPlus(uploadKept / 2))
	if !fileExists(p) {
		t.Fatal("removed too early")
	}
	a.sweepUploads(timeNowPlus(2 * uploadKept))
	if fileExists(p) {
		t.Fatal("never removed")
	}
}

func timeNowPlus(d time.Duration) time.Time { return time.Now().Add(d) }
