package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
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
	_, err := a.must(Cmd{Name: "docker", Args: args, Stdin: strings.NewReader(sql), Timeout: 2 * time.Minute})
	return err
}

func (a *Agent) createDatabase(name, user, password string) error {
	if !identRe.MatchString(name) || !identRe.MatchString(user) {
		return errors.New("invalid database or user name")
	}
	sql := fmt.Sprintf("CREATE DATABASE IF NOT EXISTS `%s` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n"+
		"CREATE USER IF NOT EXISTS '%s'@'%%' IDENTIFIED BY %s;\nALTER USER '%s'@'%%' IDENTIFIED BY %s;\n"+
		"GRANT ALL PRIVILEGES ON `%s`.* TO '%s'@'%%';\nFLUSH PRIVILEGES;\n", name, user, sqlString(password), user, sqlString(password), name, user)
	return a.mariadb(sql, "")
}

func (a *Agent) dropDatabase(name, user string) error {
	if !identRe.MatchString(name) || !identRe.MatchString(user) {
		return errors.New("invalid database or user name")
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
	_, err = a.must(Cmd{Name: "docker", Args: []string{"exec", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB,
		"mariadb-dump", "-uroot", "--single-transaction", "--quick", "--routines", "--triggers", "--events", dbName}, Stdout: f, Timeout: 3 * time.Hour})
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

// importStream feeds SQL (plain or gzip) into a database.
func (a *Agent) importStream(dbName string, r io.Reader) error {
	if !identRe.MatchString(dbName) {
		return errors.New("invalid database name")
	}
	br := bufio.NewReader(r)
	if head, _ := br.Peek(2); len(head) == 2 && head[0] == 0x1f && head[1] == 0x8b {
		zr, err := gzip.NewReader(br)
		if err != nil {
			return err
		}
		defer zr.Close()
		r = zr
	} else {
		r = br
	}
	_, err := a.must(Cmd{Name: "docker", Args: []string{"exec", "-i", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB, "mariadb", "-uroot", dbName},
		Stdin: r, Timeout: 3 * time.Hour})
	return err
}

func bytesReader(b []byte) io.Reader { return bytes.NewReader(b) }

// recreateDatabase empties a database by dropping and creating it again with the same character set and collation.
// The site user's grants are kept (MariaDB keeps database-level privileges when the database is dropped).
func (a *Agent) recreateDatabase(name string) error {
	if !identRe.MatchString(name) {
		return errors.New("invalid database name")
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
	return a.mariadb(fmt.Sprintf("DROP DATABASE IF EXISTS `%s`;\nCREATE DATABASE `%s` CHARACTER SET %s COLLATE %s;\n", name, name, charset, collation), "")
}

// dumpCompleted is the last line mariadb-dump writes: without it the dump was cut short.
var dumpCompleted = []byte("-- Dump completed")

// dumpIsComplete: mariadb-dump writes "-- Dump completed" last; a dump cut short lacks it. The reader is put back at
// its start.
func dumpIsComplete(f *os.File) (bool, error) {
	st, err := f.Stat()
	if err != nil {
		return false, err
	}
	off := st.Size() - 4096
	if off < 0 {
		off = 0
	}
	tail := make([]byte, st.Size()-off)
	if _, err := f.ReadAt(tail, off); err != nil && err != io.EOF {
		return false, err
	}
	_, err = f.Seek(0, io.SeekStart)
	return bytes.Contains(tail, dumpCompleted), err
}
