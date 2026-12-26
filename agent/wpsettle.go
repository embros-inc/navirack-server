package main

// What a site brought from another host needs before it runs here: the leftovers of that host taken out of its files,
// WordPress complete, connected to its new database and living at its new address.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

func dirExists(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.IsDir()
}

// roomForDatabase: InnoDB takes about twice the size of a dump with its indexes.
func (a *Agent) roomForDatabase(size int64) error {
	need := size*2 + importReserve
	if free, err := freeBytes(a.cfg.DataDir); err == nil && free < need {
		return errors.New("not enough free disk to import (the site was not touched)")
	}
	return nil
}

// wordpressPrefixes lists the prefixes of the WordPress sites a database holds.
func (a *Agent) wordpressPrefixes(db siteDB) ([]string, error) {
	out, err := a.siteQuery(db, "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE();")
	if err != nil {
		return nil, err
	}
	tables := strings.Fields(out)
	var found []string
	for _, t := range tables {
		if p, ok := strings.CutSuffix(t, "options"); ok && slices.Contains(tables, p+"posts") {
			found = append(found, p)
		}
	}
	return found, nil
}

// choosePrefix settles which tables the site uses: those wp-config.php names when they are there, else the only ones.
func choosePrefix(configured string, found []string) (string, error) {
	switch {
	case configured != "" && slices.Contains(found, configured):
		return configured, nil
	case len(found) == 1:
		return found[0], nil
	case len(found) == 0:
		return "", errors.New("the database file holds no WordPress site: check that it is the export of this site")
	}
	return "", errors.New("the database file holds several WordPress sites and none has the prefix of wp-config.php")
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
		if !fileExists(p) {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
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

func (a *Agent) settleWordPress(slug, vol, dumpFile, prefix string, loaded bool, s importSpec, rep *importReport, pass func(done, total int)) error {
	own := func(p string) { _ = os.Lchown(p, a.cfg.SiteUID, a.cfg.SiteUID) }
	if !fileExists(filepath.Join(vol, "wp-includes", "version.php")) {
		if _, err := a.wp(slug, 15*time.Minute, "core", "download", "--skip-content", "--force"); err != nil {
			return err
		}
		rep.note("core-added", "")
	}
	config := filepath.Join(vol, "wp-config.php")
	b, err := readFileNoFollow(config)
	switch {
	case errors.Is(err, os.ErrNotExist):
		if err := a.wpWithSecret(slug, s.DB.Password, "config", "create", "--dbhost="+s.DB.Host, "--dbname="+s.DB.Name, "--dbuser="+s.DB.User,
			"--dbprefix="+prefix, "--prompt=dbpass", "--skip-check"); err != nil {
			return err
		}
		rep.note("config-added", "")
		if b, err = readFileNoFollow(config); err != nil {
			return err
		}
	case err != nil:
		return err
	default:
		var missing []string
		b, missing = rewriteWpConfig(b, map[string]string{"DB_NAME": s.DB.Name, "DB_USER": s.DB.User, "DB_PASSWORD": s.DB.Password, "DB_HOST": s.DB.Host})
		if len(missing) > 0 {
			rep.note("config-missing", strings.Join(missing, ", "))
		}
		b = prefixDefRe.ReplaceAllLiteral(b, []byte("$table_prefix = "+phpString(prefix)))
	}
	home, olds, err := a.readAddresses(s.DB, prefix, b)
	if err != nil {
		return err
	}
	newURL := strings.TrimRight(s.URL, "/")
	b = replaceInConfig(b, home, newURL)
	if err := writeFileNoFollow(config, b, 0o640); err != nil {
		return err
	}
	own(config)
	if regexp.MustCompile(`(?m)^\s*define\(\s*['"]MULTISITE['"]\s*,\s*true`).Match(b) {
		rep.note("multisite", "")
	}
	if home == "" {
		rep.note("address-unknown", "")
		return nil
	}
	rep.OldURL = home
	if len(olds) == 1 && olds[0] == newURL && !loaded {
		return nil
	}
	if !loaded {
		// Nothing was sent for the database: it is exported to know how the addresses are written in it.
		dumpFile = filepath.Join(a.importStage(slug), "addresses.sql")
		if err := a.dumpToFile(s.DB.Name, dumpFile); err != nil {
			return err
		}
	}
	if rep.Replacements, err = a.replaceAddresses(slug, dumpFile, olds, newURL, pass); err != nil {
		return fmt.Errorf("address replacement: %w", err)
	}
	replaceInStyles(vol, olds, newURL)

	ht := filepath.Join(vol, ".htaccess")
	if text, err := readFileNoFollow(ht); err == nil {
		for _, k := range oldAddresses(olds, addressKey(newURL)) {
			if host, _, _ := strings.Cut(k, "/"); k != addressKey(newURL) && strings.Contains(strings.ReplaceAll(string(text), `\.`, "."), host) {
				rep.note("htaccess-old-address", host)
				break
			}
		}
	} else if out, err := a.siteQuery(s.DB, fmt.Sprintf("SELECT option_value FROM `%soptions` WHERE option_name='permalink_structure';", prefix)); err == nil && strings.TrimSpace(out) != "" {
		if err := writeFileNoFollow(ht, []byte(permalinksHtaccess), 0o644); err != nil {
			return err
		}
		own(ht)
		rep.note("htaccess-added", "")
	}
	return nil
}
