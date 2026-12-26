package main

import (
	"io"
	"os"
	"os/exec"
	"strings"
	"testing"
	"testing/iotest"
)

func filtered(t *testing.T, sql, definer string) string {
	t.Helper()
	b, err := io.ReadAll(newSQLFilter(strings.NewReader(sql), definer))
	if err != nil {
		t.Fatal(err)
	}
	one, _ := io.ReadAll(newSQLFilter(iotest.OneByteReader(strings.NewReader(sql)), definer))
	if string(one) != string(b) {
		t.Fatal("the result depends on how the bytes arrive")
	}
	return string(b)
}

func TestSQLFilter(t *testing.T) {
	for _, line := range []string{
		"CREATE DATABASE IF NOT EXISTS `old_wp` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;",
		"CREATE DATABASE /*!32312 IF NOT EXISTS*/ `old_wp` /*!40100 DEFAULT CHARACTER SET utf8mb4 */;",
		"/*!40000 DROP DATABASE IF EXISTS `old_wp`*/;", "USE `old_wp`;", "use old_wp;",
		"SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ '';", "SET @@SESSION.SQL_LOG_BIN= 0;", "SET @MYSQLDUMP_TEMP_LOG_BIN = @@SESSION.SQL_LOG_BIN;",
	} {
		if got := filtered(t, "\xef\xbb\xbf"+line+"\nSELECT 1;\n", ""); got != "\nSELECT 1;\n" {
			t.Errorf("%s: kept as %q", line, got)
		}
	}
	// Left as they are: ordinary statements, and the inside of texts whatever they look like.
	for _, sql := range []string{
		"SET NAMES utf8mb4;\nCREATE TABLE `t` (`a` text COMMENT 'it''s');\n/*!40101 SET character_set_client = utf8 */;\n",
		"INSERT INTO t VALUES ('one\nUSE `x`;\nCREATE DEFINER=`a`@`b` VIEW');\n",
		"INSERT INTO t VALUES ('a\\'\nUSE x;\n', \"b\nUSE x;\n\", '\\\\', '\nUSE x;\n');\n",
		"/* it's a comment\nUSE x;\n*/ SELECT 1;\n", "/*My comment, it's\nUSE x;\n*/\n",
		"INSERT INTO t VALUES ('" + strings.Repeat("x", 600<<10) + "\nUSE x;\n');\n",
	} {
		if got := filtered(t, sql, ""); got != sql {
			t.Errorf("changed: %.80q", got)
		}
	}
	// An apostrophe in a comment opens nothing.
	for _, c := range []string{"-- don't\n", "# don't\n", "/* don't */\n", "/*M!100000 SET x='y' */;\n"} {
		if got := filtered(t, c+"USE x;\nSELECT 1;\n", ""); got != c+"\nSELECT 1;\n" {
			t.Errorf("after %q: %q", c, got)
		}
	}
	for in, want := range map[string]string{
		"/*!50003 CREATE*/ /*!50017 DEFINER=`root`@`localhost`*/ /*!50003 TRIGGER t BEFORE INSERT ON x": "/*!50003 CREATE*/ /*!50017 D*/ /*!50003 TRIGGER t BEFORE INSERT ON x",
		"/*!50013 DEFINER=`o``ld`@`%` SQL SECURITY DEFINER */":                                          "/*!50013 D SQL SECURITY DEFINER */",
		"CREATE DEFINER='a'@'localhost' PROCEDURE `p`()":                                                "CREATE D PROCEDURE `p`()",
		"CREATE ALGORITHM=UNDEFINED DEFINER=`a`@`10.0.0.%` SQL SECURITY DEFINER VIEW `v` AS SELECT 1;":  "CREATE ALGORITHM=UNDEFINED D SQL SECURITY DEFINER VIEW `v` AS SELECT 1;",
	} {
		if got := filtered(t, in, "D"); got != want {
			t.Errorf("%q\n got %q\nwant %q", in, got, want)
		}
	}
}

// With NAVIRACK_TEST_MARIADB=<container>, root password "rootpw": against a real server.
func TestImportAccountReal(t *testing.T) {
	ct := os.Getenv("NAVIRACK_TEST_MARIADB")
	if ct == "" {
		t.Skip("needs a MariaDB container")
	}
	a := &Agent{cfg: &Config{MariaDB: ct, MariaDBRootPW: "rootpw"}, run: execRunner{}}
	ask := func(sql string) string {
		out, _ := exec.Command("docker", "exec", "-e", "MYSQL_PWD=rootpw", ct, "mariadb", "-uroot", "-N", "-B", "-e", sql).CombinedOutput()
		return strings.TrimSpace(string(out))
	}
	for _, n := range []string{"imp_one", "imp_two"} {
		if err := a.createDatabase(n, n, "pw-"+n); err != nil {
			t.Fatal(err)
		}
		defer a.dropDatabase(n, n)
	}
	ask("CREATE TABLE imp_two.other (x INT)")
	good := "CREATE DATABASE `old`;\nUSE `old`;\nDROP TABLE IF EXISTS t;\nCREATE TABLE t (id INT PRIMARY KEY, b BLOB) COLLATE=utf8mb4_0900_ai_ci;\nINSERT INTO t VALUES (1,'a\r\nb');\n" +
		"DELIMITER ;;\n/*!50003 CREATE*/ /*!50017 DEFINER=`gone`@`localhost`*/ /*!50003 TRIGGER tr BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.id = NEW.id; END */;;\nDELIMITER ;\n" +
		"CREATE ALGORITHM=UNDEFINED DEFINER=`gone`@`localhost` SQL SECURITY DEFINER VIEW v AS SELECT id FROM t;\n"
	if err := a.importAs("imp_one", "imp_one", "pw-imp_one", strings.NewReader(good)); err != nil {
		t.Fatal(err)
	}
	if got := ask("SELECT HEX(b) FROM imp_one.t"); got != "610D0A62" {
		t.Fatal("bytes changed: " + got)
	}
	owners := "SELECT CONCAT(DEFINER,' ',(SELECT DEFINER FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA='imp_one')) FROM information_schema.VIEWS WHERE TABLE_SCHEMA='imp_one'"
	if got := ask(owners); got != "imp_one@% imp_one@%" {
		t.Fatal(got)
	}
	for _, bad := range []string{"CREATE TABLE stolen AS SELECT * FROM imp_two.other;\n", "DROP TABLE imp_two.other;\n", "USE imp_two; DROP TABLE other;\n"} {
		if err := a.importAs("imp_one", "imp_one", "pw-imp_one", strings.NewReader(bad)); err == nil {
			t.Errorf("accepted: %s", bad)
		}
	}
	if got := ask("SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA='imp_two'"); got != "1" {
		t.Fatal("the other database was touched")
	}
	// A dump of our own put back by the administrator: same content, same owners.
	ask("CREATE DEFINER=root@localhost PROCEDURE imp_one.p() SELECT 1")
	f, _ := os.CreateTemp(t.TempDir(), "dump")
	f.Close()
	if err := a.dumpToFile("imp_one", f.Name()); err != nil {
		t.Fatal(err)
	}
	if err := a.recreateDatabase("imp_one"); err != nil {
		t.Fatal(err)
	}
	b, _ := os.Open(f.Name())
	defer b.Close()
	if err := a.importStream("imp_one", b); err != nil {
		t.Fatal(err)
	}
	if got := ask(owners); got != "imp_one@% imp_one@%" {
		t.Fatal(got)
	}
	if got := ask("SELECT DEFINER FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA='imp_one'"); got != "imp_one@%" {
		t.Fatal(got)
	}
}
