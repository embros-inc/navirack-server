package main

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// A dump shaped like mariadb-dump's output: header, two tables (one with a trigger), a view, routines, footer.
var sampleDump = "-- MariaDB dump 10.19\n" +
	"/*!40101 SET NAMES utf8mb4 */;\n" +
	"/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;\n" +
	"--\n-- Table structure for table `wp_options`\n--\n\n" +
	"DROP TABLE IF EXISTS `wp_options`;\nCREATE TABLE `wp_options` (id int);\n" +
	"--\n-- Dumping data for table `wp_options`\n--\n\n" +
	"INSERT INTO `wp_options` VALUES (1),(2);\n" +
	"--\n-- Table structure for table `wp_posts`\n--\n\n" +
	"DROP TABLE IF EXISTS `wp_posts`;\nCREATE TABLE `wp_posts` (id int);\n" +
	"--\n-- Dumping data for table `wp_posts`\n--\n\n" +
	"INSERT INTO `wp_posts` VALUES (" + strings.Repeat("9,", 300000) + "9);\n" +
	"DELIMITER ;;\nCREATE TRIGGER posts_t BEFORE INSERT ON wp_posts FOR EACH ROW SET @x=1 ;;\nDELIMITER ;\n" +
	"--\n-- Final view structure for view `v_recent`\n--\n\nCREATE VIEW v_recent AS SELECT 1;\n" +
	"--\n-- Dumping routines for database 'navirack_boutique'\n--\n\nCREATE PROCEDURE p() SELECT 1;\n" +
	"/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;\n" +
	"/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;\n" +
	"-- Dump completed\n"

func TestListDumpTables(t *testing.T) {
	ts, err := listDumpTables(strings.NewReader(sampleDump))
	if err != nil || strings.Join(ts, ",") != "wp_options,wp_posts" {
		t.Fatalf("%v %v", ts, err)
	}
}

func TestFilterDumpTablesKeepsOnlyChosenSections(t *testing.T) {
	var out bytes.Buffer
	if err := filterDumpTables(strings.NewReader(sampleDump), &out, []string{"wp_posts"}); err != nil {
		t.Fatal(err)
	}
	s := out.String()
	for _, want := range []string{"SET NAMES utf8mb4", "CREATE TABLE `wp_posts`", "CREATE TRIGGER posts_t", "SET TIME_ZONE=@OLD_TIME_ZONE", "SET SQL_MODE=@OLD_SQL_MODE"} {
		if !strings.Contains(s, want) {
			t.Fatalf("missing %q", want)
		}
	}
	for _, not := range []string{"wp_options", "CREATE VIEW", "CREATE PROCEDURE"} {
		if strings.Contains(s, not) {
			t.Fatalf("%q must be left out", not)
		}
	}
	if !strings.Contains(s, strings.Repeat("9,", 300000)) {
		t.Fatal("long INSERT line cut")
	}
}

func TestRestoreOptsValidation(t *testing.T) {
	for _, o := range []restoreOpts{{Scope: "weird"}, {Scope: "files", Tables: []string{"a"}}, {Scope: "database", Tables: []string{"a`; DROP"}}} {
		if _, err := o.normalized(); err == nil {
			t.Fatalf("%+v must be refused", o)
		}
	}
	if o, err := (restoreOpts{}).normalized(); err != nil || o.Scope != scopeAll {
		t.Fatal(o, err)
	}
}

// Real restic: files only leaves the database alone, database only leaves the files alone, some tables only.
func TestScopedRestoreWithRestic(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, fr, vol := newTestAgent(t)
	fr.sql["navirack_boutique"] = sampleDump
	snap, err := a.backup("boutique", "navirack_boutique", nil)
	if err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(vol, "index.php"), []byte("changed"), 0o644)

	// Database only: files untouched, whole dump imported.
	if err := a.restoreScoped("boutique", snap.SnapshotRef, "navirack_boutique", "navirack_boutique", "pw", nil, restoreOpts{Scope: "database"}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "index.php")); string(b) != "changed" {
		t.Fatal("a database restore must not touch the files")
	}
	if !strings.Contains(fr.imported["navirack_boutique"], "CREATE PROCEDURE") {
		t.Fatal("whole dump expected")
	}

	// Some tables: only their sections reach the database.
	fr.imported = nil
	if err := a.restoreScoped("boutique", snap.SnapshotRef, "navirack_boutique", "navirack_boutique", "pw", nil, restoreOpts{Scope: "database", Tables: []string{"wp_options"}}); err != nil {
		t.Fatal(err)
	}
	got := fr.imported["navirack_boutique"]
	if !strings.Contains(got, "INSERT INTO `wp_options`") || strings.Contains(got, "wp_posts") {
		t.Fatalf("only wp_options expected, got %d bytes", len(got))
	}
	// A table that is not in the backup: refused before anything is imported.
	fr.imported = nil
	if err := a.restoreScoped("boutique", snap.SnapshotRef, "navirack_boutique", "navirack_boutique", "pw", nil, restoreOpts{Scope: "database", Tables: []string{"wp_users"}}); err == nil || strings.Contains(fmt.Sprint(fr.imported), "wp_") {
		t.Fatalf("missing table must be refused before import: %v", err)
	}

	// Files only: database untouched.
	fr.imported = nil
	if err := a.restoreScoped("boutique", snap.SnapshotRef, "navirack_boutique", "navirack_boutique", "pw", nil, restoreOpts{Scope: "files"}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "index.php")); string(b) != "<?php echo 'v1';" {
		t.Fatalf("files not restored: %s", b)
	}
	if fr.imported != nil {
		t.Fatal("a files restore must not touch the database")
	}

	// Listing the tables of the backup.
	ts, err := a.snapshotTables(snap.SnapshotRef, nil)
	if err != nil || strings.Join(ts, ",") != "wp_options,wp_posts" {
		t.Fatalf("%v %v", ts, err)
	}
}
