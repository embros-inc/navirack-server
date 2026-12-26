package main

// Restore drill against a real Docker, a real MariaDB and a real restic repository (phase 3 exit criterion:
// "partial and full restore, identical data"). Runs with NAVIRACK_DOCKER_IT=1, and in CI (CI=true) when Docker
// answers, so that every pull request goes through it.
//
// A site is filled with files of every kind (text, binary, nested, empty directory, symlink, modes) and a database
// with tables, NULLs, UTF-8, binary data, a view, a trigger and a procedure. After a backup the site is damaged, then:
//   - files only: the files are back byte for byte, the database keeps its damage;
//   - one table: that table is back, the others keep their damage;
//   - everything: files and database are identical to the moment of the backup, tables created since included.

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

const drillDB = "navirack_drill"

func dockerOut(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

func drillSQL(t *testing.T, ctr, pw, sql string) string {
	t.Helper()
	cmd := exec.Command("docker", "exec", "-i", "-e", "MYSQL_PWD="+pw, ctr, "mariadb", "-uroot", "--default-character-set=utf8mb4", "-N", "-B", drillDB)
	cmd.Stdin = strings.NewReader(sql)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("sql: %v\n%s\n%s", err, out, sql)
	}
	return strings.TrimSpace(string(out))
}

// filesPrint: every entry of the volume with its kind, mode and content hash (or link target).
func filesPrint(t *testing.T, root string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || p == root {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		fi, err := os.Lstat(p)
		if err != nil {
			return err
		}
		switch {
		case fi.Mode()&os.ModeSymlink != 0:
			l, _ := os.Readlink(p)
			out[rel] = "link:" + l
		case fi.IsDir():
			out[rel] = fmt.Sprintf("dir:%o", fi.Mode().Perm())
		default:
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			h := sha256.Sum256(b)
			out[rel] = fmt.Sprintf("file:%o:%s", fi.Mode().Perm(), hex.EncodeToString(h[:]))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// dbPrint: table list, row count and checksum of each table, definitions of the view, trigger and procedure.
func dbPrint(t *testing.T, ctr, pw string) map[string]string {
	t.Helper()
	out := map[string]string{}
	tables := strings.Fields(drillSQL(t, ctr, pw, "SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE() AND table_type='BASE TABLE' ORDER BY 1;"))
	out["tables"] = strings.Join(tables, ",")
	for _, tb := range tables {
		out["rows:"+tb] = drillSQL(t, ctr, pw, fmt.Sprintf("SELECT COUNT(*) FROM `%s`;", tb))
		out["sum:"+tb] = drillSQL(t, ctr, pw, fmt.Sprintf("CHECKSUM TABLE `%s` EXTENDED;", tb))
	}
	out["views"] = drillSQL(t, ctr, pw, "SELECT table_name, view_definition FROM information_schema.views WHERE table_schema=DATABASE() ORDER BY 1;")
	out["triggers"] = drillSQL(t, ctr, pw, "SELECT trigger_name, action_statement FROM information_schema.triggers WHERE trigger_schema=DATABASE() ORDER BY 1;")
	out["routines"] = drillSQL(t, ctr, pw, "SELECT routine_name, routine_definition FROM information_schema.routines WHERE routine_schema=DATABASE() ORDER BY 1;")
	return out
}

func diffPrints(a, b map[string]string) []string {
	var d []string
	for k, v := range a {
		if b[k] != v {
			d = append(d, k)
		}
	}
	for k := range b {
		if _, ok := a[k]; !ok {
			d = append(d, k)
		}
	}
	sort.Strings(d)
	return d
}

func TestRestoreDrillDocker(t *testing.T) {
	inCI := os.Getenv("CI") == "true" && exec.Command("docker", "info").Run() == nil
	if os.Getenv("NAVIRACK_DOCKER_IT") != "1" && !inCI {
		t.Skip("set NAVIRACK_DOCKER_IT=1 (needs Docker, restic and the mariadb image)")
	}
	if _, err := exec.LookPath("restic"); err != nil {
		t.Fatal("restic not installed")
	}
	image := os.Getenv("NAVIRACK_MARIADB_IMAGE")
	if image == "" {
		image = "mariadb:11.4"
	}
	suffix := fmt.Sprintf("%d", time.Now().UnixNano()%1_000_000)
	ctr, volName, pw := "navirack-drill-db-"+suffix, "navirack_vol_drill"+suffix, "drill-root-pw"
	slug := "drill" + suffix
	dockerOut(t, "run", "-d", "--name", ctr, "-e", "MARIADB_ROOT_PASSWORD="+pw, "-e", "MARIADB_DATABASE="+drillDB, image)
	t.Cleanup(func() { exec.Command("docker", "rm", "-f", ctr).Run() })
	ready := false
	for i := 0; i < 90 && !ready; i++ {
		ready = exec.Command("docker", "exec", "-e", "MYSQL_PWD="+pw, ctr, "mariadb", "-uroot", drillDB, "-e", "SELECT 1").Run() == nil
		if !ready {
			time.Sleep(time.Second)
		}
	}
	if !ready {
		t.Fatal("MariaDB did not start")
	}

	// Site files.
	// The site's files live in a folder of the test: Docker's own volume folder is root-only (CI runs unprivileged).
	// Everything else is real: MariaDB in Docker, mariadb-dump, restic, the agent's restore.
	vol := t.TempDir()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(vol, "wp-content", "uploads", "2026", "12"), 0o755))
	must(os.MkdirAll(filepath.Join(vol, "cache", "empty"), 0o700))
	must(os.WriteFile(filepath.Join(vol, "index.php"), []byte("<?php echo 'Akwaba — été';\n"), 0o644))
	must(os.WriteFile(filepath.Join(vol, "wp-config.php"), []byte("<?php define('DB_NAME','x');\n"), 0o600))
	must(os.WriteFile(filepath.Join(vol, "run.sh"), []byte("#!/bin/sh\necho ok\n"), 0o755))
	blob := make([]byte, 3<<20)
	rand.Read(blob)
	must(os.WriteFile(filepath.Join(vol, "wp-content", "uploads", "2026", "12", "photo.jpg"), blob, 0o644))
	must(os.Symlink("index.php", filepath.Join(vol, "home.php")))
	for i := 0; i < 200; i++ {
		must(os.WriteFile(filepath.Join(vol, "wp-content", fmt.Sprintf("f%03d.txt", i)), []byte(strings.Repeat(fmt.Sprintf("ligne %d\n", i), i+1)), 0o644))
	}

	// Database.
	drillSQL(t, ctr, pw, `
CREATE USER 'drill_site'@'%' IDENTIFIED BY 'site-pw'; GRANT ALL PRIVILEGES ON navirack_drill.* TO 'drill_site'@'%';
CREATE TABLE posts (id INT PRIMARY KEY AUTO_INCREMENT, title VARCHAR(200) CHARACTER SET utf8mb4, body MEDIUMTEXT, data BLOB, note VARCHAR(20) NULL, at DATETIME(6)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE options (name VARCHAR(64) PRIMARY KEY, value TEXT) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE audit (id INT PRIMARY KEY AUTO_INCREMENT, post_id INT, at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TRIGGER posts_ai AFTER INSERT ON posts FOR EACH ROW INSERT INTO audit (post_id, at) VALUES (NEW.id, '2026-12-19 10:00:00');
CREATE VIEW recent AS SELECT id, title FROM posts WHERE id > 4000;
CREATE PROCEDURE count_posts() SELECT COUNT(*) FROM posts;
INSERT INTO options VALUES ('siteurl','https://boutique.ci'), ('blogname','Boutique d''Abidjan 🌍'), ('empty', ''), ('nothing', NULL);
SET SESSION max_recursive_iterations = 100000;
INSERT INTO posts (title, body, data, note, at)
  WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n < 5000)
  SELECT CONCAT('Article ', n, ' — Côte d''Ivoire 🚢'), REPEAT(CONCAT('texte ', n, ' '), 50), UNHEX(SHA2(n, 256)), IF(n % 7 = 0, NULL, 'note'), '2026-12-19 08:30:00.123456' FROM s;
`)
	origFiles, origDB := filesPrint(t, vol), dbPrint(t, ctr, pw)
	if origDB["rows:posts"] != "5000" || origDB["rows:audit"] != "5000" {
		t.Fatalf("seed: %v", origDB)
	}

	a := &Agent{cfg: &Config{Token: strings.Repeat("x", 32), DataDir: t.TempDir(), VolumePattern: "navirack_vol_{slug}",
		MariaDB: ctr, MariaDBRootPW: pw, DefaultRepoPW: "drill-repo-pw", SiteUID: os.Getuid()}, run: volumeRunner{volName, vol}}
	snap, err := a.backup(slug, drillDB, nil)
	if err != nil {
		t.Fatal(err)
	}

	damage := func() {
		must(os.WriteFile(filepath.Join(vol, "index.php"), []byte("<?php echo 'hacked';"), 0o644))
		must(os.Remove(filepath.Join(vol, "wp-content", "uploads", "2026", "12", "photo.jpg")))
		must(os.WriteFile(filepath.Join(vol, "shell.php"), []byte("<?php system($_GET['c']);"), 0o644))
		must(os.Chmod(filepath.Join(vol, "run.sh"), 0o644))
		drillSQL(t, ctr, pw, `DELETE FROM posts WHERE id % 3 = 0; UPDATE options SET value='https://evil.example' WHERE name='siteurl';
DROP VIEW IF EXISTS recent; CREATE TABLE IF NOT EXISTS added_after (id INT); INSERT INTO added_after VALUES (1);`)
	}
	damage()
	damagedFiles, damagedDB := filesPrint(t, vol), dbPrint(t, ctr, pw)
	if len(diffPrints(origFiles, damagedFiles)) == 0 || len(diffPrints(origDB, damagedDB)) == 0 {
		t.Fatal("the damage did not change anything")
	}

	// 1. Files only.
	must(a.restoreScoped(slug, snap.SnapshotRef, drillDB, drillDB, "pw", nil, restoreOpts{Scope: "files"}))
	if d := diffPrints(origFiles, filesPrint(t, vol)); len(d) > 0 {
		t.Fatalf("files only: files differ from the backup: %v", d)
	}
	if d := diffPrints(damagedDB, dbPrint(t, ctr, pw)); len(d) > 0 {
		t.Fatalf("files only: the database must not change: %v", d)
	}

	// 2. One table.
	must(a.restoreScoped(slug, snap.SnapshotRef, drillDB, drillDB, "pw", nil, restoreOpts{Scope: "database", Tables: []string{"options"}}))
	now := dbPrint(t, ctr, pw)
	if now["sum:options"] != origDB["sum:options"] {
		t.Fatalf("one table: options not restored: %s vs %s", now["sum:options"], origDB["sum:options"])
	}
	if now["sum:posts"] != damagedDB["sum:posts"] || now["rows:posts"] != damagedDB["rows:posts"] {
		t.Fatal("one table: posts must keep its state")
	}

	// 3. Everything, after a new damage.
	damage()
	must(a.restoreScoped(slug, snap.SnapshotRef, drillDB, drillDB, "pw", nil, restoreOpts{Scope: "all"}))
	if d := diffPrints(origFiles, filesPrint(t, vol)); len(d) > 0 {
		t.Fatalf("full restore: files differ: %v", d)
	}
	if d := diffPrints(origDB, dbPrint(t, ctr, pw)); len(d) > 0 {
		got := dbPrint(t, ctr, pw)
		for _, k := range d {
			t.Logf("%s: backup=%q now=%q", k, origDB[k], got[k])
		}
		t.Fatalf("full restore: database differs: %v", d)
	}
	// The site keeps its access: its user still reads the restored database.
	if out, err := exec.Command("docker", "exec", "-e", "MYSQL_PWD=site-pw", ctr, "mariadb", "-udrill_site", "-N", "-B", drillDB, "-e", "SELECT COUNT(*) FROM posts").CombinedOutput(); err != nil || strings.TrimSpace(string(out)) != "5000" {
		t.Fatalf("the site user lost its access after the full restore: %v %s", err, out)
	}
	t.Logf("drill: %d entries and %d tables identical after partial and full restores (snapshot %s, %d bytes added)",
		len(origFiles), len(strings.Split(origDB["tables"], ",")), snap.SnapshotRef[:8], snap.AddedBytes)
}

// volumeRunner runs every command for real, except the lookup of the site's volume, answered with the test folder.
type volumeRunner struct{ name, path string }

func (v volumeRunner) Run(c Cmd) (Result, error) {
	if c.Name == "docker" && len(c.Args) >= 2 && c.Args[0] == "volume" && c.Args[1] == "inspect" && c.Args[len(c.Args)-1] == v.name {
		return Result{Stdout: []byte(v.path + "\n")}, nil
	}
	return execRunner{}.Run(c)
}
