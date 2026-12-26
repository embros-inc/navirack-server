package main

// What a site brought from another host needs before it runs here: the leftovers of that host taken out of its files,
// WordPress complete, connected to its new database and living at its new address.

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

func dirExists(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.IsDir()
}

var (
	// The PHP version chosen in the former host's panel. On another Apache these lines make it send the code of the pages
	// instead of running it.
	hostHandlerRe = regexp.MustCompile(`(?im)^([ \t]*)((?:AddHandler|AddType|SetHandler|ForceType|Action|suPHP_ConfigPath|FcgidWrapper)\b[^\n]*(?:php|lsapi)[^\n]*)`)
	prependHtRe   = regexp.MustCompile(`(?im)^([ \t]*)(php_value[ \t]+auto_(?:prepend|append)_file\b[^\n]*)`)
	prependIniRe  = regexp.MustCompile(`(?im)^([ \t]*)(auto_(?:prepend|append)_file[ \t]*=[^\n]*)`)
)

// adaptHostFiles turns off, in the files about to go online, what only worked on the former host. The lines are kept as
// comments.
func adaptHostFiles(webroot string, wordpress bool, rep *importReport) error {
	edit := func(name, mark string, res ...*regexp.Regexp) error {
		p := filepath.Join(webroot, name)
		b, err := readFileNoFollow(p)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("%s cannot be read: %w", name, err)
		}
		out := string(b)
		for _, re := range res {
			out = re.ReplaceAllString(out, "${1}"+mark+" ${2}")
		}
		if out == string(b) {
			return nil
		}
		rep.note("host-lines-off", name)
		return os.WriteFile(p, []byte(out), 0o644)
	}
	if err := edit(".htaccess", "#", hostHandlerRe, prependHtRe); err != nil {
		return err
	}
	if err := edit(".user.ini", ";", prependIniRe); err != nil {
		return err
	}
	if wordpress {
		// The object cache of the former host (Redis, Memcached): its server is not here, and WordPress stops without it.
		if p := filepath.Join(webroot, "wp-content", "object-cache.php"); fileExists(p) {
			if err := os.Rename(p, p+".disabled"); err != nil {
				return err
			}
			rep.note("object-cache-off", "")
		}
		_ = os.RemoveAll(filepath.Join(webroot, "wp-content", "cache"))
	}
	return nil
}

// permalinksHtaccess is what WordPress writes itself. ZIP files made from a file manager often leave hidden files out.
const permalinksHtaccess = `# BEGIN WordPress
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]
RewriteBase /
RewriteRule ^index\.php$ - [L]
RewriteCond %{REQUEST_FILENAME} !-f
RewriteCond %{REQUEST_FILENAME} !-d
RewriteRule . /index.php [L]
</IfModule>
# END WordPress
`

var (
	multisiteRe        = regexp.MustCompile(`(?m)^\s*define\(\s*['"]MULTISITE['"]\s*,\s*true`)
	wordpressHtRulesRe = regexp.MustCompile(`(?s)# BEGIN WordPress\n.*?# END WordPress\n?`)
)

// addressMove is what the site changes of address from.
type addressMove struct {
	home      string   // "" when the database does not tell it
	olds      []string // every address the site knew itself by
	newURL    string
	hasConfig bool // wp-config.php came with the site
}

// settleFiles prepares the files of a WordPress before they go online: its settings, its generated style sheets and its
// .htaccess. Nothing here is within reach of the site yet.
func (a *Agent) settleFiles(r *readyImport, rep *importReport) (addressMove, error) {
	db, webroot := r.spec.DB, r.site.webroot
	m := addressMove{newURL: strings.TrimRight(r.spec.URL, "/")}
	config := filepath.Join(webroot, "wp-config.php")
	b, err := readFileNoFollow(config)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return m, err
	}
	m.hasConfig = err == nil
	if m.home, m.olds, err = a.readAddresses(db, r.prefix, b); err != nil {
		return m, err
	}
	if m.hasConfig {
		b, missing := rewriteWpConfig(b, map[string]string{"DB_NAME": db.Name, "DB_USER": db.User, "DB_PASSWORD": db.Password, "DB_HOST": db.Host})
		if len(missing) > 0 {
			rep.note("config-missing", strings.Join(missing, ", "))
		}
		b = replaceInConfig(setTablePrefix(b, r.prefix), m.home, m.newURL)
		if err := os.WriteFile(config, b, 0o640); err != nil {
			return m, err
		}
		if err := os.Chmod(config, 0o640); err != nil {
			return m, err
		}
		if multisiteRe.Match(b) {
			rep.note("multisite", "")
		}
	}
	if m.home == "" {
		rep.note("address-unknown", "")
		return m, nil
	}
	rep.OldURL = m.home
	replaceInStyles(webroot, m.olds, m.newURL)
	return m, a.settleHtaccess(r, m, rep)
}

func (a *Agent) settleHtaccess(r *readyImport, m addressMove, rep *importReport) error {
	ht := filepath.Join(r.site.webroot, ".htaccess")
	b, err := readFileNoFollow(ht)
	if errors.Is(err, os.ErrNotExist) {
		out, err := a.siteQuery(r.spec.DB, fmt.Sprintf("SELECT option_value FROM `%soptions` WHERE option_name='permalink_structure';", r.prefix))
		if err != nil || strings.TrimSpace(out) == "" {
			return nil
		}
		rep.note("htaccess-added", "")
		return os.WriteFile(ht, []byte(permalinksHtaccess), 0o644)
	}
	if err != nil {
		return err
	}
	newKey := addressKey(m.newURL)
	// The site leaves a folder of its former address: the rules WordPress wrote itself name that folder.
	if _, folder, ok := strings.Cut(addressKey(m.home), "/"); ok && bytes.Contains(b, []byte("/"+folder)) {
		b = wordpressHtRulesRe.ReplaceAllLiteral(b, []byte(permalinksHtaccess))
		if err := os.WriteFile(ht, b, 0o644); err != nil {
			return err
		}
	}
	for _, k := range oldAddresses(m.olds, newKey) {
		if host, _, _ := strings.Cut(k, "/"); k != newKey && strings.Contains(strings.ReplaceAll(string(b), `\.`, "."), host) {
			rep.note("htaccess-old-address", host)
			break
		}
	}
	return nil
}

// settleSite ends the move once the files are online. What still has to be written goes through WP-CLI, which runs as
// the site, in its own container.
func (a *Agent) settleSite(slug string, r *readyImport, m addressMove, rep *importReport, pass func(done, total int)) error {
	db := r.spec.DB
	if !r.core {
		if _, err := a.wp(slug, 15*time.Minute, "core", "download", "--skip-content", "--force"); err != nil {
			return err
		}
		rep.note("core-added", "")
	}
	if !m.hasConfig {
		if err := a.wpWithSecret(slug, db.Password, "config", "create", "--dbhost="+db.Host, "--dbname="+db.Name, "--dbuser="+db.User,
			"--dbprefix="+r.prefix, "--prompt=dbpass", "--skip-check"); err != nil {
			return err
		}
		rep.note("config-added", "")
	}
	if m.home == "" || (len(m.olds) == 1 && m.olds[0] == m.newURL && !r.load) {
		return nil
	}
	dump, size := r.site.sql, r.dumpBytes
	if !r.load {
		// Nothing was sent for the database: it is exported to know how the addresses are written in it.
		dump = filepath.Join(r.stage, "addresses.sql")
		if err := a.dumpToFile(db.Name, dump); err != nil {
			return err
		}
		if fi, err := os.Stat(dump); err == nil {
			size = fi.Size()
		}
	}
	var err error
	if rep.Replacements, err = a.replaceAddresses(slug, dump, size, m.olds, m.newURL, pass); err != nil {
		return fmt.Errorf("address replacement: %w", err)
	}
	return nil
}
