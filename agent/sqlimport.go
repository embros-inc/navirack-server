package main

// SQL files run with the site's own database account, whoever made them: the server itself keeps them inside that
// site's database. The administrator's account never runs what a site can write. A dump often carries statements that
// only make sense on the machine it comes from (another database's name, another account's name): sqlFilter (sqlfilter.go)
// takes them out.

import (
	"bufio"
	"compress/gzip"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// clientFlags: the file holds SQL and nothing else, the client's own commands stay off (loose: older clients lack that option).
var clientFlags = []string{"--binary-mode", "--loose-sandbox", "--local-infile=0"}

var errNoAccount = errors.New("database account missing: update the panel, then try again")

// importAs feeds SQL (plain or gzip) into a database with the account of its site. What it creates belongs to that account.
func (a *Agent) importAs(dbName, user, password string, r io.Reader) error {
	if !identRe.MatchString(dbName) || !identRe.MatchString(user) || user == "root" || password == "" {
		return errNoAccount
	}
	// A site can change the password of its own account: put back the one the panel knows, or nothing can be loaded.
	if err := a.runAs(dbName, user, password, strings.NewReader("DO 0;\n")); err != nil {
		if !strings.Contains(err.Error(), "ERROR 1045") {
			return err
		}
		if err := a.createDatabase(dbName, user, password); err != nil {
			return err
		}
	}
	return a.feed(dbName, user, password, r)
}

func (a *Agent) feed(dbName, user, password string, r io.Reader) error {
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
	in := newSQLFilter(r)
	err := a.runAs(dbName, user, password, in)
	if in.refused != nil {
		return in.refused // rather than what the client says of a file that stops
	}
	return err
}

func (a *Agent) runAs(dbName, user, password string, sql io.Reader) error {
	args := append([]string{"exec", "-i", "-e", "MYSQL_PWD", a.cfg.MariaDB, "mariadb"}, clientFlags...)
	_, err := a.must(Cmd{Name: "docker", Args: append(args, "-u"+user, dbName), Env: []string{"MYSQL_PWD=" + password}, Stdin: sql, Timeout: 3 * time.Hour})
	return err
}

// scratchAccount makes an account limited to a throw-away database (restore test); drop removes it.
func (a *Agent) scratchAccount(dbName string) (user, password string, drop func(), err error) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "", "", nil, err
	}
	user, password = "nv_scratch_"+hex.EncodeToString(b[:6]), hex.EncodeToString(b[6:])
	drop = func() { _ = a.mariadb(fmt.Sprintf("DROP USER IF EXISTS '%s'@'localhost';\n", user), "") }
	err = a.mariadb(fmt.Sprintf("CREATE USER '%s'@'localhost' IDENTIFIED BY '%s';\nGRANT ALL PRIVILEGES ON `%s`.* TO '%s'@'localhost';\n",
		user, password, grantName(dbName), user), "")
	if err != nil {
		drop()
	}
	return user, password, drop, err
}

// grantName is a database's name as GRANT reads it: there, a bare "_" stands for any character.
func grantName(db string) string { return strings.ReplaceAll(db, "_", `\_`) }

// ask runs a query as the administrator and returns its lines.
func (a *Agent) ask(sql string) ([]string, error) {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"exec", "-i", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB, "mariadb", "-uroot", "-N", "-B"},
		Stdin: strings.NewReader(sql + ";\n"), Timeout: 2 * time.Minute})
	if err != nil {
		return nil, err
	}
	return strings.FieldsFunc(string(out), func(r rune) bool { return r == '\n' }), nil
}

// tightenGrants gives the accounts created by earlier versions the exact name of their database.
func (a *Agent) tightenGrants() (int, error) {
	rows, err := a.ask("SELECT d.Db, d.User FROM mysql.db d JOIN information_schema.SCHEMATA s ON s.SCHEMA_NAME=d.Db WHERE d.Host='%' AND d.Db LIKE '%\\_%'")
	if err != nil {
		return 0, err
	}
	n := 0
	for _, row := range rows {
		f := strings.Split(row, "\t")
		if len(f) != 2 || !identRe.MatchString(f[0]) || !identRe.MatchString(f[1]) {
			continue
		}
		if err := a.mariadb(fmt.Sprintf("GRANT ALL PRIVILEGES ON `%s`.* TO '%s'@'%%';\nREVOKE ALL PRIVILEGES ON `%s`.* FROM '%s'@'%%';\n", grantName(f[0]), f[1], f[0], f[1]), ""); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}

// keepGrantsTight does it at start, and tries again while the database server does not answer (or is not installed).
func (a *Agent) keepGrantsTight() {
	for wait := 5 * time.Second; ; wait = min(2*wait, time.Hour) {
		n, err := a.tightenGrants()
		if err == nil {
			if n > 0 {
				log.Printf("databases: rights of %d accounts limited to the exact name of their database", n)
			}
			return
		}
		time.Sleep(wait)
	}
}

// foreignObjects counts what a database holds in the name of another account than its site's.
func (a *Agent) foreignObjects(dbName, user string) (int, error) {
	db, me := sqlString(dbName), sqlString(user+"@%")
	rows, err := a.ask(fmt.Sprintf("SELECT 'x' FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=%[1]s AND DEFINER<>%[2]s UNION ALL "+
		"SELECT 'x' FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=%[1]s AND DEFINER<>%[2]s UNION ALL "+
		"SELECT 'x' FROM information_schema.EVENTS WHERE EVENT_SCHEMA=%[1]s AND DEFINER<>%[2]s UNION ALL "+
		"SELECT 'x' FROM information_schema.VIEWS WHERE TABLE_SCHEMA=%[1]s AND DEFINER<>%[2]s", db, me))
	return len(rows), err
}

// claimDatabase gives the site's account the views, triggers, routines and events that an import of an earlier version
// left to another one. Returns how many there were; tables and their content are not touched.
func (a *Agent) claimDatabase(dbName, user, password string) (int, error) {
	if !identRe.MatchString(dbName) || !identRe.MatchString(user) || password == "" {
		return 0, errNoAccount
	}
	n, err := a.foreignObjects(dbName, user)
	if err != nil || n == 0 {
		return 0, err
	}
	hexNames, err := a.ask(fmt.Sprintf("SELECT HEX(TABLE_NAME) FROM information_schema.VIEWS WHERE TABLE_SCHEMA=%s", sqlString(dbName)))
	if err != nil {
		return 0, err
	}
	dumps := [][]string{{"--no-create-info", "--no-data", "--routines", "--triggers", "--events", "--add-drop-trigger", dbName}}
	if len(hexNames) > 0 {
		views := []string{"--no-data", "--skip-triggers", "--", dbName}
		for _, h := range hexNames {
			name, err := hex.DecodeString(h)
			if err != nil {
				return 0, err
			}
			views = append(views, string(name))
		}
		dumps = append(dumps, views)
	}
	for _, d := range dumps {
		if err := a.reload(dbName, user, password, d); err != nil {
			return 0, err
		}
	}
	if left, err := a.foreignObjects(dbName, user); err != nil || left > 0 {
		return n - left, fmt.Errorf("%d objects of %s still belong to another account (%v)", left, dbName, err)
	}
	return n, nil
}

func (a *Agent) reload(dbName, user, password string, what []string) error {
	f, err := os.CreateTemp(filepath.Join(a.cfg.DataDir, "agent"), "claim-*.sql")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	if _, err := a.must(Cmd{Name: "docker", Args: append([]string{"exec", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB, "mariadb-dump", "-uroot"}, what...), Stdout: f, Timeout: 10 * time.Minute}); err != nil {
		return err
	}
	if ok, err := dumpIsComplete(f); err != nil || !ok {
		return fmt.Errorf("incomplete dump (%v)", err)
	}
	return a.importAs(dbName, user, password, f)
}
