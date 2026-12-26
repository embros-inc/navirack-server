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
var clientFlags = []string{"--binary-mode", "--loose-sandbox", "--local-infile=0", "--default-character-set=utf8mb4"}

var errNoAccount = errors.New("database account missing: update the panel, then try again")

// importAs feeds SQL (plain or gzip) into a database with the account of its site. What it creates belongs to that account.
func (a *Agent) importAs(dbName, user, password string, r io.Reader) error {
	return a.importWithin(sqlLimit, dbName, user, password, r)
}

// sqlLimit is how long a file of unknown size may run.
const sqlLimit = 3 * time.Hour

// importWithin is importAs with a limit of its own. Past it, what the server still runs for the account is stopped too.
func (a *Agent) importWithin(limit time.Duration, dbName, user, password string, r io.Reader) error {
	if !identRe.MatchString(dbName) || !identRe.MatchString(user) || user == "root" || password == "" {
		return errNoAccount
	}
	if err := a.signIn(dbName, user, password); err != nil {
		return err
	}
	err := a.feed(limit, dbName, user, password, r)
	if errors.Is(err, errTimeLimit) {
		_ = a.mariadb("KILL USER '"+user+"'@'%';\n", "")
	}
	return err
}

// loadAlone replaces a whole database while the site cannot reach it: its account has another password meanwhile. On an
// emptied database WordPress would offer its installation page, and the site with it, to the first visitor.
func (a *Agent) loadAlone(limit time.Duration, dbName, user, password string, r io.Reader) (err error) {
	if !identRe.MatchString(dbName) || !identRe.MatchString(user) || user == "root" || password == "" {
		return errNoAccount
	}
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return err
	}
	alone := hex.EncodeToString(b)
	defer func() {
		// Whatever happened, the site gets its access back.
		if back := a.createDatabase(dbName, user, password); err == nil {
			err = back
		}
	}()
	if err := a.createDatabase(dbName, user, alone); err != nil {
		return err
	}
	if err := a.mariadb("KILL USER '"+user+"'@'%';\n", ""); err != nil { // the connections already open
		return err
	}
	if err := a.recreateDatabase(dbName); err != nil {
		return err
	}
	return a.importWithin(limit, dbName, user, alone, r)
}

// signIn checks that the account works, before anything is emptied or loaded. A site can change the password of its own
// account: the one the panel knows is put back, or nothing could be loaded. A busy server is asked again.
func (a *Agent) signIn(dbName, user, password string) error {
	reset := false
	for try := 1; ; try++ {
		err := a.runAs(dbName, user, password, strings.NewReader("DO 0;\n"))
		if err == nil {
			return nil
		}
		switch code := sqlErrorCode(err); {
		case code == "1045" && !reset:
			reset = true
			log.Printf("database %s: the account %s no longer had the password the panel knows, put back", dbName, user)
			if err := a.createDatabase(dbName, user, password); err != nil {
				return err
			}
		case try < 6 && (code == "1040" || code == "1203" || code == "1226"): // too many connections
			time.Sleep(busyPause)
		default:
			return err
		}
	}
}

var busyPause = 10 * time.Second

var sqlErrorRe = regexp.MustCompile(`(?m)(?:^|exit 1: )ERROR (\d+)\b`)

// sqlErrorCode is the number of the error that stopped the client (its last line), empty when the client did not run.
func sqlErrorCode(err error) string {
	m := sqlErrorRe.FindAllStringSubmatch(err.Error(), -1)
	if len(m) == 0 {
		return ""
	}
	return m[len(m)-1][1]
}

func (a *Agent) feed(limit time.Duration, dbName, user, password string, r io.Reader) error {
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
	err := a.runWithin(limit, dbName, user, password, in)
	if in.refused != nil {
		return in.refused // rather than what the client says of a file that stops
	}
	return err
}

func (a *Agent) runAs(dbName, user, password string, sql io.Reader, flags ...string) error {
	return a.runWithin(sqlLimit, dbName, user, password, sql, flags...)
}

func (a *Agent) runWithin(limit time.Duration, dbName, user, password string, sql io.Reader, flags ...string) error {
	args := append(append([]string{"exec", "-i", "-e", "MYSQL_PWD", a.cfg.MariaDB, "mariadb"}, clientFlags...), flags...)
	_, err := a.must(Cmd{Name: "docker", Args: append(args, "-u"+user, dbName), Env: []string{"MYSQL_PWD=" + password}, Stdin: sql, Timeout: limit})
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
	const firstWait = 5 * time.Second
	for wait := firstWait; ; wait = min(2*wait, time.Hour) {
		n, err := a.tightenGrants()
		if err == nil {
			if wait == firstWait { // later, a restore test may be running
				a.dropScratch()
			}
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

// lostView: the errors that say a view is out of reach of its site, or no longer works.
var lostView = map[string]bool{"1044": true, "1049": true, "1054": true, "1142": true, "1143": true, "1146": true, "1227": true, "1305": true, "1356": true, "1370": true}

// briefLocks: a table in use is left for another time, rather than making the visitors of the site wait behind.
const briefLocks = "--init-command=SET lock_wait_timeout=5"

type otherView struct {
	name, create string
	lost         bool
}

func quoteName(name string) string { return "`" + strings.ReplaceAll(name, "`", "``") + "`" }

// viewsOfOthers returns the views of a database that belong to another account, with the statement that makes each again.
func (a *Agent) viewsOfOthers(dbName, user string) ([]*otherView, error) {
	rows, err := a.ask(fmt.Sprintf("SELECT HEX(TABLE_NAME) FROM information_schema.VIEWS WHERE TABLE_SCHEMA=%s AND DEFINER<>%s", sqlString(dbName), sqlString(user+"@%")))
	if err != nil {
		return nil, err
	}
	out := []*otherView{}
	for _, row := range rows {
		b, err := hex.DecodeString(row)
		if err != nil {
			return nil, err
		}
		name := string(b)
		// name, definition, character set, collation, separated by tabs.
		raw, err := a.must(Cmd{Name: "docker", Args: []string{"exec", "-i", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB, "mariadb", "-uroot", "--default-character-set=utf8mb4", "--binary-mode", "-N", "-B", "-r"},
			Stdin: strings.NewReader("SHOW CREATE VIEW " + quoteName(dbName) + "." + quoteName(name) + ";\n"), Timeout: 2 * time.Minute})
		if err != nil {
			return nil, err
		}
		def, ok := strings.CutPrefix(string(raw), name+"\tCREATE ")
		collation := ""
		for range 2 {
			if i := strings.LastIndexByte(def, '\t'); i >= 0 {
				if collation == "" {
					collation = strings.TrimSpace(def[i+1:])
				}
				def = def[:i]
			}
		}
		if !ok || !identRe.MatchString(collation) {
			return nil, fmt.Errorf("view %q: definition not understood", name)
		}
		if !strings.HasPrefix(collation, "utf8mb4_") {
			collation = "utf8mb4_unicode_ci"
		}
		out = append(out, &otherView{name: name, create: "SET NAMES utf8mb4 COLLATE " + collation + ";\nCREATE OR REPLACE " + def + ";\n"})
	}
	return out, nil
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
	todo, err := a.viewsOfOthers(dbName, user)
	if err != nil {
		return 0, err
	}
	others := fmt.Sprintf("SELECT (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=%[1]s)+(SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=%[1]s)+"+
		"(SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA=%[1]s)", sqlString(dbName))
	before, err := a.ask(others)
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
	if n > len(todo) {
		// One that fails does not hold the others back (--force).
		if err := a.runAs(dbName, user, password, newSQLFilter(io.NewSectionReader(f, 0, 1<<62)), "--force", briefLocks); err != nil {
			log.Printf("database %s: %v", dbName, err)
		}
		if after, err := a.ask(others); err != nil || strings.Join(after, "") != strings.Join(before, "") {
			log.Printf("database %s: %v routines, triggers and events before, %v after (%v): %s keeps their definitions", dbName, before, after, err, f.Name())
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
	var kept error
	for again := true; again; {
		again, kept = false, nil
		left := todo[:0]
		for _, v := range todo {
			if err := a.runAs(dbName, user, password, newSQLFilter(strings.NewReader(v.create)), briefLocks); err == nil {
				again = true
				continue
			} else if !lostView[sqlErrorCode(err)] {
				kept, v.lost = err, false
			} else {
				v.lost = true
			}
			left = append(left, v)
		}
		todo = left
	}
	for _, v := range todo {
		if !v.lost {
			continue
		}
		log.Printf("database %s: view %q of another account cannot belong to its site, removed (%s keeps it)", dbName, v.name, f.Name())
		if err := a.runAs(dbName, user, password, strings.NewReader("DROP VIEW IF EXISTS "+quoteName(v.name)+";\n"), briefLocks); err != nil {
			return 0, err
		}
	}
	if kept != nil {
		return 0, fmt.Errorf("a view of %s still belongs to another account: %w", dbName, kept)
	}
	if left, err := a.foreignObjects(dbName, user); err != nil || left > 0 {
		return n - left, fmt.Errorf("%d objects of %s still belong to another account (%v)", left, dbName, err)
	}
	return n, nil
}
