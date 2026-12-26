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
	"regexp"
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
	if err := a.signIn(dbName, user, password); err != nil {
		return err
	}
	return a.feed(dbName, user, password, r)
}

// signIn checks that the account works, before anything is emptied or loaded. A site can change the password of its own
// account: the one the panel knows is put back, or nothing could be loaded. A busy server is asked again.
func (a *Agent) signIn(dbName, user, password string) error {
	for try := 1; ; try++ {
		err := a.runAs(dbName, user, password, strings.NewReader("DO 0;\n"))
		switch {
		case err == nil:
			return nil
		case strings.Contains(err.Error(), "ERROR 1045") && try == 1:
			log.Printf("database %s: the account %s no longer had the password the panel knows, put back", dbName, user)
			if err := a.createDatabase(dbName, user, password); err != nil {
				return err
			}
		case try < 6 && busy(err):
			time.Sleep(busyPause)
		default:
			return err
		}
	}
}

var busyPause = 10 * time.Second

var busyRe = regexp.MustCompile(`ERROR (?:1040|1203|1226|1205|1213|20\d\d)\b`)

// busy: too many connections, a lock held by another, or a server that is stopping.
func busy(err error) bool { return busyRe.MatchString(err.Error()) }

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

func (a *Agent) runAs(dbName, user, password string, sql io.Reader, flags ...string) error {
	args := append(append([]string{"exec", "-i", "-e", "MYSQL_PWD", a.cfg.MariaDB, "mariadb"}, clientFlags...), flags...)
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

// allRights: what createDatabase gives. An account with fewer was made by hand, and stays as it is.
var allRights = []string{"Select_priv", "Insert_priv", "Update_priv", "Delete_priv", "Create_priv", "Drop_priv", "Index_priv", "Alter_priv",
	"Create_tmp_table_priv", "Lock_tables_priv", "Create_view_priv", "Show_view_priv", "Create_routine_priv", "Alter_routine_priv", "Execute_priv", "Event_priv", "Trigger_priv"}

// tightenGrants gives the accounts created by earlier versions the exact name of their database.
func (a *Agent) tightenGrants() (int, error) {
	rows, err := a.ask("SELECT Db, User FROM mysql.db WHERE Host='%' AND Db LIKE '%\\_%' AND Grant_priv='N' AND " +
		strings.Join(allRights, "='Y' AND ") + "='Y'")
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
			a.dropScratch()
			if n > 0 {
				log.Printf("databases: rights of %d accounts limited to the exact name of their database", n)
			}
			return
		}
		time.Sleep(wait)
	}
}

// dropScratch removes what a restore test cut short by the last stop of the agent left behind.
func (a *Agent) dropScratch() {
	rows, err := a.ask("SELECT CONCAT('DROP USER IF EXISTS ''', User, '''@''localhost''') FROM mysql.global_priv WHERE Host='localhost' AND User REGEXP '^nv_scratch_[0-9a-f]{12}$' " +
		"UNION ALL SELECT CONCAT('DROP DATABASE IF EXISTS `', SCHEMA_NAME, '`') FROM information_schema.SCHEMATA WHERE SCHEMA_NAME REGEXP '^navirack_verify_[0-9a-f]{12}$'")
	if err == nil && len(rows) > 0 {
		_ = a.mariadb(strings.Join(rows, ";\n")+";\n", "")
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
// left to another one. Returns how many there were; tables and their content are not touched. The definitions are first
// written to agent/claimed/<database>.sql, which stays: a view the site has no right to (it reads another database) or
// that no longer works cannot be made again in its name, and goes.
func (a *Agent) claimDatabase(dbName, user, password string) (int, error) {
	if !identRe.MatchString(dbName) || !identRe.MatchString(user) || password == "" {
		return 0, errNoAccount
	}
	n, err := a.foreignObjects(dbName, user)
	if err != nil || n == 0 {
		return 0, err
	}
	if err := a.signIn(dbName, user, password); err != nil {
		return 0, err
	}
	dir := filepath.Join(a.cfg.DataDir, "agent", "claimed")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return 0, err
	}
	f, err := os.OpenFile(filepath.Join(dir, dbName+"-"+time.Now().UTC().Format("20060102-150405.000")+".sql"), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	views, err := a.ask(fmt.Sprintf("SELECT HEX(CONCAT('CREATE OR REPLACE ALGORITHM=', ALGORITHM, ' SQL SECURITY ', SECURITY_TYPE, ' VIEW `', REPLACE(TABLE_NAME,'`','``'), '` AS ', VIEW_DEFINITION, "+
		"IF(CHECK_OPTION='NONE', '', CONCAT(' WITH ', CHECK_OPTION, ' CHECK OPTION')))), HEX(CONCAT('DROP VIEW IF EXISTS `', REPLACE(TABLE_NAME,'`','``'), '`')) "+
		"FROM information_schema.VIEWS WHERE TABLE_SCHEMA=%s AND DEFINER<>%s", sqlString(dbName), sqlString(user+"@%")))
	if err != nil {
		return 0, err
	}
	if _, err := a.must(Cmd{Name: "docker", Args: []string{"exec", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB, "mariadb-dump", "-uroot",
		"--no-create-info", "--no-data", "--skip-lock-tables", "--routines", "--triggers", "--events", "--add-drop-trigger", dbName}, Stdout: f, Timeout: 10 * time.Minute}); err != nil {
		return 0, err
	}
	if ok, err := dumpIsComplete(f); err != nil || !ok {
		return 0, fmt.Errorf("incomplete dump (%v)", err)
	}
	type view struct{ create, drop string }
	todo := []view{}
	for _, row := range views {
		c, d, _ := strings.Cut(row, "\t")
		create, err1 := hex.DecodeString(c)
		drop, err2 := hex.DecodeString(d)
		if err := errors.Join(err1, err2); err != nil {
			return 0, err
		}
		todo = append(todo, view{string(create) + ";\n", string(drop) + ";\n"})
	}
	if n > len(todo) {
		// One that fails does not hold the others back (--force).
		if err := a.runAs(dbName, user, password, newSQLFilter(io.NewSectionReader(f, 0, 1<<62)), "--force"); err != nil {
			log.Printf("database %s: %v", dbName, err)
		}
	}
	if _, err := f.Seek(0, io.SeekEnd); err != nil {
		return 0, err
	}
	for _, v := range todo {
		if _, err := f.WriteString("\n" + v.create); err != nil {
			return 0, err
		}
	}
	if err := f.Sync(); err != nil {
		return 0, err
	}
	// A view may use another one: as many turns as it takes. The old one stays in place until the new one is accepted.
	for again := true; again; {
		again = false
		left := todo[:0]
		for _, v := range todo {
			switch err := a.runAs(dbName, user, password, strings.NewReader(v.create)); {
			case err == nil:
				again = true
			case !strings.Contains(err.Error(), "ERROR ") || busy(err):
				return 0, err // the server, not the view: another time
			default:
				left = append(left, v)
			}
		}
		todo = left
	}
	for _, v := range todo {
		log.Printf("database %s: a view of another account cannot belong to its site, removed (%s keeps it)", dbName, f.Name())
		if err := a.runAs(dbName, user, password, strings.NewReader(v.drop)); err != nil {
			return 0, err
		}
	}
	if left, err := a.foreignObjects(dbName, user); err != nil || left > 0 {
		return n - left, fmt.Errorf("%d objects of %s still belong to another account (%v)", left, dbName, err)
	}
	return n, nil
}
