package main

// The address of a WordPress site that comes from somewhere else: read from its database and its wp-config.php, then
// replaced everywhere. The export is read first to know in which forms the old address is written (http, https, www,
// without a scheme, escaped by page builders…), so that only the passes that are needed run: on a large database each
// pass reads every table.

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// openSQL opens a dump, plain or gzip.
func openSQL(file string) (io.ReadCloser, error) {
	f, err := os.Open(file)
	if err != nil {
		return nil, err
	}
	br := bufio.NewReaderSize(f, 1<<20)
	if head, _ := br.Peek(2); len(head) == 2 && head[0] == 0x1f && head[1] == 0x8b {
		zr, err := gzip.NewReader(br)
		if err != nil {
			f.Close()
			return nil, err
		}
		return struct {
			io.Reader
			io.Closer
		}{zr, f}, nil
	}
	return struct {
		io.Reader
		io.Closer
	}{br, f}, nil
}

// addressForms are the ways an address is written in a database, as WP-CLI has to look for them.
var addressForms = []struct{ slash, colon string }{
	{`/`, `:`},
	{`\/`, `:`},    // JSON (Elementor, Gutenberg settings, sliders)
	{`\\\/`, `:`},  // JSON kept inside JSON
	{`%2F`, `%3A`}, // in a link
	{`%2f`, `%3a`},
}

type addressPass struct{ from, to string }

// addressKey is an address without its scheme and its trailing slash: "example.com/blog".
func addressKey(address string) string {
	_, rest, ok := strings.Cut(strings.TrimSpace(address), "://")
	if !ok {
		return ""
	}
	return strings.TrimRight(rest, "/")
}

// otherWWW is the same address with www. when it has none, and the reverse.
func otherWWW(key string) string {
	if strings.HasPrefix(key, "www.") {
		return key[4:]
	}
	return "www." + key
}

// fill reads until buf is full. io.EOF is the normal end only: a gzip file cut short keeps its own error.
func fill(r io.Reader, buf []byte) (n int, err error) {
	for n < len(buf) && err == nil {
		var m int
		m, err = r.Read(buf[n:])
		n += m
	}
	return n, err
}

// maxAddress bounds what has to be read again at the edge of two blocks: an address in its longest form.
const maxAddress = 4096

// findAddresses says which forms of these addresses a dump contains. The result is indexed by [key][form].
func findAddresses(r io.Reader, keys []string) (map[string][]bool, map[string][]bool, error) {
	any, plainHTTP := map[string][]bool{}, map[string][]bool{}
	type needle struct {
		key       string
		form      int
		text, pre []byte
	}
	var needles []needle
	for _, k := range keys {
		any[k], plainHTTP[k] = make([]bool, len(addressForms)), make([]bool, len(addressForms))
		for i, f := range addressForms {
			// A dump escapes each backslash of the value.
			slash := strings.ReplaceAll(f.slash, `\`, `\\`)
			needles = append(needles, needle{k, i, []byte(slash + slash + strings.ReplaceAll(k, "/", slash)), []byte("http" + f.colon)})
		}
	}
	buf := make([]byte, 1<<20)
	kept := 0
	for {
		n, err := fill(r, buf[kept:])
		block := buf[:kept+n]
		for _, nd := range needles {
			for from := 0; !(any[nd.key][nd.form] && plainHTTP[nd.key][nd.form]); {
				i := bytes.Index(block[from:], nd.text)
				if i < 0 {
					break
				}
				at := from + i
				from = at + len(nd.text)
				// "/" also ends the escaped forms: what precedes must not be one more backslash.
				if at > 0 && block[at-1] == '\\' {
					continue
				}
				any[nd.key][nd.form] = true
				if bytes.HasSuffix(bytes.ToLower(block[max(0, at-len(nd.pre)):at]), bytes.ToLower(nd.pre)) {
					plainHTTP[nd.key][nd.form] = true
				}
			}
		}
		if err == io.EOF {
			return any, plainHTTP, nil
		}
		if err != nil {
			return nil, nil, err
		}
		kept = copy(buf, block[len(block)-min(maxAddress, len(block)):])
	}
}

// addressPasses lists the replacements to run, in order. Each old address is first replaced without its scheme, once;
// what was in http then goes to https at the new address. No pass can find what an earlier one wrote.
func addressPasses(oldKeys []string, newKey string, any, plainHTTP map[string][]bool) []addressPass {
	var out []addressPass
	for i, f := range addressForms {
		enc := func(key string) string { return f.slash + f.slash + strings.ReplaceAll(key, "/", f.slash) }
		http := false
		for _, k := range oldKeys {
			if any[k] == nil || !any[k][i] {
				continue
			}
			http = http || plainHTTP[k][i]
			if k != newKey {
				out = append(out, addressPass{enc(k), enc(newKey)})
			}
		}
		if http {
			out = append(out, addressPass{"http" + f.colon + enc(newKey), "https" + f.colon + enc(newKey)})
		}
	}
	return out
}

// oldAddresses lists the addresses to look for, each with and without www. The new address may start with an old one
// (example.com becoming example.com.preview.host): that one goes first, or it would be found again in what the others
// wrote. Then the longest first: the address of a sub-folder is lost once the one above it is replaced.
func oldAddresses(addresses []string, newKey string) []string {
	var out []string
	seen := map[string]bool{"": true}
	for _, a := range addresses {
		k := addressKey(a)
		if k == "" {
			continue
		}
		for _, v := range []string{k, otherWWW(k)} {
			if !seen[v] {
				seen[v] = true
				out = append(out, v)
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if p, q := strings.HasPrefix(newKey, out[i]), strings.HasPrefix(newKey, out[j]); p != q {
			return p
		}
		return len(out[i]) > len(out[j])
	})
	return out
}

var (
	optionsTableRe = regexp.MustCompile("(?i)CREATE TABLE (?:IF NOT EXISTS )?(?:`[^`]{1,64}`\\.)?[`\"]?([A-Za-z0-9_]{0,40})options[`\"]?[\\s(]")
	postsTableRe   = regexp.MustCompile("(?i)CREATE TABLE (?:IF NOT EXISTS )?(?:`[^`]{1,64}`\\.)?[`\"]?([A-Za-z0-9_]{0,40})posts[`\"]?[\\s(]")
	statementRe    = regexp.MustCompile("(?i)(?:CREATE TABLE|INSERT (?:IGNORE )?INTO|REPLACE INTO|DROP TABLE)\\s")
	dumpHeadRe     = regexp.MustCompile("(?i)-- (?:MySQL|MariaDB) dump ")
)

type dumpInfo struct {
	prefixes []string // of the WordPress tables found
	bytes    int64    // once decompressed
}

// checkDump reads an export to its end before anything is touched: it is SQL, it is whole, and it tells the prefix of
// the WordPress tables it holds.
func checkDump(file string) (dumpInfo, error) {
	var d dumpInfo
	r, err := openSQL(file)
	if err != nil {
		return d, fmt.Errorf("the database file cannot be read: %w", err)
	}
	defer r.Close()
	buf := make([]byte, 1<<20)
	kept, statement, dump := 0, false, false
	options, posts := map[string]bool{}, map[string]bool{}
	var tail []byte
	for first := true; ; first = false {
		n, err := fill(r, buf[kept:])
		block := buf[:kept+n]
		d.bytes += int64(n)
		if first {
			if bytes.IndexByte(block[:min(len(block), 4096)], 0) >= 0 {
				return d, fmt.Errorf("the database file is not an SQL export")
			}
			dump = dumpHeadRe.Match(block[:min(len(block), 4096)])
		}
		statement = statement || statementRe.Match(block)
		// Only the lines that create a table are looked at: a regular expression over gigabytes of rows takes minutes.
		for at := 0; ; {
			i := bytes.Index(block[at:], []byte("CREATE TABLE"))
			if i < 0 {
				break
			}
			at += i
			line := block[at:min(len(block), at+256)]
			if m := optionsTableRe.FindSubmatch(line); m != nil {
				options[string(m[1])] = true
			}
			if m := postsTableRe.FindSubmatch(line); m != nil {
				posts[string(m[1])] = true
			}
			at += len("CREATE TABLE")
		}
		tail = append(tail[:0], block[max(0, len(block)-1024):]...)
		if err == io.EOF {
			break
		}
		if err != nil {
			return d, fmt.Errorf("the database file is damaged or incomplete: %w", err)
		}
		kept = copy(buf, block[len(block)-min(512, len(block)):])
	}
	if !statement {
		return d, fmt.Errorf("the database file is not an SQL export: no table found in it")
	}
	if dump && !bytes.Contains(tail, []byte("Dump completed")) {
		return d, fmt.Errorf("the database file is incomplete: its end is missing. Export it again")
	}
	for p := range options {
		if posts[p] {
			d.prefixes = append(d.prefixes, p)
		}
	}
	return d, nil
}

// wpDefineRe finds a constant of wp-config.php whose value is written in full (not computed).
func wpDefineRe(name string) *regexp.Regexp {
	return regexp.MustCompile(`(?m)^(\s*)define\(\s*['"]` + name + `['"]\s*,\s*(?:'([^'\\]*)'|"([^"\\$]*)")\s*\)\s*;`)
}

func wpDefine(src []byte, name string) string {
	if m := wpDefineRe(name).FindSubmatch(src); m != nil {
		return string(m[2]) + string(m[3])
	}
	return ""
}

// readAddresses gives the addresses the imported WordPress knows itself by: its options, and the constants that override them.
func (a *Agent) readAddresses(db siteDB, prefix string, wpConfig []byte) (home string, all []string, err error) {
	out, err := a.siteQuery(db, fmt.Sprintf("SELECT option_name, option_value FROM `%soptions` WHERE option_name IN ('home','siteurl');", prefix))
	if err != nil {
		return "", nil, err
	}
	got := map[string]string{}
	for _, l := range strings.Split(out, "\n") {
		if k, v, ok := strings.Cut(l, "\t"); ok {
			got[k] = strings.TrimSpace(v)
		}
	}
	for _, v := range []string{wpDefine(wpConfig, "WP_HOME"), got["home"], got["siteurl"], wpDefine(wpConfig, "WP_SITEURL")} {
		if addressKey(v) == "" {
			continue
		}
		if home == "" {
			home = strings.TrimRight(v, "/")
		}
		// siteurl is often home and a folder: replacing home does both.
		covered := false
		for _, o := range all {
			covered = covered || addressKey(v) == addressKey(o) || strings.HasPrefix(addressKey(v), addressKey(o)+"/")
		}
		if !covered {
			all = append(all, v)
		}
	}
	return home, all, nil
}

// replaceAddresses rewrites the old addresses of an imported WordPress in its database, in every form the dump holds.
func (a *Agent) replaceAddresses(slug, dump string, olds []string, newURL string, step func(done, total int)) (int, error) {
	newKey := addressKey(newURL)
	keys := oldAddresses(olds, newKey)
	if len(keys) == 0 {
		return 0, nil
	}
	r, err := openSQL(dump)
	if err != nil {
		return 0, err
	}
	any, plainHTTP, err := findAddresses(r, keys)
	r.Close()
	if err != nil {
		return 0, err
	}
	total := 0
	passes := addressPasses(keys, newKey, any, plainHTTP)
	for i, p := range passes {
		step(i, len(passes))
		n, err := a.wpSearchReplace(slug, p.from, p.to)
		if err != nil {
			return total, err
		}
		total += n
	}
	return total, nil
}

// replaceInConfig moves the constants of wp-config.php that hold the site's address to the new one.
func replaceInConfig(src []byte, home, newURL string) []byte {
	for _, name := range []string{"WP_HOME", "WP_SITEURL"} {
		old := wpDefine(src, name)
		if addressKey(old) == "" {
			continue
		}
		v := newURL
		if name == "WP_SITEURL" {
			if rest, ok := strings.CutPrefix(addressKey(old), addressKey(home)+"/"); ok {
				v += "/" + rest
			}
		}
		src = wpDefineRe(name).ReplaceAllFunc(src, func(m []byte) []byte {
			indent := m[:len(m)-len(bytes.TrimLeft(m, " \t\r\n"))]
			return append(append([]byte{}, indent...), "define( '"+name+"', "+phpString(v)+" );"...)
		})
	}
	return src
}

// replaceInStyles rewrites the old address in the style sheets that page builders generate under uploads: they are files,
// which a replacement in the database does not reach.
func replaceInStyles(webroot string, olds []string, newURL string) int {
	changed := 0
	newKey := addressKey(newURL)
	keys := oldAddresses(olds, newKey)
	_ = filepath.WalkDir(filepath.Join(webroot, "wp-content", "uploads"), func(p string, d os.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() || !strings.HasSuffix(d.Name(), ".css") {
			return nil
		}
		if fi, err := d.Info(); err != nil || fi.Size() > 8<<20 {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return nil
		}
		s := string(b)
		for _, k := range keys {
			if k != newKey {
				s = strings.ReplaceAll(s, "//"+k, "//"+newKey)
			}
		}
		s = strings.ReplaceAll(s, "http://"+newKey, "https://"+newKey)
		if s != string(b) && os.WriteFile(p, []byte(s), 0o644) == nil {
			changed++
		}
		return nil
	})
	return changed
}

type siteDB struct {
	Host     string `json:"host"`
	Name     string `json:"name"`
	User     string `json:"user"`
	Password string `json:"password"`
}

// siteQuery reads the site's database with the site's own account.
func (a *Agent) siteQuery(db siteDB, sql string) (string, error) {
	if !identRe.MatchString(db.Name) || !identRe.MatchString(db.User) {
		return "", fmt.Errorf("invalid database parameters")
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"exec", "-i", "-e", "MYSQL_PWD=" + db.Password, a.cfg.MariaDB, "mariadb", "-u", db.User, "-N", "-B", db.Name},
		Stdin: strings.NewReader(sql + "\n"), Timeout: 2 * time.Minute})
	return string(out), err
}
