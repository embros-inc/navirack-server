package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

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

// Real restic: a drill restores aside (the site is not touched), counts the files, checks the dump's end marker,
// imports it into a scratch database that is dropped afterwards; a truncated dump fails the drill.
func TestVerifyBackupWithRestic(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, fr, vol := newTestAgent(t)
	fr.sql["navirack_boutique"] = sampleDump
	var created, dropped string
	fr.docker = func(c Cmd) (Result, bool) {
		args := strings.Join(c.Args, " ")
		if strings.Contains(args, "information_schema.tables") {
			return Result{Stdout: []byte("2\n")}, true
		}
		if c.Stdin != nil && contains(c.Args, "mariadb") && !contains(c.Args, "mariadb-dump") {
			b := make([]byte, 256)
			n, _ := c.Stdin.Read(b)
			s := string(b[:n])
			if strings.HasPrefix(s, "CREATE DATABASE `navirack_verify_") {
				created = strings.Fields(s)[2]
				return Result{}, true
			}
			if strings.HasPrefix(s, "DROP DATABASE IF EXISTS `navirack_verify_") {
				dropped = strings.TrimSuffix(strings.Fields(s)[4], ";")
				return Result{}, true
			}
			// import: rest of the stream read by nobody, fine for the fake
			return Result{}, true
		}
		return Result{}, false
	}
	snap, err := a.backup("boutique", "navirack_boutique", nil)
	if err != nil {
		t.Fatal(err)
	}
	if snap.AddedBytes <= 0 {
		t.Fatalf("first backup must report added data: %+v", snap)
	}
	again, err := a.backup("boutique", "navirack_boutique", nil)
	if err != nil {
		t.Fatal(err)
	}
	if again.AddedBytes >= snap.AddedBytes {
		t.Fatalf("an unchanged site must add (almost) nothing: first %d, second %d", snap.AddedBytes, again.AddedBytes)
	}
	os.WriteFile(filepath.Join(vol, "index.php"), []byte("live"), 0o644)
	r, err := a.verifyBackup("boutique", snap.SnapshotRef, true, nil)
	if err != nil {
		t.Fatal(err)
	}
	if r.Files < 2 || r.DumpTables != 2 || !r.Imported || r.Tables != 2 {
		t.Fatalf("%+v", r)
	}
	if created == "" || created != dropped {
		t.Fatalf("scratch database must be dropped: created %q dropped %q", created, dropped)
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "index.php")); string(b) != "live" {
		t.Fatal("a drill must never touch the site")
	}
	if left, _ := filepath.Glob(filepath.Join(a.cfg.DataDir, "agent", "verify-*")); len(left) != 0 {
		t.Fatalf("scratch folder left: %v", left)
	}

	// A dump cut short (no end marker) fails.
	fr.sql["navirack_boutique"] = strings.Split(sampleDump, "/*!40103 SET TIME_ZONE")[0]
	bad, err := a.backup("boutique", "navirack_boutique", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.verifyBackup("boutique", bad.SnapshotRef, true, nil); err == nil || !strings.Contains(err.Error(), "incomplete") {
		t.Fatalf("truncated dump must fail: %v", err)
	}

	// Repository check.
	c, err := a.checkRepository(nil, 10)
	if err != nil || !c.OK {
		t.Fatalf("%+v %v", c, err)
	}
	if _, err := a.checkRepository(nil, 0); err == nil {
		t.Fatal("subset 0 must be refused")
	}
}

// restic before data_added_packed existed (Debian 12: 0.14) still says how much the backup added.
func TestParseSummaryOfOlderRestic(t *testing.T) {
	for _, c := range []struct {
		line string
		want int64
	}{
		{`{"message_type":"summary","data_added":600352,"total_bytes_processed":600000,"snapshot_id":"8a7e9eca"}`, 600352},
		{`{"message_type":"summary","data_added":600352,"data_added_packed":1200,"total_bytes_processed":600000,"snapshot_id":"8a7e9eca"}`, 1200},
		{`{"message_type":"summary","data_added":0,"data_added_packed":0,"total_bytes_processed":600000,"snapshot_id":"8a7e9eca"}`, 0},
	} {
		r, err := parseSummary([]byte(c.line + "\n"))
		if err != nil || r.AddedBytes != c.want {
			t.Fatalf("%s: got %+v, %v", c.line, r, err)
		}
	}
}

// Rebuilding a lost server: the site has no volume yet, it is created by the restore (only when asked to).
func TestRoomForARestore(t *testing.T) {
	dir := t.TempDir()
	free, err := freeBytes(dir)
	if err != nil || free < 2<<30 {
		t.Skip("free disk unknown or too small here")
	}
	if err := roomFor(10<<20, 10<<20, dir, dir); err != nil {
		t.Fatal(err)
	}
	// Copied aside then put in place: a site of 70 % of the free disk fits only where the same size is replaced.
	if err := roomFor(free/10*7, free/10*7, dir, dir); err != nil {
		t.Fatal(err)
	}
	if err := roomFor(free/10*7, 0, dir, dir); err == nil || !strings.Contains(err.Error(), "not enough free disk to restore") {
		t.Fatalf("accepted: %v", err)
	}
}

func TestRestoreCreatesTheMissingVolume(t *testing.T) {
	if _, err := exec.LookPath("restic"); err != nil {
		t.Skip("restic not installed")
	}
	a, fr, vol := newTestAgent(t)
	if os.Getuid() == 0 {
		_ = os.Chown(vol, 33, 33)
	}
	_ = os.Chmod(vol, 0o777|os.ModeSticky)
	before, _ := os.Stat(vol)
	snap, err := a.backup("boutique", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	delete(fr.volume, "navirack_vol_boutique")
	fresh := t.TempDir()
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "volume" && c.Args[1] == "create" {
			fr.volume[c.Args[len(c.Args)-1]] = fresh
			return Result{}, true
		}
		return Result{}, false
	}
	if err := a.restore("boutique", snap.SnapshotRef, "", "", "", false, nil); err == nil {
		t.Fatal("a plain restore must not create a site")
	}
	if err := a.restore("boutique", snap.SnapshotRef, "", "", "", true, nil); err != nil {
		t.Fatal(err)
	}
	want, _ := os.ReadFile(filepath.Join(vol, "index.php"))
	if got, _ := os.ReadFile(filepath.Join(fresh, "index.php")); len(got) == 0 || string(got) != string(want) {
		t.Fatalf("files not restored: %q", got)
	}
	after, _ := os.Stat(fresh)
	wantUID, _ := ownerOf(before)
	if gotUID, _ := ownerOf(after); gotUID != wantUID || after.Mode() != before.Mode() {
		t.Fatalf("the site's folder came back as uid %d %s, it was uid %d %s", gotUID, after.Mode(), wantUID, before.Mode())
	}
}
