package main

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

func filtered(t *testing.T, sql string) string {
	t.Helper()
	b, err := io.ReadAll(newSQLFilter(strings.NewReader(sql)))
	if err != nil {
		t.Fatalf("%v: %.80q", err, sql)
	}
	one, _ := io.ReadAll(newSQLFilter(iotest.OneByteReader(strings.NewReader(sql))))
	if string(one) != string(b) {
		t.Fatalf("the result depends on how the bytes arrive: %.80q", sql)
	}
	return string(b)
}

func TestSQLFilter(t *testing.T) {
	for _, line := range []string{
		"CREATE DATABASE IF NOT EXISTS `old_wp` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;",
		"CREATE DATABASE /*!32312 IF NOT EXISTS*/ `old_wp` /*!40100 DEFAULT CHARACTER SET utf8mb4 */;",
		"/*!40000 DROP DATABASE IF EXISTS `old_wp`*/;", "USE `old_wp`;", "use old_wp;", "CREATE DATABASE `old_wp`;USE `old_wp`;",
		"SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ '';", "SET @@SESSION.SQL_LOG_BIN= 0;", "SET @MYSQLDUMP_TEMP_LOG_BIN = @@SESSION.SQL_LOG_BIN;",
		"SET GLOBAL max_allowed_packet=1073741824;", "SET SQL_LOG_BIN=0;",
	} {
		if got := filtered(t, "\xef\xbb\xbf"+line+"\nSELECT 1;\n"); got != "\nSELECT 1;\n" {
			t.Errorf("%s: kept as %q", line, got)
		}
	}
	// Left as they are: ordinary statements, the inside of texts and the body of routines, whatever they look like.
	for _, sql := range []string{
		"SET NAMES utf8mb4;\nCREATE TABLE `t` (`a` text COMMENT 'it''s');\n/*!40101 SET character_set_client = utf8 */;\n",
		"INSERT INTO t VALUES ('one\nUSE `x`;\nCREATE DEFINER=`a`@`b` VIEW');\n",
		"INSERT INTO t VALUES ('a\\'\nUSE x;\n', \"b\nUSE x;\n\", '\\\\', '\nUSE x;\n');\n",
		"INSERT INTO t VALUES ('" + strings.Repeat("x;\nUSE x;\n", 30000) + "\nUSE x;\n');\n",
		"DELIMITER ;;\nCREATE PROCEDURE p() BEGIN\nSET @MYSQLDUMP_TEMP_LOG_BIN=';\nEND;;\nDROP TABLE x;;\nCREATE PROCEDURE q() BEGIN SELECT ';\nEND;;\nDELIMITER ;\n",
		"DELIMITER //\nCREATE PROCEDURE p() BEGIN\nCREATE DATABASE x;\nUSE x;\nCREATE DEFINER='a\\' VIEW v AS SELECT 1; SET @a='@'%' VIEW w AS SELECT 2; SELECT '\n';\nEND //\nDELIMITER ;\n",
		"SELECT 5--3;\nALTER TABLE `t` ENABLE KEYS;\nSET @a = 1;\nDROP TABLE IF EXISTS `t`;\n",
	} {
		if got := filtered(t, sql); got != sql {
			t.Errorf("changed: %.200q", got)
		}
	}
	// What a comment holds opens nothing.
	for _, c := range []string{"-- don't;\n", "# don't\n", "/* don't; */\n", "/*'tis*/\n", "/*My comment, it's\nUSE y;\n*/\n", "/*M!100000 SET x='y' */;\n", "/**/", "--\n", strings.Repeat("-- a long header; it's\n", 400)} {
		if got := filtered(t, c+"USE x;\nSELECT 1;\n"); got != c+"\nSELECT 1;\n" {
			t.Errorf("after %q: %q", c, got)
		}
	}
	for in, want := range map[string]string{
		"/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`localhost`*/ /*!50003 TRIGGER t BEFORE INSERT ON x":                                   "/*!50003 CREATE*/ /*!50017 */ /*!50003 TRIGGER t BEFORE INSERT ON x",
		"/*!50001 CREATE ALGORITHM=UNDEFINED */\n/*!50013 DEFINER=`o``ld`@`%` SQL SECURITY DEFINER */\n/*!50001 VIEW `v` AS select 1 */;": "/*!50001 CREATE ALGORITHM=UNDEFINED */\n/*!50013  SQL SECURITY DEFINER */\n/*!50001 VIEW `v` AS select 1 */;",
		"CREATE DEFINER='a'@'localhost' PROCEDURE `p`()":                                                                                  "CREATE  PROCEDURE `p`()",
		"CREATE\n  DEFINER = CURRENT_USER() PROCEDURE p()":                                                                                "CREATE\n   PROCEDURE p()",
		"CREATE ALGORITHM=UNDEFINED DEFINER=`a`@`10.0.0.%` SQL SECURITY DEFINER VIEW `v` AS SELECT 1;":                                    "CREATE ALGORITHM=UNDEFINED  SQL SECURITY DEFINER VIEW `v` AS SELECT 1;",
		"ALTER DATABASE `old` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin ;":                                                                "ALTER DATABASE  CHARACTER SET utf8mb4 COLLATE utf8mb4_bin ;",
		"SET sql_mode='NO_BACKSLASH_ESCAPES';\nSELECT '\\';\nUSE x;\nSELECT 1;":                                                           "SET sql_mode='NO_BACKSLASH_ESCAPES';\nSELECT '\\';\n\nSELECT 1;",
	} {
		if got := filtered(t, in); got != want {
			t.Errorf("%q\n got %q\nwant %q", in, got, want)
		}
	}
	if _, err := io.ReadAll(newSQLFilter(strings.NewReader("USE `a`;\nSELECT 1;\nUSE a;\nUSE b;\n"))); err != errManyDatabases {
		t.Error("several databases accepted")
	}
}

func TestSQLFilterBlankLines(t *testing.T) {
	start := time.Now()
	for _, line := range []string{"\n", "--\n", "-- it's\n", "\t\n"} {
		sql := strings.Repeat(line, 4<<20/len(line)) + "SELECT 1;\n"
		b, err := io.ReadAll(newSQLFilter(strings.NewReader(sql)))
		if err != nil || string(b) != sql {
			t.Fatal("changed", err)
		}
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("16 MB of blank lines took %s", d)
	}
}

// With NAVIRACK_TEST_MARIADB=<container>, root password "rootpw": against a real server.
func TestImportAccountReal(t *testing.T) {
	ct := os.Getenv("NAVIRACK_TEST_MARIADB")
	if ct == "" {
		t.Skip("needs a MariaDB container")
	}
	a := &Agent{cfg: &Config{MariaDB: ct, MariaDBRootPW: "rootpw", DataDir: t.TempDir()}, run: execRunner{}}
	os.MkdirAll(filepath.Join(a.cfg.DataDir, "agent"), 0o700)
	ask := func(sql string) string {
		out, _ := exec.Command("docker", "exec", "-e", "MYSQL_PWD=rootpw", ct, "mariadb", "-uroot", "--default-character-set=utf8mb4", "-N", "-B", "-e", sql).CombinedOutput()
		return strings.TrimSpace(string(out))
	}
	load := func(name, sql string) error { return a.importAs(name, name, "pw-"+name, strings.NewReader(sql)) }
	names := []string{"imp_1_one", "imp_2_two", "impx1xone"}
	for _, n := range names {
		if err := a.createDatabase(n, n, "pw-"+n); err != nil {
			t.Fatal(err)
		}
		defer a.dropDatabase(n, n)
	}
	one := names[0]
	ask("CREATE TABLE imp_2_two.other (x INT); CREATE TABLE impx1xone.other (x INT)")
	good := "CREATE DATABASE `old`;\nUSE `old`;\nDROP TABLE IF EXISTS t;\nCREATE TABLE t (id INT PRIMARY KEY, b BLOB) COLLATE=utf8mb4_0900_ai_ci;\nINSERT INTO t VALUES (1,'a\r\nb');\n" +
		"DELIMITER ;;\n/*!50003 CREATE*/ /*!50017 DEFINER=`gone`@`localhost`*/ /*!50003 TRIGGER tr BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.id = NEW.id; END */;;\nDELIMITER ;\n" +
		"CREATE ALGORITHM=UNDEFINED DEFINER=`gone`@`localhost` SQL SECURITY DEFINER VIEW v AS SELECT id FROM t;\nALTER DATABASE `old` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin ;\n"
	if err := load(one, good); err != nil {
		t.Fatal(err)
	}
	if got := ask("SELECT HEX(b) FROM imp_1_one.t"); got != "610D0A62" {
		t.Fatal("bytes changed: " + got)
	}
	mine := func(what string) {
		t.Helper()
		if n, err := a.foreignObjects(one, one); err != nil || n != 0 {
			t.Fatalf("%s: %d objects of another account, %v", what, n, err)
		}
	}
	mine("import")
	for _, bad := range []string{"CREATE TABLE copy AS SELECT * FROM imp_2_two.other;\n", "DROP TABLE imp_2_two.other;\n", "DROP TABLE impx1xone.other;\n"} {
		if err := load(one, bad); err == nil {
			t.Errorf("accepted: %s", bad)
		}
	}
	// Rights given by an earlier version: the "_" of the name stood for any character.
	ask("GRANT ALL PRIVILEGES ON `imp_1_one`.* TO 'imp_1_one'@'%'")
	if err := load(one, "INSERT INTO impx1xone.other VALUES (1);\n"); err != nil {
		t.Fatalf("the earlier grant was expected to reach it: %v", err)
	}
	ask("CREATE USER imp_reader@'%'; GRANT SELECT ON `imp_1_one`.* TO imp_reader@'%'")
	defer ask("DROP USER imp_reader@'%'")
	for i, want := range []int{1, 0} {
		if n, err := a.tightenGrants(); err != nil || n != want {
			t.Fatalf("pass %d: %d, %v", i, n, err)
		}
	}
	if err := load(one, "INSERT INTO impx1xone.other VALUES (1);\n"); err == nil {
		t.Fatal("the account still reaches another database")
	}
	if err := load(one, "INSERT INTO t VALUES (2,'');\n"); err != nil {
		t.Fatal(err)
	}
	// Objects of the administrator, left by an import of an earlier version.
	ask("USE imp_1_one; CREATE DEFINER=root@localhost PROCEDURE p() SELECT 1; CREATE DEFINER=root@localhost VIEW `-v 2` AS SELECT 1; " +
		"CREATE DEFINER=root@localhost TRIGGER tr2 AFTER INSERT ON t FOR EACH ROW SET @x=1; CREATE DEFINER=root@localhost EVENT e ON SCHEDULE EVERY 1 DAY DO SELECT 1")
	// Two of them out of reach of the site, one broken: none of them holds the others back, nor stays.
	ask("USE imp_1_one; CREATE DEFINER=root@localhost VIEW a_out AS SELECT x FROM imp_2_two.other; CREATE TABLE gone (y INT); CREATE DEFINER=root@localhost VIEW b_gone AS SELECT y FROM gone; DROP TABLE gone; " +
		"CREATE DEFINER=root@localhost VIEW c_ok AS SELECT id AS n FROM t WHERE 'é😀\t\nERROR 1205' <> 'Épicé' COLLATE utf8mb4_bin; CREATE DEFINER=root@localhost VIEW b_on_c AS SELECT n FROM c_ok")
	if n, err := a.claimDatabase(one, one, "pw-"+one); err != nil || n != 8 {
		t.Fatalf("%d, %v", n, err)
	}
	mine("claim")
	if got := ask("SELECT CONCAT((SELECT SUM(n) FROM imp_1_one.b_on_c),(SELECT GROUP_CONCAT(Select_priv,Insert_priv) FROM mysql.db WHERE User='imp_reader'))"); got != "3YN" {
		t.Fatal(got)
	}
	if got := ask("SELECT HEX(SUBSTRING(VIEW_DEFINITION, LOCATE('é', VIEW_DEFINITION), 1)) FROM information_schema.VIEWS WHERE TABLE_NAME='c_ok'"); got != "C3A9" {
		t.Fatal(got)
	}
	show, _ := exec.Command("docker", "exec", "-e", "MYSQL_PWD=rootpw", ct, "mariadb", "-uroot", "--default-character-set=utf8mb4", "-N", "-B", "-e", "SHOW CREATE VIEW imp_1_one.c_ok").Output()
	if !strings.Contains(string(show), "é😀") || !strings.Contains(string(show), "utf8mb4_bin") {
		t.Fatalf("view changed: %s", show)
	}
	if kept, _ := filepath.Glob(filepath.Join(a.cfg.DataDir, "agent", "claimed", one+"-*.sql")); len(kept) != 1 {
		t.Fatal(kept)
	} else if b, _ := os.ReadFile(kept[0]); !strings.Contains(string(b), "`imp_2_two`.`other`") || !strings.Contains(string(b), "b_gone") {
		t.Fatalf("definitions not kept: %s", b)
	}
	ask("DROP VIEW imp_1_one.b_on_c, imp_1_one.c_ok")
	if got := ask("SELECT CONCAT((SELECT COUNT(*) FROM imp_1_one.t),' ',(SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='imp_1_one'),' ',(SELECT COUNT(*) FROM information_schema.VIEWS WHERE TABLE_SCHEMA='imp_1_one'),' ',(SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='imp_1_one'),' ',(SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA='imp_1_one'))"); got != "2 2 2 1 1" {
		t.Fatal(got)
	}
	// A dump of our own put back, after the site changed the password of its account, then in a throw-away database.
	if err := load(one, "DELIMITER //\nCREATE PROCEDURE odd() BEGIN\nSET @MYSQLDUMP_TEMP_LOG_BIN=';\nEND;;\nCREATE TABLE imp_2_two.bad (x INT);;\nCREATE PROCEDURE q() BEGIN SELECT ';\nEND //\n"); err != nil {
		t.Fatal(err)
	}
	dump := filepath.Join(a.cfg.DataDir, "dump.sql")
	if err := a.dumpToFile(one, dump); err != nil {
		t.Fatal(err)
	}
	ask("SET PASSWORD FOR 'imp_1_one'@'%' = PASSWORD('changed')")
	f, _ := os.Open(dump)
	defer f.Close()
	enters := func() bool {
		return exec.Command("docker", "exec", "-e", "MYSQL_PWD=pw-"+one, ct, "mariadb", "-u"+one, "-e", "DO 0").Run() == nil
	}
	shut := false
	if err := a.loadAlone(time.Minute, one, one, "pw-"+one, &watchedReader{r: f, total: 1, read: func(int64, int64) { shut = shut || !enters() }}); err != nil {
		t.Fatal(err)
	}
	if !shut || !enters() {
		t.Fatal("the site must be kept out of its database while it is loaded, and only then")
	}
	if err := a.loadAlone(time.Minute, one, one, "pw-"+one, strings.NewReader("NOT SQL;\n")); err == nil || !enters() {
		t.Fatalf("after a failure the site gets its access back: %v", err)
	}
	f2, _ := os.Open(dump)
	defer f2.Close()
	if err := a.loadAlone(time.Minute, one, one, "pw-"+one, f2); err != nil {
		t.Fatal(err)
	}
	mine("restore")
	if n, err := a.importScratch(dump); err != nil || n != 1 {
		t.Fatalf("restore test: %d tables, %v", n, err)
	}
	if got := ask("SELECT (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='imp_2_two')*100 + (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='imp_1_one')*10 + (SELECT COUNT(*) FROM mysql.global_priv WHERE User LIKE 'nv\\_scratch%')"); got != "120" {
		t.Fatal(got)
	}
}

// A database in use: what holds it is ended, and a statement that waits all the same never runs after we stopped waiting.
func TestDropInUseReal(t *testing.T) {
	ct := os.Getenv("NAVIRACK_TEST_MARIADB")
	if ct == "" {
		t.Skip("needs a MariaDB container")
	}
	a := &Agent{cfg: &Config{MariaDB: ct, MariaDBRootPW: "rootpw", DataDir: t.TempDir()}, run: execRunner{}}
	const db = "drop_1_one"
	root := func(args ...string) *exec.Cmd {
		return exec.Command("docker", append([]string{"exec", "-e", "MYSQL_PWD=rootpw", ct, "mariadb", "-uroot", "-N", "-B"}, args...)...)
	}
	tables := func() string {
		out, _ := root("-e", "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='"+db+"'").Output()
		return strings.TrimSpace(string(out))
	}
	fill := func() {
		if err := a.createDatabase(db, db, "pw"); err != nil {
			t.Fatal(err)
		}
		if out, err := root("-e", "CREATE OR REPLACE TABLE "+db+".t (x INT); INSERT INTO "+db+".t VALUES (1)").CombinedOutput(); err != nil {
			t.Fatal(string(out))
		}
	}
	defer a.dropDatabase(db, db)
	fill()
	hold := "START TRANSACTION; SELECT * FROM " + db + ".t; DO SLEEP(40)"
	export := root("-D", db, "-e", hold) // as an export being downloaded does
	if err := export.Start(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Second)
	start := time.Now()
	if err := a.recreateDatabase(db); err != nil || time.Since(start) > 15*time.Second || tables() != "0" {
		t.Fatalf("after %s: %v, %s tables", time.Since(start), err, tables())
	}
	if export.Wait() == nil {
		t.Fatal("an export cut short must say so")
	}
	fill()
	other := root("-e", hold) // from elsewhere: not seen as using this database
	if err := other.Start(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Second)
	if err := a.recreateDatabase(db); err == nil || !strings.Contains(err.Error(), "1205") {
		t.Fatalf("expected to give up: %v", err)
	}
	_ = other.Wait()
	time.Sleep(3 * time.Second)
	if tables() != "1" {
		t.Fatal("the database was emptied after all")
	}
}
