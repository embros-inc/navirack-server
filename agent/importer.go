package main

// Site import: a cPanel full backup (cpmove / backup-*.tar.gz), or any archive of a WordPress or
// static/PHP site (tar, tar.gz, zip) with its SQL dump, in the same archive or in a file of its own.
// They come from the site's own volume (uploaded by SFTP), from the panel (sent from a browser) or over
// HTTPS. Everything is extracted and checked in the agent's staging area before the site is touched; then
// the files take the place of the web root, the dump goes into the environment's database and WordPress is
// pointed at its new database and address.

import (
	"archive/tar"
	"archive/zip"
	"bufio"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"syscall"
)

// importReserve is the disk an import never uses: the other sites, the databases and the panel live on it.
const importReserve = 1 << 30

// importRoom is what an archive may take once extracted in dir. No size is written in the code: the limit is the
// machine's own disk (and its count of files), which also stops an archive made to swell without end.
func importRoom(dir string) (bytes int64, entries int, err error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return 0, 0, err
	}
	bytes = int64(st.Bavail)*int64(st.Bsize) - importReserve
	if bytes <= 0 {
		return 0, 0, errors.New("not enough free disk to import (the site was not touched)")
	}
	entries = math.MaxInt
	if st.Files > 0 { // 0: the file system has no such limit
		entries = int(st.Ffree / 2)
	}
	return bytes, entries, nil
}

type importSpec struct {
	// Path inside the site ("/import/site.tar.gz"), https:// URL, or "upload:<id>" for a file sent through the panel.
	Source   string `json:"source"`
	DBSource string `json:"dbSource"` // the database, when it is not in the archive: .sql, .sql.gz, or an archive that holds it
	URL      string `json:"url"`      // the site's new address (https://…)
	DB       siteDB `json:"db"`
}

// importNote is something the person should know about their site; the panel words it.
type importNote struct {
	Code  string `json:"code"`
	Value string `json:"value,omitempty"`
}

type importReport struct {
	Kind         string       `json:"kind"` // cpanel | wordpress | files
	Files        int          `json:"files"`
	Bytes        int64        `json:"bytes"`
	SQLFile      string       `json:"sqlFile,omitempty"`
	TablePrefix  string       `json:"tablePrefix,omitempty"`
	OldURL       string       `json:"oldUrl,omitempty"`
	Replacements int          `json:"replacements"`
	Warnings     []string     `json:"warnings"`
	Notes        []importNote `json:"notes"`
}

func (r *importReport) note(code, value string) { r.Notes = append(r.Notes, importNote{code, value}) }

// extractArchive unpacks tar, tar.gz or zip into dst. Absolute paths and ".." are refused,
// links and special files are skipped (counted in skipped): nothing can land outside dst.
func extractArchive(file, dst string) (files int, bytes int64, skipped int, err error) {
	return extractWatched(file, dst, func(int64, int64) {})
}

func extractWatched(file, dst string, read func(done, total int64)) (files int, bytes int64, skipped int, err error) {
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return 0, 0, 0, err
	}
	maxBytes, maxEntries, err := importRoom(dst)
	if err != nil {
		return 0, 0, 0, err
	}
	entries := 0
	f, err := os.Open(file)
	if err != nil {
		return 0, 0, 0, err
	}
	defer f.Close()
	head := make([]byte, 262)
	n, _ := io.ReadFull(f, head)
	head = head[:n]
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return 0, 0, 0, err
	}
	fi, err := f.Stat()
	if err != nil {
		return 0, 0, 0, err
	}
	target := func(name string) (string, error) {
		if entries++; entries > maxEntries {
			return "", errors.New("too many files in the archive for this server's disk")
		}
		name = strings.ReplaceAll(name, "\\", "/")
		if strings.HasPrefix(name, "/") || strings.ContainsRune(name, 0) {
			return "", fmt.Errorf("unsafe path in archive: %q", name)
		}
		clean := path.Clean(name)
		if clean == ".." || strings.HasPrefix(clean, "../") {
			return "", fmt.Errorf("unsafe path in archive: %q", name)
		}
		return filepath.Join(dst, filepath.FromSlash(clean)), nil
	}
	write := func(p string, r io.Reader, mode os.FileMode) error {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			return err
		}
		out, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			return err
		}
		w, err := io.Copy(out, io.LimitReader(r, maxBytes-bytes+1))
		bytes += w
		if cerr := out.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			return err
		}
		if bytes > maxBytes {
			return errors.New("not enough free disk for this archive once extracted (the site was not touched)")
		}
		files++
		return nil
	}
	perm := func(m os.FileMode, dir bool) os.FileMode {
		if dir {
			return 0o755
		}
		if m&0o111 != 0 {
			return 0o755
		}
		return 0o644
	}

	switch {
	case len(head) >= 4 && string(head[:4]) == "PK\x03\x04":
		zr, err := zip.NewReader(f, fi.Size())
		if err != nil {
			return 0, 0, 0, err
		}
		var total, done int64
		for _, e := range zr.File {
			total += int64(e.CompressedSize64)
		}
		for _, e := range zr.File {
			read(done, total)
			done += int64(e.CompressedSize64)
			p, err := target(e.Name)
			if err != nil {
				return files, bytes, skipped, err
			}
			m := e.Mode()
			switch {
			case m.IsDir():
				if err := os.MkdirAll(p, 0o755); err != nil {
					return files, bytes, skipped, err
				}
			case m.IsRegular():
				if e.Flags&1 != 0 {
					return files, bytes, skipped, errors.New("this archive is protected by a password: make it again without one")
				}
				rc, err := e.Open()
				if err != nil {
					return files, bytes, skipped, err
				}
				err = write(p, rc, perm(m, false))
				rc.Close()
				if err != nil {
					return files, bytes, skipped, err
				}
			default:
				skipped++
			}
		}
		return files, bytes, skipped, nil
	default:
		var r io.Reader = bufio.NewReader(&watchedReader{r: f, total: fi.Size(), read: read})
		if len(head) >= 2 && head[0] == 0x1f && head[1] == 0x8b {
			zr, err := gzip.NewReader(r)
			if err != nil {
				return 0, 0, 0, err
			}
			defer zr.Close()
			r = zr
		} else if len(head) < 262 || string(head[257:262]) != "ustar" {
			return 0, 0, 0, errors.New("unknown archive format (expected .tar, .tar.gz or .zip)")
		}
		tr := tar.NewReader(r)
		for {
			h, err := tr.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				return files, bytes, skipped, err
			}
			p, err := target(h.Name)
			if err != nil {
				return files, bytes, skipped, err
			}
			switch h.Typeflag {
			case tar.TypeDir:
				if err := os.MkdirAll(p, 0o755); err != nil {
					return files, bytes, skipped, err
				}
			case tar.TypeReg:
				if err := write(p, tr, perm(os.FileMode(h.Mode), false)); err != nil {
					return files, bytes, skipped, err
				}
			default:
				skipped++
			}
		}
		return files, bytes, skipped, nil
	}
}

// watchedReader tells how much of a file was read.
type watchedReader struct {
	r           io.Reader
	done, total int64
	read        func(done, total int64)
}

func (w *watchedReader) Read(p []byte) (int, error) {
	n, err := w.r.Read(p)
	w.done += int64(n)
	w.read(w.done, w.total)
	return n, err
}

type located struct {
	kind    string
	webroot string
	sql     string
	prefix  string
	dbName  string
}

var (
	prefixDefRe = regexp.MustCompile(`\$table_prefix\s*=\s*['"]([A-Za-z0-9_]{1,40})['"]`)
	dbNameDefRe = regexp.MustCompile(`define\(\s*['"]DB_NAME['"]\s*,\s*['"]([^'"]{1,64})['"]`)
)

// walkDepth lists the files under root up to a depth (root's children are depth 1).
func walkDepth(root string, max int, fn func(p string, d os.DirEntry, depth int)) {
	var walk func(dir string, depth int)
	walk = func(dir string, depth int) {
		if depth > max {
			return
		}
		des, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		sort.Slice(des, func(i, j int) bool { return des[i].Name() < des[j].Name() })
		for _, d := range des {
			p := filepath.Join(dir, d.Name())
			if d.Name() == "__MACOSX" { // the shadow copies macOS adds to its ZIP files
				continue
			}
			fn(p, d, depth)
			if d.IsDir() {
				walk(p, depth+1)
			}
		}
	}
	walk(root, 1)
}

func largest(files []string) string {
	best, size := "", int64(-1)
	for _, f := range files {
		if fi, err := os.Stat(f); err == nil && fi.Size() > size {
			best, size = f, fi.Size()
		}
	}
	return best
}

// locateSite finds, in an extracted archive, the web root, the SQL dump and the WordPress settings.
func locateSite(dir string) located {
	var l located
	var wpConfigs, wpDirs, sqls []string
	var cpanelHome string
	walkDepth(dir, 5, func(p string, d os.DirEntry, depth int) {
		switch {
		case d.IsDir() && d.Name() == "homedir" && cpanelHome == "":
			if fi, err := os.Stat(filepath.Join(p, "public_html")); err == nil && fi.IsDir() {
				cpanelHome = p
			}
		case !d.IsDir() && d.Name() == "wp-config.php":
			wpConfigs = append(wpConfigs, p)
		case d.IsDir() && (d.Name() == "wp-content" || d.Name() == "wp-includes"):
			wpDirs = append(wpDirs, p)
		case !d.IsDir() && (strings.HasSuffix(d.Name(), ".sql") || strings.HasSuffix(d.Name(), ".sql.gz")):
			sqls = append(sqls, p)
		}
	})
	if cpanelHome != "" {
		l.kind, l.webroot = "cpanel", filepath.Join(cpanelHome, "public_html")
		// cPanel puts the dumps in mysql/ next to homedir/.
		var dumps []string
		for _, s := range sqls {
			if filepath.Base(filepath.Dir(s)) == "mysql" {
				dumps = append(dumps, s)
			}
		}
		sqls = dumps
	} else if len(wpConfigs) > 0 {
		sort.Slice(wpConfigs, func(i, j int) bool { return strings.Count(wpConfigs[i], "/") < strings.Count(wpConfigs[j], "/") })
		l.kind, l.webroot = "wordpress", filepath.Dir(wpConfigs[0])
	} else if len(wpDirs) > 0 { // a WordPress sent without its wp-config.php
		sort.Slice(wpDirs, func(i, j int) bool { return strings.Count(wpDirs[i], "/") < strings.Count(wpDirs[j], "/") })
		l.kind, l.webroot = "wordpress", filepath.Dir(wpDirs[0])
	} else {
		l.kind, l.webroot = "files", dir
		des, _ := os.ReadDir(dir)
		des = slices.DeleteFunc(des, func(d os.DirEntry) bool { return d.Name() == "__MACOSX" || d.Name() == ".DS_Store" })
		if len(des) == 1 && des[0].IsDir() {
			l.webroot = filepath.Join(dir, des[0].Name())
		}
	}
	if b, err := os.ReadFile(filepath.Join(l.webroot, "wp-config.php")); err == nil {
		if m := prefixDefRe.FindSubmatch(b); m != nil {
			l.prefix = string(m[1])
		}
		if m := dbNameDefRe.FindSubmatch(b); m != nil {
			l.dbName = string(m[1])
		}
		if l.kind == "files" {
			l.kind = "wordpress"
		}
	}
	// The dump of the site's own database when it can be told apart, else the largest one.
	for _, s := range sqls {
		base := strings.TrimSuffix(strings.TrimSuffix(filepath.Base(s), ".gz"), ".sql")
		if l.dbName != "" && base == l.dbName {
			l.sql = s
		}
	}
	if l.sql == "" {
		l.sql = largest(sqls)
	}
	return l
}

// phpString quotes a value for a single-quoted PHP string.
func phpString(s string) string {
	return "'" + strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(s) + "'"
}

// rewriteWpConfig points wp-config.php at the new database (other settings, salts included, are kept).
func rewriteWpConfig(src []byte, vals map[string]string) ([]byte, []string) {
	out := string(src)
	var missing []string
	for _, k := range []string{"DB_NAME", "DB_USER", "DB_PASSWORD", "DB_HOST"} {
		re := regexp.MustCompile(`define\(\s*['"]` + k + `['"]\s*,\s*(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^)]*)\s*\)`)
		repl := "define( '" + k + "', " + phpString(vals[k]) + " )"
		if !re.MatchString(out) {
			missing = append(missing, k)
			continue
		}
		out = re.ReplaceAllLiteralString(out, repl)
	}
	return []byte(out), missing
}

// importFile brings a source of the import within reach: the file itself when it was sent through the panel (nobody but
// the agent writes there), a copy in stage otherwise.
func (a *Agent) importFile(slug, vol, source, stage, name string) (string, error) {
	if id, ok := strings.CutPrefix(source, "upload:"); ok {
		return a.uploadPath(slug, id)
	}
	dst := filepath.Join(stage, name)
	if strings.HasPrefix(source, "https://") {
		// A client picks this URL, so guard it against SSRF: https only, private/local addresses
		// refused (re-checked on the connected IP, so redirects and DNS rebinding are covered too),
		// size-capped. Replaces curl -fsSL, which followed redirects to any address unguarded.
		room, _, err := importRoom(stage)
		if err != nil {
			return "", err
		}
		return dst, a.downloadHTTPS(source, dst, room, func(r io.Reader, size int64) io.Reader { return a.progress.reader(slug, "fetch", r, size) })
	}
	p, err := resolve(vol, source)
	if err != nil {
		return "", err
	}
	fi, err := os.Stat(p)
	if err != nil || !fi.Mode().IsRegular() {
		return "", errors.New("archive not found in the site")
	}
	if room, _, err := importRoom(stage); err != nil {
		return "", err
	} else if fi.Size() > room {
		return "", errors.New("not enough free disk to import (the site was not touched)")
	}
	return dst, copyFile(p, dst, 0o600)
}

func isArchive(file string) bool {
	f, err := os.Open(file)
	if err != nil {
		return false
	}
	defer f.Close()
	var r io.Reader = f
	head := make([]byte, 262)
	n, _ := io.ReadFull(f, head)
	if n >= 4 && string(head[:4]) == "PK\x03\x04" {
		return true
	}
	if n >= 2 && head[0] == 0x1f && head[1] == 0x8b {
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return false
		}
		if r, err = gzip.NewReader(f); err != nil {
			return false
		}
		n, _ = io.ReadFull(r, head)
	}
	return n >= 262 && string(head[257:262]) == "ustar"
}

// locateDump finds the export in the file given for the database: the file itself, or the one its archive holds.
func locateDump(file, stage, dbName string, rep *importReport, read func(done, total int64)) (string, error) {
	if !isArchive(file) {
		return file, nil
	}
	dir := filepath.Join(stage, "db")
	if _, _, _, err := extractWatched(file, dir, read); err != nil {
		return "", err
	}
	var sqls []string
	walkDepth(dir, 5, func(p string, d os.DirEntry, _ int) {
		if n := strings.ToLower(d.Name()); d.Type().IsRegular() && (strings.HasSuffix(n, ".sql") || strings.HasSuffix(n, ".sql.gz")) {
			sqls = append(sqls, p)
		}
	})
	if len(sqls) == 0 {
		return "", errors.New("no .sql file in the archive given for the database")
	}
	best := largest(sqls)
	for _, s := range sqls {
		if base := strings.TrimSuffix(strings.TrimSuffix(filepath.Base(s), ".gz"), ".sql"); dbName != "" && base == dbName {
			best = s
		}
	}
	if len(sqls) > 1 {
		rep.note("several-sql", filepath.Base(best))
	}
	return best, nil
}

// moveTree empties src into dst. On one file system nothing is copied: a large site takes its place at once. Two mounts
// of the same disk look alike and still refuse it: the rest is then copied.
func moveTree(src, dst string) error {
	des, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	for _, d := range des {
		err := os.Rename(filepath.Join(src, d.Name()), filepath.Join(dst, d.Name()))
		if errors.Is(err, syscall.EXDEV) {
			return copyTree(src, dst, nil)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// readyImport is an import read and checked, waiting to take the place of the site.
type readyImport struct {
	spec      importSpec
	stage     string
	site      located
	rep       importReport
	prefix    string
	wordpress bool
	load      bool // a dump goes into the database
}

func (a *Agent) importStage(slug string) string {
	return filepath.Join(a.cfg.DataDir, "agent", "staging", "import-"+slug)
}

// importForget drops what importCheck prepared.
func (a *Agent) importForget(slug string) {
	a.ready.Delete(slug)
	_ = os.RemoveAll(a.importStage(slug))
}

// importCheck extracts and checks everything aside: the site stays as it is, and a file that will not do is refused
// before the site is even saved. importSite then goes on from there.
func (a *Agent) importCheck(slug string, s importSpec) (err error) {
	if err := checkSlug(slug); err != nil {
		return err
	}
	a.importForget(slug)
	defer func() {
		if err != nil {
			a.importForget(slug)
		}
	}()
	r, err := a.prepareImport(slug, s)
	if err == nil {
		a.ready.Store(slug, r)
	}
	return err
}

func (a *Agent) prepareImport(slug string, s importSpec) (*readyImport, error) {
	ready := &readyImport{spec: s}
	rep := importReport{Warnings: []string{}, Notes: []importNote{}}
	if !strings.HasPrefix(s.URL, "https://") || strings.ContainsAny(s.URL, " \n\x00") {
		return nil, errors.New("invalid site address")
	}
	if s.DB.Name != "" && (!identRe.MatchString(s.DB.Name) || !identRe.MatchString(s.DB.User)) {
		return nil, errors.New("invalid database parameters")
	}
	if s.DBSource != "" && s.DB.Name == "" {
		return nil, errors.New("this site has no database: only its files can be imported")
	}
	vol, err := a.volumePath(slug)
	if err != nil {
		return nil, err
	}
	stage, err := a.stagingDir("import-" + slug)
	if err != nil {
		return nil, err
	}
	read := a.progress.step(slug, "extract")
	archive, err := a.importFile(slug, vol, s.Source, stage, "archive")
	if err != nil {
		return nil, err
	}
	if !isArchive(archive) {
		if s.DBSource != "" {
			return nil, errors.New("the file given for the site is not an archive: put the .zip of the files here, and the .sql in the other place")
		}
		return nil, errors.New("unknown archive format (expected .tar, .tar.gz or .zip)")
	}
	out := filepath.Join(stage, "x")
	_, _, skipped, err := extractWatched(archive, out, read)
	if err != nil {
		return nil, err
	}
	if strings.HasPrefix(archive, stage) {
		_ = os.Remove(archive)
	}
	if skipped > 0 {
		rep.note("links-skipped", fmt.Sprint(skipped))
	}
	l := locateSite(out)
	if s.DBSource != "" {
		file, err := a.importFile(slug, vol, s.DBSource, stage, "database")
		if err != nil {
			return nil, err
		}
		if l.sql, err = locateDump(file, stage, l.dbName, &rep, read); err != nil {
			return nil, err
		}
		rep.SQLFile = filepath.Base(l.sql)
		if l.sql == file {
			rep.SQLFile = "-" // the file given, whose name only the panel knows
		}
	} else if l.sql != "" {
		rel, _ := filepath.Rel(out, l.sql)
		rep.SQLFile = filepath.ToSlash(rel)
	}
	wordpress := l.kind != "files" && (l.prefix != "" || dirExists(filepath.Join(l.webroot, "wp-content")))
	load := l.sql != "" && s.DB.Name != ""
	var dump dumpInfo
	if load {
		if dump, err = checkDump(l.sql); err != nil {
			return nil, err
		}
		if err := a.roomForDatabase(dump.bytes); err != nil {
			return nil, err
		}
	} else if l.sql != "" {
		rep.note("sql-ignored", rep.SQLFile)
		rep.SQLFile = ""
	}
	if wordpress && s.DB.Name == "" {
		return nil, errors.New("this is a WordPress site and this environment has no database: create a PHP site with a database for it")
	}
	if wordpress && !load {
		// Without its content WordPress would offer its installation page to the first visitor.
		if dump.prefixes, err = a.wordpressPrefixes(s.DB); err != nil {
			return nil, err
		}
		if len(dump.prefixes) == 0 {
			return nil, errors.New("this is a WordPress site without its database: add its .sql file")
		}
		rep.note("database-kept", "")
	}
	prefix := l.prefix
	if wordpress {
		if prefix, err = choosePrefix(l.prefix, dump.prefixes); err != nil {
			return nil, err
		}
		if prefix != l.prefix && l.prefix != "" {
			rep.note("prefix-corrected", prefix)
		}
	}
	rep.Kind, rep.TablePrefix = l.kind, prefix
	if err := roomToReplace(l.webroot, vol); err != nil {
		return nil, err
	}
	ready.stage, ready.site, ready.rep, ready.prefix, ready.wordpress, ready.load = stage, l, rep, prefix, wordpress, load
	return ready, nil
}

func (a *Agent) importSite(slug string, s importSpec) (importReport, error) {
	if err := checkSlug(slug); err != nil {
		return importReport{}, err
	}
	if r, ok := a.ready.Load(slug); !ok || r.(*readyImport).spec != s { // not checked before, or the agent restarted since
		if err := a.importCheck(slug, s); err != nil {
			return importReport{Warnings: []string{}, Notes: []importNote{}}, err
		}
	}
	v, _ := a.ready.Load(slug)
	r := v.(*readyImport)
	defer a.importForget(slug)
	stage, l, rep, load := r.stage, r.site, r.rep, r.load
	vol, err := a.volumePath(slug)
	if err != nil {
		return rep, err
	}

	// The files take the place of the web root (the panel took a backup first). The dump never lands in it.
	a.progress.step(slug, "files")
	if l.sql != "" {
		if rel, err := filepath.Rel(l.webroot, l.sql); err == nil && !strings.HasPrefix(rel, "..") {
			aside := filepath.Join(stage, "dump")
			if err := os.Rename(l.sql, aside); err != nil {
				return rep, err
			}
			l.sql = aside
		}
	}
	for _, junk := range []string{"__MACOSX", ".DS_Store"} {
		_ = os.RemoveAll(filepath.Join(l.webroot, junk))
	}
	if err := adaptHostFiles(l.webroot, r.wordpress, &rep); err != nil {
		return rep, err
	}
	if err := emptyDir(vol, nil); err != nil {
		return rep, err
	}
	if err := moveTree(l.webroot, vol); err != nil {
		return rep, err
	}
	_ = filepath.Walk(vol, func(p string, fi os.FileInfo, err error) error {
		if err == nil {
			_ = os.Lchown(p, a.cfg.SiteUID, a.cfg.SiteUID)
			if fi.Mode().IsRegular() {
				rep.Files++
				rep.Bytes += fi.Size()
			}
		}
		return nil
	})

	// The database, emptied first: a dump that does not drop its tables would stop on those of the former site.
	if load {
		read := a.progress.step(slug, "database")
		if err := a.recreateDatabase(s.DB.Name); err != nil {
			return rep, err
		}
		f, err := os.Open(l.sql)
		if err != nil {
			return rep, err
		}
		fi, err := f.Stat()
		if err == nil {
			err = a.importAs(s.DB.Name, s.DB.User, s.DB.Password, &watchedReader{r: f, total: fi.Size(), read: read})
		}
		f.Close()
		if err != nil {
			return rep, fmt.Errorf("database import: %w", err)
		}
	}
	if !r.wordpress {
		if load {
			rep.note("settings-by-hand", "")
		}
		return rep, nil
	}
	pass := a.progress.step(slug, "addresses")
	err = a.settleWordPress(slug, vol, l.sql, r.prefix, load, s, &rep, func(done, total int) { pass(int64(done), int64(total)) })
	return rep, err
}
