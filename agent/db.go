package main

import (
	"bytes"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var identRe = regexp.MustCompile(`^[A-Za-z0-9_]{1,64}$`)
var regexpHex = regexp.MustCompile(`^[0-9a-f]{8,64}$`)

func sqlString(s string) string {
	return "'" + strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), "'", "''") + "'"
}

// mariadb runs SQL as root in the shared MariaDB container; the password goes through the
// environment, never the command line.
func (a *Agent) mariadb(sql string, db string) error {
	args := []string{"exec", "-i", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB, "mariadb", "-uroot"}
	if db != "" {
		args = append(args, db)
	}
	_, err := a.must(Cmd{Name: "docker", Args: args, Stdin: strings.NewReader(shortWait + sql), Timeout: 2 * time.Minute})
	return err
}

// shortWait: the server goes on with a statement after its client was stopped. One that waits for a table in use must give
// up well before that, or it would run later, when nobody expects it any more (a DROP DATABASE on the site put back since).
const shortWait = "SET lock_wait_timeout=20;\n"

// freeDatabase ends the connections that use a database about to be dropped: an export being downloaded would hold it for
// as long as it lasts.
func (a *Agent) freeDatabase(name string) error {
	ids, err := a.ask(fmt.Sprintf("SELECT ID FROM information_schema.PROCESSLIST WHERE DB=%s AND ID<>CONNECTION_ID()", sqlString(name)))
	if err != nil {
		return err
	}
	for _, id := range ids {
		if _, err := strconv.ParseUint(id, 10, 64); err != nil {
			continue
		}
		// Gone meanwhile (1094): what was wanted.
		if err := a.mariadb("KILL "+id+";\n", ""); err != nil && sqlErrorCode(err) != "1094" {
			return err
		}
	}
	return nil
}

// siteDatabaseNames refuses what cannot be a site's: MariaDB's own databases and accounts.
func siteDatabaseNames(name, user string) error {
	if !identRe.MatchString(name) || !identRe.MatchString(user) {
		return errors.New("invalid database or user name")
	}
	switch strings.ToLower(name) {
	case "mysql", "sys", "information_schema", "performance_schema":
		return errors.New("invalid database or user name")
	}
	switch strings.ToLower(user) {
	case "root", "mysql", "mariadb", "healthcheck", "public":
		return errors.New("invalid database or user name")
	}
	return nil
}

func (a *Agent) createDatabase(name, user, password string) error {
	if err := siteDatabaseNames(name, user); err != nil {
		return err
	}
	sql := fmt.Sprintf("CREATE DATABASE IF NOT EXISTS `%s` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n"+
		"CREATE USER IF NOT EXISTS '%s'@'%%' IDENTIFIED BY %s;\nALTER USER '%s'@'%%' IDENTIFIED BY %s;\n"+
		"GRANT ALL PRIVILEGES ON `%s`.* TO '%s'@'%%';\nFLUSH PRIVILEGES;\n", name, user, sqlString(password), user, sqlString(password), grantName(name), user)
	return a.mariadb(sql, "")
}

func (a *Agent) dropDatabase(name, user string) error {
	if err := siteDatabaseNames(name, user); err != nil {
		return err
	}
	if err := a.freeDatabase(name); err != nil {
		return err
	}
	return a.mariadb(fmt.Sprintf("DROP DATABASE IF EXISTS `%s`;\nDROP USER IF EXISTS '%s'@'%%';\n", name, user), "")
}

func (a *Agent) dumpToFile(dbName, file string) error {
	if !identRe.MatchString(dbName) {
		return errors.New("invalid database name")
	}
	f, err := os.OpenFile(file, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	return a.dumpTo(dbName, f)
}

func (a *Agent) dumpTo(dbName string, w io.Writer) error {
	if !identRe.MatchString(dbName) {
		return errors.New("invalid database name")
	}
	_, err := a.must(Cmd{Name: "docker", Args: []string{"exec", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB,
		"mariadb-dump", "-uroot", "--single-transaction", "--quick", "--routines", "--triggers", "--events", dbName}, Stdout: w, Timeout: 3 * time.Hour})
	return err
}

// dumpDatabase returns a gzip SQL dump.
func (a *Agent) dumpDatabase(dbName string) ([]byte, error) {
	tmp, err := os.CreateTemp("", "navirack-dump-*.sql")
	if err != nil {
		return nil, err
	}
	tmp.Close()
	defer os.Remove(tmp.Name())
	if err := a.dumpToFile(dbName, tmp.Name()); err != nil {
		return nil, err
	}
	raw, err := os.Open(tmp.Name())
	if err != nil {
		return nil, err
	}
	defer raw.Close()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := io.Copy(zw, raw); err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// recreateDatabase empties a database by dropping and creating it again with the same character set and collation.
// The site user's grants are kept (MariaDB keeps database-level privileges when the database is dropped).
func (a *Agent) recreateDatabase(name string) error {
	if err := siteDatabaseNames(name, "site"); err != nil {
		return err
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"exec", "-i", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB, "mariadb", "-uroot", "-N", "-B"},
		Stdin: strings.NewReader(fmt.Sprintf("SELECT DEFAULT_CHARACTER_SET_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=%s;\n", sqlString(name))), Timeout: time.Minute})
	if err != nil {
		return err
	}
	charset, collation := "utf8mb4", "utf8mb4_unicode_ci"
	if f := strings.Fields(string(out)); len(f) == 2 && identRe.MatchString(f[0]) && identRe.MatchString(f[1]) {
		charset, collation = f[0], f[1]
	}
	if err := a.freeDatabase(name); err != nil {
		return err
	}
	return a.mariadb(fmt.Sprintf("DROP DATABASE IF EXISTS `%s`;\nCREATE DATABASE `%s` CHARACTER SET %s COLLATE %s;\n", name, name, charset, collation), "")
}
