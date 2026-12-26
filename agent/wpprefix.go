package main

// The prefix of the WordPress tables. The one of a database and the one of wp-config.php often differ after a move: the
// database is right, since it is what the site has.

import (
	"errors"
	"regexp"
	"slices"
	"strings"
)

var (
	prefixDefRe  = regexp.MustCompile(`\$table_prefix\s*=\s*['"]([A-Za-z0-9_]{1,40})['"]`)
	prefixSetRe  = regexp.MustCompile(`\$table_prefix\s*=`)
	prefixNameRe = regexp.MustCompile(`^[A-Za-z0-9_]{1,40}$`)
)

// wordpressPrefixes lists the prefixes of the WordPress sites a database holds.
func (a *Agent) wordpressPrefixes(db siteDB) ([]string, error) {
	out, err := a.siteQuery(db, "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE();")
	if err != nil {
		return nil, err
	}
	tables := strings.Split(out, "\n")
	var found []string
	for _, t := range tables {
		if p, ok := strings.CutSuffix(t, "options"); ok && prefixNameRe.MatchString(p) && slices.Contains(tables, p+"posts") {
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

// setTablePrefix writes the prefix in wp-config.php, whatever was there: a name, a computed value, or nothing.
func setTablePrefix(src []byte, prefix string) []byte {
	out := string(src)
	line := "$table_prefix = " + phpString(prefix)
	found := false
	at := prefixSetRe.FindAllStringIndex(out, -1)
	for i := len(at) - 1; i >= 0; i-- {
		if strings.HasPrefix(out[at[i][1]:], "=") { // a comparison
			continue
		}
		if end := phpEnd(out, at[i][1], ';'); end >= 0 {
			out = out[:at[i][0]] + line + out[end:]
			found = true
		}
	}
	if !found {
		if i := strings.Index(out, "<?php"); i >= 0 {
			out = out[:i+5] + "\n" + line + ";\n" + out[i+5:]
		}
	}
	return []byte(out)
}
