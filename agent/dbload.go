package main

// The database of a site already here, replaced by an export sent from a browser (uploads.go). The site itself stays: only
// its wp-config.php follows when the export comes from another address or holds its tables under another prefix.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// dbLoad says what to load, and how.
type dbLoad struct {
	UploadID  string `json:"uploadId"`
	Replace   bool   `json:"replace"`   // the database is emptied first: nothing of the former content stays
	Addresses bool   `json:"addresses"` // WordPress: the address of the export becomes the one of this site
	Prefix    string `json:"prefix"`    // WordPress: which one, when the export holds several
	URL       string `json:"url"`
	DB        siteDB `json:"db"`
}

// dbCheck is what an export was found to hold.
type dbCheck struct {
	Bytes     int64    `json:"bytes"` // once decompressed
	WordPress bool     `json:"wordpress"`
	Prefixes  []string `json:"prefixes"`
	Prefix    string   `json:"prefix"` // the one the site will use, "" when a person has to say
}

type dbLoadReport struct {
	dbCheck
	Tables       int    `json:"tables"`
	FormerPrefix string `json:"formerPrefix,omitempty"` // of wp-config.php, when it had to change
	OldURL       string `json:"oldUrl,omitempty"`
	Replacements int    `json:"replacements"`
	SQLFile      string `json:"sqlFile,omitempty"` // the one taken, when an archive held several
}

func (a *Agent) dbStage(slug string) string {
	return filepath.Join(a.cfg.DataDir, "agent", "staging", "database-"+slug)
}

// databaseFile is the export of an upload, taken out of its archive when it was sent in one.
func (a *Agent) databaseFile(slug string, l dbLoad) (string, dbLoadReport, error) {
	var rep dbLoadReport
	sent, err := a.uploadPath(slug, l.UploadID)
	if err != nil {
		return "", rep, err
	}
	if !isArchive(sent) {
		return sent, rep, nil
	}
	if fi, err := os.Stat(sent); err != nil {
		return "", rep, err
	} else if free, err := freeBytes(a.cfg.DataDir); err == nil && free < fi.Size()*2+importReserve {
		return "", rep, errors.New("not enough free disk to import (the site was not touched)")
	}
	stage, err := a.stagingDir("database-" + slug)
	if err != nil {
		return "", rep, err
	}
	var notes importReport
	file, err := locateDump(sent, stage, l.DB.Name, &notes, a.progress.step(slug, "check"))
	if err != nil {
		return "", rep, err
	}
	for _, n := range notes.Notes {
		if n.Code == "several-sql" {
			rep.SQLFile = n.Value
		}
	}
	return file, rep, nil
}

// tablePrefix is the prefix written in a wp-config.php; "" when it is not written plainly.
func tablePrefix(config []byte) string {
	if m := prefixDefRe.FindSubmatch(config); m != nil {
		return string(m[1])
	}
	return ""
}

// checkDatabase reads the export to its end: a file that will not do is refused before the site is even saved.
func (a *Agent) checkDatabase(slug string, l dbLoad) (dbCheck, error) {
	var c dbCheck
	vol, err := a.volumePath(slug)
	if err != nil {
		return c, err
	}
	a.progress.at(slug, "check", -1)
	defer os.RemoveAll(a.dbStage(slug))
	file, _, err := a.databaseFile(slug, l)
	if err != nil {
		return c, err
	}
	return a.inspectDatabase(slug, vol, file, l)
}

func (a *Agent) inspectDatabase(slug, vol, file string, l dbLoad) (dbCheck, error) {
	var c dbCheck
	d, err := checkDump(file, a.dumpRoom())
	if err != nil {
		return c, err
	}
	slices.Sort(d.prefixes)
	c = dbCheck{Bytes: d.bytes, Prefixes: d.prefixes}
	config, err := readFileNoFollow(filepath.Join(vol, "wp-config.php"))
	if err != nil {
		return c, nil // another PHP site: its settings are its own business
	}
	c.WordPress = true
	switch configured := tablePrefix(config); {
	case l.Prefix != "":
		if !slices.Contains(d.prefixes, l.Prefix) {
			return c, errors.New("the database file holds no WordPress with this prefix")
		}
		c.Prefix = l.Prefix
	case slices.Contains(d.prefixes, configured):
		c.Prefix = configured
	case !l.Replace: // added to what is there: the site goes on with its own tables
	case len(d.prefixes) == 1:
		c.Prefix = d.prefixes[0]
	case len(d.prefixes) == 0:
		return c, errors.New("the database file holds no WordPress site: check that it is the export of this site")
	}
	return c, nil
}

// loadDatabase puts the export in place. The caller has saved the site before, and puts it back if this fails.
func (a *Agent) loadDatabase(slug string, l dbLoad) (dbLoadReport, error) {
	var rep dbLoadReport
	if l.DB.Password == "" {
		return rep, errNoAccount
	}
	vol, err := a.volumePath(slug)
	if err != nil {
		return rep, err
	}
	a.progress.at(slug, "load", -1)
	defer os.RemoveAll(a.dbStage(slug))
	file, rep, err := a.databaseFile(slug, l)
	if err != nil {
		return rep, err
	}
	// Checked again: the file is the same, but a panel cut short in between may have asked for another prefix.
	if rep.dbCheck, err = a.inspectDatabase(slug, vol, file, l); err != nil {
		return rep, err
	}
	if rep.WordPress && l.Replace && rep.Prefix == "" {
		return rep, errors.New("the database file holds several WordPress sites: choose one")
	}
	f, err := os.Open(file)
	if err != nil {
		return rep, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return rep, err
	}
	var closed *closedSite
	if rep.WordPress {
		if closed, err = a.closeSite(vol); err != nil {
			return rep, err
		}
		defer closed.open()
	}
	told := a.progress.step(slug, "load")
	r := &watchedReader{r: f, total: fi.Size(), read: func(done, total int64) { told(done, total); closed.stay() }}
	// Long enough for a slow disk, but a file made to last cannot hold the server's queue of heavy work.
	limit := 30*time.Minute + atLeast(rep.Bytes, 256<<10)
	if l.Replace {
		err = a.loadAlone(limit, l.DB.Name, l.DB.User, l.DB.Password, r)
	} else {
		err = a.importWithin(limit, l.DB.Name, l.DB.User, l.DB.Password, r)
	}
	if err != nil {
		return rep, fmt.Errorf("database import: %w", err)
	}
	out, err := a.siteQuery(l.DB, "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE();")
	if err != nil {
		return rep, err
	}
	if _, err := fmt.Sscan(out, &rep.Tables); err != nil {
		return rep, err
	}
	if !rep.WordPress || rep.Prefix == "" {
		return rep, nil
	}
	return rep, a.settleDatabase(slug, vol, file, l, &rep, closed)
}

// settleDatabase makes the WordPress of the site read the tables just loaded, at its own address.
func (a *Agent) settleDatabase(slug, vol, file string, l dbLoad, rep *dbLoadReport, closed *closedSite) error {
	a.progress.at(slug, "addresses", -1)
	config := filepath.Join(vol, "wp-config.php")
	b, err := readFileNoFollow(config)
	if err != nil {
		return err
	}
	if had := tablePrefix(b); had != rep.Prefix {
		if err := writeFileNoFollow(config, setTablePrefix(b, rep.Prefix), 0o640); err != nil {
			return err
		}
		rep.FormerPrefix = had
	}
	if l.Addresses {
		// The addresses of the export: those of its tables. What wp-config.php says is already right for this site.
		home, olds, err := a.readAddresses(l.DB, rep.Prefix, nil)
		if err != nil {
			return err
		}
		newURL := strings.TrimRight(l.URL, "/")
		if home != "" && !(len(olds) == 1 && olds[0] == newURL) {
			rep.OldURL = home
			if rep.Replacements, err = a.replaceAddresses(slug, file, rep.Bytes, olds, newURL, func(done, total int) {
				a.progress.at(slug, "addresses", done*100/max(total, 1))
				closed.stay()
			}); err != nil {
				return fmt.Errorf("address replacement: %w", err)
			}
		}
	}
	// What a cache kept of the former content (object cache of a plugin): never a reason to undo the import.
	_, _ = a.wp(slug, 2*time.Minute, "cache", "flush", "--skip-plugins", "--skip-themes")
	return nil
}

// closedSite is a WordPress showing its own "back in a minute" page (.maintenance) while its content is changed. WordPress
// ignores that file after ten minutes: it is written again as the work goes on, and forgotten by itself if the agent dies.
type closedSite struct {
	file   string
	before []byte // what somebody had put there, back at the end
	at     time.Time
}

func (a *Agent) closeSite(vol string) (*closedSite, error) {
	c := &closedSite{file: filepath.Join(vol, ".maintenance")}
	b, err := readFileNoFollow(c.file)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	c.before = b
	return c, c.write()
}

func (c *closedSite) write() error {
	c.at = time.Now()
	return writeFileNoFollow(c.file, []byte(fmt.Sprintf("<?php $upgrading = %d;\n", c.at.Unix())), 0o644)
}

func (c *closedSite) stay() {
	if c != nil && time.Since(c.at) > time.Minute {
		_ = c.write()
	}
}

func (c *closedSite) open() {
	if c.before != nil {
		_ = writeFileNoFollow(c.file, c.before, 0o644)
		return
	}
	_ = os.Remove(c.file)
}
