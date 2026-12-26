package main

// The address of a WordPress site that comes from somewhere else: read from its database and its wp-config.php, then
// replaced everywhere. The export is read first to know in which forms the old address is written (http, https, www,
// without a scheme, escaped by page builders…), so that only the passes that are needed run: on a large database each
// pass reads every table.

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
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

// addressPass is one replacement. aside: it only puts a longer address out of the way, or back. hits is how many the
// export holds, to tell how far the work is.
type addressPass struct {
	from, to string
	aside    bool
	hits     int
}

// goesOn tells how an address goes on right after a match, when it does: what was found is only the start of a longer
// one (example.com in example.com.au, example.com/blog in example.com/blogs). Empty when the match is whole.
func goesOn(after string) string {
	word := func(i int) bool {
		if i >= len(after) {
			return false
		}
		c := after[i]
		return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
	}
	switch {
	case after == "":
		return ""
	case word(0) || after[0] == '-' || after[0] == '_':
		return after[:1]
	case after[0] == '.' && word(1), after[0] == ':' && word(1) && after[1] <= '9':
		return after[:2]
	}
	return ""
}

// maxPasses is far above what a site needs: a database made to need thousands would keep the site offline for nothing.
const maxPasses = 200

// asideKey stands for an address while the others are replaced: as long as it, so that no value outgrows its column (WP-CLI
// would leave that row out), and no address itself.
func asideKey(key string) string { return "~" + key[1:] }

// passesFor replaces from by to, but not where it is the start of a longer address. Those are put aside first and back
// after: WP-CLI could do it in one pass with a regular expression, but then reads every row, thirty times slower.
// stand is what takes the place of from meanwhile; rest is the folder the new address adds to the old one: the places
// already at the new address stay as they are.
func passesFor(from, to, stand, rest string, at foundAddress) []addressPass {
	var out []addressPass
	put := func(from, to string) { out = append(out, addressPass{from: from, to: to, aside: true}) }
	for _, m := range at.more {
		put(from+m, stand+m)
	}
	if at.moved {
		put(from+rest, stand+rest)
		for _, m := range at.movedMore { // in fact longer than the new address: to replace after all
			put(stand+rest+m, from+rest+m)
		}
	}
	out = append(out, addressPass{from: from, to: to})
	if len(at.more) > 0 || at.moved {
		put(stand, from)
	}
	return out
}

func weighed(passes []addressPass, hits int) []addressPass {
	for i := range passes {
		if !passes[i].aside {
			passes[i].hits = hits
		}
	}
	return passes
}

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

// foundAddress is what a dump holds of an address in one form.
type foundAddress struct {
	any       int
	plain     int      // in http
	more      []string // how it goes on where it is the start of a longer address
	moved     bool     // already followed by what the new address adds to it
	movedMore []string // how it goes on after that
}

// addressRest is the folder newKey adds to key, if any ("/new"). Any other addition makes it a longer address.
func addressRest(key, newKey string) string {
	if rest, ok := strings.CutPrefix(newKey, key); ok && strings.HasPrefix(rest, "/") {
		return rest
	}
	return ""
}

func addOnce(list []string, s string) []string {
	if s == "" || slices.Contains(list, s) {
		return list
	}
	return append(list, s)
}

// findAddresses says which forms of these addresses, and of the new one, a dump contains: [key][form].
func findAddresses(r io.Reader, keys []string, newKey string) (map[string][]foundAddress, error) {
	found := map[string][]foundAddress{}
	type needle struct {
		at        *foundAddress
		text, pre []byte
		rest      string
	}
	var needles []needle
	for _, k := range append(slices.Clone(keys), newKey) {
		if found[k] != nil {
			continue
		}
		found[k] = make([]foundAddress, len(addressForms))
		for i, f := range addressForms {
			// A dump escapes each backslash of the value.
			slash := strings.ReplaceAll(f.slash, `\`, `\\`)
			needles = append(needles, needle{&found[k][i], []byte(slash + slash + strings.ReplaceAll(k, "/", slash)), []byte("http" + f.colon),
				strings.ReplaceAll(addressRest(k, newKey), "/", slash)})
		}
	}
	buf := make([]byte, 1<<20)
	kept := 0
	for {
		n, err := fill(r, buf[kept:])
		block := buf[:kept+n]
		for _, nd := range needles {
			for from := 0; ; {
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
				// Whole in what was kept: counted with the block before.
				if from > kept {
					nd.at.any++
					if bytes.EqualFold(block[max(0, at-len(nd.pre)):at], nd.pre) {
						nd.at.plain++
					}
				}
				// Near the end of the block, what follows is not known yet: this place is read again with the next one.
				after := block[from:min(len(block), from+maxAddress/4)]
				if err != io.EOF && len(after) < maxAddress/4 {
					continue
				}
				nd.at.more = addOnce(nd.at.more, goesOn(string(after[:min(2, len(after))])))
				if nd.rest != "" && bytes.HasPrefix(after, []byte(nd.rest)) {
					nd.at.moved = true
					nd.at.movedMore = addOnce(nd.at.movedMore, goesOn(string(after[len(nd.rest):])))
				}
			}
		}
		if err == io.EOF {
			return found, nil
		}
		if err != nil {
			return nil, err
		}
		kept = copy(buf, block[len(block)-min(maxAddress, len(block)):])
	}
}

// everyForm puts together how an address goes on in all its forms: a pass of WP-CLI for one form also replaces its JSON
// version, which is another form.
func everyForm(at []foundAddress) (all foundAddress) {
	for _, f := range at {
		all.moved = all.moved || f.moved
		for _, m := range f.more {
			all.more = addOnce(all.more, m)
		}
		for _, m := range f.movedMore {
			all.movedMore = addOnce(all.movedMore, m)
		}
	}
	return all
}

// nestedForm tells that the address is only there in a deeper JSON than form i. WP-CLI replaces the JSON writing too, so
// the pass of the domain would reach the address of a folder first: this one needs its own pass at the same step.
func nestedForm(found []foundAddress, i int) bool {
	for j := i + 1; j <= 2; j++ {
		if found[j].any > 0 {
			return true
		}
	}
	return false
}

// addressPasses lists the replacements to run, in order. Each old address is first replaced without its scheme, once;
// what was in http then goes to https at the new address. When the new address starts with the old one, it is always put
// aside: the pass of the form before may have written it.
func addressPasses(oldKeys []string, newKey string, found map[string][]foundAddress) []addressPass {
	var out []addressPass
	for i, f := range addressForms {
		slashes := func(s string) string { return strings.ReplaceAll(s, "/", f.slash) }
		enc := func(key string) string { return f.slash + f.slash + slashes(key) }
		http := 0
		for _, k := range oldKeys {
			if found[k][i].any == 0 && !(strings.Contains(k, "/") && nestedForm(found[k], i)) {
				continue
			}
			http += found[k][i].plain
			if k == newKey {
				continue
			}
			at, rest := everyForm(found[k]), addressRest(k, newKey)
			if added, ok := strings.CutPrefix(newKey, k); ok {
				at.more = addOnce(at.more, goesOn(added))
				at.moved = at.moved || rest != ""
			}
			out = append(out, weighed(passesFor(enc(k), enc(newKey), enc(asideKey(k)), slashes(rest), at), found[k][i].any)...)
		}
		if http > 0 {
			longer := foundAddress{more: everyForm(found[newKey]).more}
			out = append(out, weighed(passesFor("http"+f.colon+enc(newKey), "https"+f.colon+enc(newKey), "http"+f.colon+enc(asideKey(newKey)), "", longer), http)...)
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

var errNoRoom = errors.New("not enough free disk for this database (the site was not touched)")

// checkDump reads an export to its end before anything is touched: it is SQL, it is whole, and it tells the prefix of
// the WordPress tables it holds. A compressed one is not read further than room, what the disk can take.
func checkDump(file string, room int64) (dumpInfo, error) {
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
		if d.bytes += int64(n); d.bytes > room {
			return d, errNoRoom
		}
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
		if posts[p] && p != "" {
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
func (a *Agent) replaceAddresses(slug, dump string, size int64, olds []string, newURL string, step func(done, total int)) (int, error) {
	newKey := addressKey(newURL)
	keys := oldAddresses(olds, newKey)
	if len(keys) == 0 {
		return 0, nil
	}
	r, err := openSQL(dump)
	if err != nil {
		return 0, err
	}
	found, err := findAddresses(r, keys, newKey)
	r.Close()
	if err != nil {
		return 0, err
	}
	passes := addressPasses(keys, newKey, found)
	if len(passes) > maxPasses {
		return 0, errors.New("the database names too many addresses that start like the old one")
	}
	// WP-CLI runs the wp-config.php of the site: one made to wait must not hold the server's queue of heavy work.
	end := time.Now().Add(20*time.Minute + time.Duration(len(passes))*atLeast(size, 2<<20))
	all, before, total := 0, 0, 0
	for _, p := range passes {
		all += p.hits
	}
	for _, p := range passes {
		step(before, all)
		n, err := a.searchReplace(slug, max(time.Until(end), time.Second), p.from, p.to, func(done int) { step(before+min(max(done, 0), p.hits), all) })
		if err != nil {
			return total, err
		}
		before += p.hits
		if !p.aside {
			total += n
		}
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
	_ = filepath.WalkDir(filepath.Join(webroot, "wp-content", "uploads"), func(p string, d os.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() || !strings.HasSuffix(d.Name(), ".css") {
			return nil
		}
		b, err := readFileNoFollow(p) // the generated ones are small
		if err != nil {
			return nil
		}
		s := string(b)
		for _, k := range oldAddresses(olds, newKey) {
			if k != newKey {
				s = replaceExact(s, "//"+k, "//"+newKey, addressRest(k, newKey))
			}
		}
		s = replaceExact(s, "http://"+newKey, "https://"+newKey, "")
		if s != string(b) && os.WriteFile(p, []byte(s), 0o644) == nil {
			changed++
		}
		return nil
	})
	return changed
}

// replaceExact is passesFor on a text.
func replaceExact(s, from, to, rest string) string {
	var out strings.Builder
	for {
		before, after, found := strings.Cut(s, from)
		out.WriteString(before)
		if !found {
			return out.String()
		}
		if goesOn(after) != "" || rest != "" && strings.HasPrefix(after, rest) && goesOn(after[len(rest):]) == "" {
			out.WriteString(from)
		} else {
			out.WriteString(to)
		}
		s = after
	}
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
