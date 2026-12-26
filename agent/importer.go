package main

// Site import: a cPanel full backup (cpmove / backup-*.tar.gz), or any archive of a WordPress or
// static/PHP site (tar, tar.gz, zip) with its SQL dump, in the same archive or in a file of its own.
// They come from the site's own volume (uploaded by SFTP), from the panel (sent from a browser) or over
// HTTPS. Everything is extracted and checked in the agent's staging area before the site is touched; then
// the files take the place of the web root, the dump goes into the environment's database and WordPress is
// pointed at its new database and address.

import (
	"archive/tar"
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
	"time"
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

var errOverPlan = errors.New("this site is larger than the disk space of its plan: choose a larger plan, then import it again")

// dumpRoom is the largest export the disk can take: InnoDB needs about twice its size with its indexes.
func (a *Agent) dumpRoom() int64 {
	free, err := freeBytes(a.cfg.DataDir)
	if err != nil {
		return math.MaxInt64
	}
	return max(free-importReserve, 0) / 2
}

// diskWatch checks the disk while an import writes: other sites, databases and imports fill it at the same time.
type diskWatch struct {
	dir     string
	written int64
	files   int
}

func (w *diskWatch) add(bytes int64, files int) error {
	w.written += bytes
	w.files += files
	if w.written < 64<<20 && w.files < 2000 {
		return nil
	}
	w.written, w.files = 0, 0
	_, entries, err := importRoom(w.dir)
	if err == nil && entries <= 0 {
		err = errors.New("too many files in the archive for this server's disk")
	}
	return err
}

type importSpec struct {
	// Path inside the site ("/import/site.tar.gz"), https:// URL, or "upload:<id>" for a file sent through the panel.
	Source   string `json:"source"`
	DBSource string `json:"dbSource"` // the database, when it is not in the archive: .sql, .sql.gz, or an archive that holds it
	URL      string `json:"url"`      // the site's new address (https://…)
	DB       siteDB `json:"db"`
	MaxBytes int64  `json:"maxBytes"` // what the site may take on the disk (its plan), 0: no other limit than the disk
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
	return extractWatched(file, dst, 0, func(int64, int64) {})
}

// mailboxRe: the mailboxes of a full cPanel backup, often far larger than the site, are not part of it.
var mailboxRe = regexp.MustCompile(`^(?:\./)?(?:[^/]+/)?homedir/mail/`)

// maxDepth is deeper than any site: below, each file would cost hundreds of folders.
const maxDepth = 64

// extractWatched stops at max bytes (0: what the disk can take).
func extractWatched(file, dst string, max int64, read func(done, total int64)) (files int, bytes int64, skipped int, err error) {
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return 0, 0, 0, err
	}
	maxBytes, maxEntries, err := importRoom(dst)
	if err != nil {
		return 0, 0, 0, err
	}
	tooBig := errors.New("not enough free disk for this archive once extracted (the site was not touched)")
	if max > 0 && max < maxBytes {
		maxBytes, tooBig = max, errOverPlan
	}
	defer func() {
		if err == nil {
			err = notCrowded(dst)
		}
	}()
	entries, watch := 0, diskWatch{dir: dst}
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
		if len(clean) > 1024 || strings.Count(clean, "/") > maxDepth {
			return "", errors.New("the archive holds folders nested too deep")
		}
		if clean == ".." || strings.HasPrefix(clean, "../") {
			return "", fmt.Errorf("unsafe path in archive: %q", name)
		}
		return filepath.Join(dst, filepath.FromSlash(clean)), watch.add(0, 1)
	}
	write := func(p string, r io.Reader, mode os.FileMode) error {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			return err
		}
		out, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			return err
		}
		for err == nil && bytes <= maxBytes {
			var w int64
			w, err = io.CopyN(out, r, min(16<<20, maxBytes-bytes+1))
			bytes += w
			if err == nil {
				err = watch.add(w, 0)
			}
		}
		if err == io.EOF {
			err = nil
		}
		if cerr := out.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			return err
		}
		if bytes > maxBytes {
			return tooBig
		}
		files++
		return nil
	}
	perm := func(m os.FileMode) os.FileMode {
		if m&0o111 != 0 {
			return 0o755
		}
		return 0o644
	}

	switch {
	case len(head) >= 4 && string(head[:4]) == "PK\x03\x04":
		var done int64
		err := eachZipEntry(f, fi.Size(), func(e zipEntry) error {
			read(done, fi.Size())
			done += int64(e.packed)
			p, err := target(e.name)
			if err != nil {
				return err
			}
			if mailboxRe.MatchString(e.name) {
				return nil
			}
			switch {
			case e.mode.IsDir():
				return os.MkdirAll(p, 0o755)
			case e.mode.IsRegular():
				r, err := e.open(f)
				if err != nil {
					return err
				}
				return write(p, r, perm(e.mode))
			}
			skipped++
			return nil
		})
		return files, bytes, skipped, err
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
			if mailboxRe.MatchString(h.Name) {
				continue
			}
			switch h.Typeflag {
			case tar.TypeDir:
				if err := os.MkdirAll(p, 0o755); err != nil {
					return files, bytes, skipped, err
				}
			case tar.TypeReg:
				if err := write(p, tr, perm(os.FileMode(h.Mode))); err != nil {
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
	dumps   int    // how many exports there were to choose from
	only    string // the folder kept, when the archive holds others beside it
	config  string // wp-config.php when it is above the web root
}

var (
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

// maxInFolder: reading a folder takes the memory of all its names at once, and an archive of a few megabytes can hold
// millions of empty files. No site comes near it in a single folder.
const maxInFolder = 500_000

func notCrowded(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	var folders []string
	for n := 0; ; {
		des, err := f.ReadDir(1024)
		if n += len(des); n > maxInFolder {
			return errors.New("a folder of the archive holds far too many files")
		}
		for _, d := range des {
			if d.IsDir() {
				folders = append(folders, filepath.Join(dir, d.Name()))
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	f.Close()
	for _, d := range folders {
		if err := notCrowded(d); err != nil {
			return err
		}
	}
	return nil
}

// isWordPress: a static copy of a WordPress keeps its wp-content and wp-includes folders, with pages in HTML.
func isWordPress(dir string) bool {
	return fileExists(filepath.Join(dir, "wp-config.php")) || fileExists(filepath.Join(dir, "wp-includes", "version.php")) ||
		dirExists(filepath.Join(dir, "wp-content")) && !fileExists(filepath.Join(dir, "index.html"))
}

// siteFolder goes down the folders that hold nothing but another one: an archive often has one around the site.
func siteFolder(dir string) string {
	for depth := 0; depth < 5; depth++ {
		des, _ := os.ReadDir(dir)
		des = slices.DeleteFunc(des, func(d os.DirEntry) bool { return d.Name() == "__MACOSX" || d.Name() == ".DS_Store" })
		if len(des) != 1 || !des[0].IsDir() || strings.HasPrefix(des[0].Name(), "wp-") {
			break
		}
		dir = filepath.Join(dir, des[0].Name())
	}
	return dir
}

func hasPages(dir string) bool {
	return fileExists(filepath.Join(dir, "index.php")) || fileExists(filepath.Join(dir, "index.html")) || fileExists(filepath.Join(dir, "index.htm"))
}

// locateSite finds, in an extracted archive, the web root, the SQL dump and the WordPress settings.
func locateSite(dir string) (located, error) {
	var l located
	var wpDirs, sqls []string
	var cpanelHome string
	walkDepth(dir, 5, func(p string, d os.DirEntry, depth int) {
		switch {
		case d.IsDir() && d.Name() == "homedir" && cpanelHome == "":
			if fi, err := os.Stat(filepath.Join(p, "public_html")); err == nil && fi.IsDir() {
				cpanelHome = p
			}
		case !d.IsDir() && d.Name() == "wp-config.php", d.IsDir() && (d.Name() == "wp-content" || d.Name() == "wp-includes"):
			if dir := filepath.Dir(p); isWordPress(dir) && !slices.Contains(wpDirs, dir) {
				wpDirs = append(wpDirs, dir)
			}
		case !d.IsDir() && isDumpName(d.Name()) && !partOfWordPress(p):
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
	} else if top := siteFolder(dir); len(wpDirs) > 0 {
		sort.SliceStable(wpDirs, func(i, j int) bool { return strings.Count(wpDirs[i], "/") < strings.Count(wpDirs[j], "/") })
		l.kind, l.webroot = "wordpress", wpDirs[0]
		// wp-config.php can be kept one level above the site, out of reach of the web: what is around it stays there.
		if config := filepath.Join(l.webroot, "wp-config.php"); fileExists(config) && !hasPages(l.webroot) && !dirExists(filepath.Join(l.webroot, "wp-content")) {
			for _, d := range wpDirs[1:] {
				if filepath.Dir(d) == l.webroot && hasPages(d) {
					l.webroot = d
					if !fileExists(filepath.Join(d, "wp-config.php")) {
						l.config = config
					}
					break
				}
			}
		}
		// A WordPress in a folder of another site: putting it alone online would lose the rest without a word.
		for _, d := range wpDirs {
			if d != l.webroot && filepath.Dir(l.webroot) != d && !strings.HasPrefix(d, l.webroot+"/") {
				return l, fmt.Errorf("this archive holds several WordPress sites (%q, %q): make an archive of one site at a time", filepath.Base(l.webroot), filepath.Base(d))
			}
		}
		for kept, d := l.webroot, filepath.Dir(l.webroot); len(d) >= len(top) && strings.HasPrefix(l.webroot, top+"/"); kept, d = d, filepath.Dir(d) {
			des, _ := os.ReadDir(d)
			for _, e := range des {
				if e.IsDir() && e.Name() != "__MACOSX" && e.Name() != filepath.Base(kept) {
					l.only = filepath.Base(l.webroot)
				}
			}
			if hasPages(d) {
				return l, fmt.Errorf("the WordPress of this archive is in the folder %q, with the pages of another site around it: make an archive of one site at a time", filepath.Base(l.webroot))
			}
		}
	} else {
		l.kind, l.webroot = "files", top
	}
	config := l.config
	if config == "" {
		config = filepath.Join(l.webroot, "wp-config.php")
	}
	if b, err := readFileNoFollow(config); err == nil {
		if p := tablePrefix(b); p != "" {
			l.prefix = p
		}
		if m := dbNameDefRe.FindSubmatch(b); m != nil {
			l.dbName = string(m[1])
		}
		if l.kind == "files" {
			l.kind = "wordpress"
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return l, fmt.Errorf("wp-config.php cannot be read: %w", err)
	}
	l.dumps = len(sqls)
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
	return l, nil
}

// partOfWordPress: plugins bring .sql files of their own, which are not the database of the site.
func partOfWordPress(p string) bool {
	for _, d := range []string{"/wp-content/plugins/", "/wp-content/themes/", "/wp-includes/", "/wp-admin/"} {
		if strings.Contains(filepath.ToSlash(p), d) {
			return true
		}
	}
	return false
}

func isDumpName(name string) bool {
	name = strings.ToLower(name)
	return strings.HasSuffix(name, ".sql") || strings.HasSuffix(name, ".sql.gz")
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
	rel, err := cleanRel(source)
	if err != nil {
		return "", err
	}
	// The site's own code may change the folders on the way into links meanwhile: nothing outside the volume is read.
	from, err := os.OpenRoot(vol)
	if err != nil {
		return "", err
	}
	defer from.Close()
	in, err := from.OpenFile(strings.TrimPrefix(rel, "/"), os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", errors.New("archive not found in the site")
	}
	defer in.Close()
	fi, err := in.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		return "", errors.New("archive not found in the site")
	}
	room, _, err := importRoom(stage)
	if err != nil {
		return "", err
	}
	if fi.Size() > room {
		return "", errors.New("not enough free disk to import (the site was not touched)")
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	_, err = io.Copy(out, io.LimitReader(in, room))
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	return dst, err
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
	if _, _, _, err := extractWatched(file, dir, 0, read); err != nil {
		return "", err
	}
	var sqls []string
	walkDepth(dir, 5, func(p string, d os.DirEntry, _ int) {
		if d.Type().IsRegular() && isDumpName(d.Name()) {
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

// asideDumps takes the exports of the database out of the files about to go online: anybody could download them there.
func (a *Agent) asideDumps(stage string, l *located) error {
	aside := filepath.Join(stage, "dumps")
	if err := os.MkdirAll(aside, 0o700); err != nil {
		return err
	}
	move := func(p string) (string, error) {
		f, err := os.CreateTemp(aside, "*.sql")
		if err != nil {
			return "", err
		}
		f.Close()
		return f.Name(), os.Rename(p, f.Name())
	}
	if l.sql != "" && strings.HasPrefix(l.sql, l.webroot+"/") {
		p, err := move(l.sql)
		if err != nil {
			return err
		}
		l.sql = p
	}
	des, err := os.ReadDir(l.webroot)
	if err != nil {
		return err
	}
	for _, d := range des {
		if d.Type().IsRegular() && isDumpName(d.Name()) {
			if _, err := move(filepath.Join(l.webroot, d.Name())); err != nil {
				return err
			}
		}
	}
	return nil
}

// moveTree empties src into dst, the volume of a site. On one file system nothing is copied: a large site takes its
// place at once. Two mounts of the same disk look alike and still refuse it: the rest is then copied.
func moveTree(src, dst string) error {
	des, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	for _, d := range des {
		from, to := filepath.Join(src, d.Name()), filepath.Join(dst, d.Name())
		err := os.Rename(from, to)
		if errors.Is(err, syscall.EXDEV) {
			return copyTree(src, dst, nil)
		}
		if err != nil { // a page still running for a visitor wrote there since the volume was emptied
			if err := os.RemoveAll(to); err != nil {
				return err
			}
			if err := os.Rename(from, to); err != nil {
				return err
			}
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
	load      bool  // a dump goes into the database
	core      bool  // the files of WordPress itself are there
	dumpBytes int64 // its size, once decompressed
}

// importStage is what the names of the working folders of a site's imports start with (a site's own name has no dot).
func (a *Agent) importStage(slug string) string {
	return filepath.Join(a.cfg.DataDir, "agent", "staging", "import-"+slug+".")
}

// importForget drops what importCheck prepared.
func (a *Agent) importForget(slug string) {
	a.ready.Delete(slug)
	found, _ := filepath.Glob(a.importStage(slug) + "*")
	for _, p := range found {
		_ = os.RemoveAll(p)
	}
}

// importCheck extracts and checks everything aside: the site stays as it is, and a file that will not do is refused
// before the site is even saved. importSite then goes on from there. One at a time per site (siteWrites).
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
	if err := os.MkdirAll(filepath.Dir(a.importStage(slug)), 0o700); err != nil {
		return nil, err
	}
	stage, err := os.MkdirTemp(filepath.Dir(a.importStage(slug)), filepath.Base(a.importStage(slug)))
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
	_, _, skipped, err := extractWatched(archive, out, s.MaxBytes, read)
	if err != nil {
		return nil, err
	}
	if strings.HasPrefix(archive, stage) {
		_ = os.Remove(archive)
	}
	if skipped > 0 {
		rep.note("links-skipped", fmt.Sprint(skipped))
	}
	l, err := locateSite(out)
	if err != nil {
		return nil, err
	}
	if l.config != "" { // kept above the site by its former host: here, it goes with the site
		if err := os.Rename(l.config, filepath.Join(l.webroot, "wp-config.php")); err != nil {
			return nil, err
		}
	}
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
	if l.only != "" {
		rep.note("only-folder", l.only)
	}
	if s.DBSource == "" && l.dumps > 1 && s.DB.Name != "" {
		rep.note("several-sql", filepath.Base(l.sql))
	}
	wordpress := l.kind != "files" && (l.prefix != "" || isWordPress(l.webroot))
	load := l.sql != "" && s.DB.Name != ""
	var dump dumpInfo
	if load {
		if dump, err = checkDump(l.sql, a.dumpRoom()); err != nil {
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
	if err := a.asideDumps(stage, &l); err != nil {
		return nil, err
	}
	if s.MaxBytes > 0 {
		if _, size, err := treeStats(l.webroot); err == nil && size+dump.bytes > s.MaxBytes {
			return nil, errOverPlan
		}
	}
	if err := roomToReplace(l.webroot, vol); err != nil {
		return nil, err
	}
	ready.stage, ready.site, ready.rep, ready.prefix, ready.wordpress, ready.load, ready.dumpBytes = stage, l, rep, prefix, wordpress, load, dump.bytes
	ready.core = fileExists(filepath.Join(l.webroot, "wp-includes", "version.php"))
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
	rep := r.rep
	vol, err := a.volumePath(slug)
	if err != nil {
		return rep, err
	}

	// From here the former site is gone (the panel took a backup first): its code must not run on the new database.
	a.progress.step(slug, "files")
	if err := emptyDir(vol, nil); err != nil {
		return rep, err
	}
	// The database, emptied first: a dump that does not drop its tables would stop on those of the former site.
	if r.load {
		if err := a.loadDump(slug, r); err != nil {
			return rep, fmt.Errorf("database import: %w", err)
		}
	}
	// Everything the agent writes itself is written aside, before the files go online: from then on they belong to the
	// site, whose code may put a link in the place of any of them.
	if err := adaptHostFiles(r.site.webroot, r.wordpress, &rep); err != nil {
		return rep, err
	}
	var move addressMove
	if r.wordpress {
		if move, err = a.settleFiles(r, &rep); err != nil {
			return rep, err
		}
	}
	_ = filepath.WalkDir(r.site.webroot, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if p != r.site.webroot {
			_ = os.Lchown(p, a.cfg.SiteUID, a.cfg.SiteUID)
		}
		if fi, err := d.Info(); err == nil && fi.Mode().IsRegular() {
			rep.Files++
			rep.Bytes += fi.Size()
		}
		return nil
	})
	if err := moveTree(r.site.webroot, vol); err != nil {
		return rep, err
	}
	if !r.wordpress {
		if r.load {
			rep.note("settings-by-hand", "")
		}
		return rep, nil
	}
	pass := a.progress.step(slug, "addresses")
	err = a.settleSite(slug, r, move, &rep, func(done, total int) { pass(int64(done), int64(total)) })
	return rep, err
}

// loadDump puts the export in the emptied database, with the site's own account.
func (a *Agent) loadDump(slug string, r *readyImport) error {
	read := a.progress.step(slug, "database")
	db := r.spec.DB
	if err := a.recreateDatabase(db.Name); err != nil {
		return err
	}
	f, err := os.Open(r.site.sql)
	if err != nil {
		return err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return err
	}
	// Long enough for a slow disk, but a file made to last cannot hold the server's queue of heavy work.
	return a.importWithin(loadLimit(r.dumpBytes), db.Name, db.User, db.Password, &watchedReader{r: f, total: fi.Size(), read: read})
}

// loadLimit is how long an export of this size may run. The one of a large database may need hours, never a small one.
func loadLimit(size int64) time.Duration {
	return 30*time.Minute + min(atLeast(size, 1<<20), 12*time.Hour)
}

// atLeast is the time that so many bytes take at this speed.
func atLeast(size, perSecond int64) time.Duration { return time.Duration(size/perSecond) * time.Second }
