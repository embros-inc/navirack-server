package main

// Site import: a cPanel full backup (cpmove / backup-*.tar.gz), or any archive of a WordPress or
// static/PHP site (tar, tar.gz, zip) with its SQL dump. The archive is read from the site's own
// volume (uploaded by SFTP) or downloaded over HTTPS, extracted safely in the agent's staging area,
// then copied over the web root; the database dump goes into the environment's database and
// WordPress is pointed at its new database and address.

import (
	"archive/tar"
	"archive/zip"
	"bufio"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	importMaxBytes   = 20 << 30 // extracted size
	importMaxEntries = 500_000
)

type importSpec struct {
	Source string `json:"source"` // path inside the site ("/import/site.tar.gz") or https:// URL
	URL    string `json:"url"`    // the site's new address (https://…)
	DB     struct {
		Host     string `json:"host"`
		Name     string `json:"name"`
		User     string `json:"user"`
		Password string `json:"password"`
	} `json:"db"`
}

type importReport struct {
	Kind         string   `json:"kind"` // cpanel | wordpress | files
	Files        int      `json:"files"`
	Bytes        int64    `json:"bytes"`
	SQLFile      string   `json:"sqlFile,omitempty"`
	TablePrefix  string   `json:"tablePrefix,omitempty"`
	OldURL       string   `json:"oldUrl,omitempty"`
	Replacements int      `json:"replacements"`
	Warnings     []string `json:"warnings"`
}

// extractArchive unpacks tar, tar.gz or zip into dst. Absolute paths and ".." are refused,
// links and special files are skipped (counted in skipped): nothing can land outside dst.
func extractArchive(file, dst string, read func(*os.File) io.Reader) (files int, bytes int64, skipped int, err error) {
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
	target := func(name string) (string, error) {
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
		w, err := io.Copy(out, io.LimitReader(r, importMaxBytes-bytes+1))
		bytes += w
		if cerr := out.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			return err
		}
		if bytes > importMaxBytes {
			return errors.New("archive too large once extracted (20 GB maximum)")
		}
		files++
		if files > importMaxEntries {
			return errors.New("too many files in the archive")
		}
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
		fi, _ := f.Stat()
		zr, err := zip.NewReader(f, fi.Size())
		if err != nil {
			return 0, 0, 0, err
		}
		for _, e := range zr.File {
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
		var r io.Reader = f
		if read != nil {
			r = read(f)
		}
		r = bufio.NewReader(r)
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
	var wpConfigs, sqls []string
	var cpanelHome string
	walkDepth(dir, 5, func(p string, d os.DirEntry, depth int) {
		switch {
		case d.IsDir() && d.Name() == "homedir" && cpanelHome == "":
			if fi, err := os.Stat(filepath.Join(p, "public_html")); err == nil && fi.IsDir() {
				cpanelHome = p
			}
		case !d.IsDir() && d.Name() == "wp-config.php":
			wpConfigs = append(wpConfigs, p)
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
	} else {
		l.kind, l.webroot = "files", dir
		if des, _ := os.ReadDir(dir); len(des) == 1 && des[0].IsDir() {
			l.webroot = filepath.Join(dir, des[0].Name())
		}
	}
	if b, err := readFileNoFollow(filepath.Join(l.webroot, "wp-config.php")); err == nil {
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

func (a *Agent) importSite(slug string, s importSpec) (importReport, error) {
	rep := importReport{Warnings: []string{}}
	if !strings.HasPrefix(s.URL, "https://") || strings.ContainsAny(s.URL, " \n\x00") {
		return rep, errors.New("invalid site address")
	}
	if s.DB.Name != "" && (!identRe.MatchString(s.DB.Name) || !identRe.MatchString(s.DB.User)) {
		return rep, errors.New("invalid database parameters")
	}
	vol, err := a.volumePath(slug)
	if err != nil {
		return rep, err
	}
	stage, err := a.stagingDir("import-" + slug)
	if err != nil {
		return rep, err
	}
	defer os.RemoveAll(stage)
	archive := filepath.Join(stage, "archive")
	a.progress.at(slug, "fetch", -1)
	if strings.HasPrefix(s.Source, "https://") {
		// A client picks this URL, so guard it against SSRF: https only, private/local addresses
		// refused (re-checked on the connected IP, so redirects and DNS rebinding are covered too),
		// size-capped. Replaces curl -fsSL, which followed redirects to any address unguarded.
		if err := a.downloadHTTPS(s.Source, archive, int64(importMaxBytes), func(r io.Reader, size int64) io.Reader { return a.progress.reader(slug, "fetch", r, size) }); err != nil {
			return rep, err
		}
	} else {
		p, err := resolve(vol, s.Source)
		if err != nil {
			return rep, err
		}
		fi, err := os.Stat(p)
		if err != nil || !fi.Mode().IsRegular() {
			return rep, errors.New("archive not found in the site")
		}
		if err := copyFile(p, archive, 0o600); err != nil {
			return rep, err
		}
	}
	out := filepath.Join(stage, "x")
	a.progress.at(slug, "extract", -1)
	_, _, skipped, err := extractArchive(archive, out, func(f *os.File) io.Reader { return a.progress.file(slug, "extract", f) })
	if err != nil {
		return rep, err
	}
	_ = os.Remove(archive)
	if skipped > 0 {
		rep.Warnings = append(rep.Warnings, fmt.Sprintf("%d lien(s) ou fichier(s) spéciaux ignorés", skipped))
	}
	l := locateSite(out)
	rep.Kind, rep.TablePrefix = l.kind, l.prefix
	if l.sql != "" {
		rel, _ := filepath.Rel(out, l.sql)
		rep.SQLFile = filepath.ToSlash(rel)
	} else if l.kind != "files" {
		rep.Warnings = append(rep.Warnings, "aucun fichier .sql trouvé : base de données non importée")
	}

	a.progress.at(slug, "files", -1)
	if err := roomToReplace(l.webroot, vol); err != nil {
		return rep, err
	}
	// Replace the web root (the panel took a backup first). The dump never lands in the web root.
	if err := emptyDir(vol, nil); err != nil {
		return rep, err
	}
	exclude := map[string]bool{}
	if l.sql != "" {
		if rel, err := filepath.Rel(l.webroot, l.sql); err == nil && !strings.HasPrefix(rel, "..") {
			exclude[filepath.ToSlash(rel)] = true
		}
	}
	if err := copyTree(l.webroot, vol, exclude); err != nil {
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

	if wpc := filepath.Join(vol, "wp-config.php"); s.DB.Name != "" {
		if b, err := readFileNoFollow(wpc); err == nil {
			nb, missing := rewriteWpConfig(b, map[string]string{"DB_NAME": s.DB.Name, "DB_USER": s.DB.User, "DB_PASSWORD": s.DB.Password, "DB_HOST": s.DB.Host})
			if len(missing) > 0 {
				rep.Warnings = append(rep.Warnings, "wp-config.php : réglages absents "+strings.Join(missing, ", "))
			}
			if err := writeFileNoFollow(wpc, nb, 0o640); err != nil {
				return rep, err
			}
			_ = os.Lchown(wpc, a.cfg.SiteUID, a.cfg.SiteUID)
		}
	}
	if l.sql != "" && s.DB.Name != "" {
		f, err := os.Open(l.sql)
		if err != nil {
			return rep, err
		}
		err = a.importAs(s.DB.Name, s.DB.User, s.DB.Password, a.progress.file(slug, "database", f))
		f.Close()
		if err != nil {
			return rep, fmt.Errorf("database import: %w", err)
		}
	}
	if l.kind != "files" && l.sql != "" && s.DB.Name != "" {
		a.progress.at(slug, "addresses", -1)
		old, err := a.wp(slug, 2*time.Minute, "option", "get", "siteurl")
		if err != nil {
			rep.Warnings = append(rep.Warnings, "adresse d'origine illisible : remplacement des URL non fait")
			return rep, nil
		}
		rep.OldURL = strings.TrimRight(strings.TrimSpace(string(old)), "/")
		newURL := strings.TrimRight(s.URL, "/")
		if rep.OldURL != "" && rep.OldURL != newURL {
			n, err := a.wpSearchReplace(slug, rep.OldURL, newURL)
			if err != nil {
				return rep, err
			}
			rep.Replacements += n
			// Links written with the other scheme (http/https) or protocol-relative.
			oh, nh := strings.SplitN(rep.OldURL, "://", 2), strings.SplitN(newURL, "://", 2)
			if len(oh) == 2 && len(nh) == 2 && oh[1] != nh[1] {
				if n, err := a.wpSearchReplace(slug, "//"+oh[1], "//"+nh[1]); err == nil {
					rep.Replacements += n
				}
			}
		}
	}
	return rep, nil
}
