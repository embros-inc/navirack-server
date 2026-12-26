package main

// Restore drills and repository integrity checks: a backup only counts once it has been restored.
//
// verifyBackup restores a snapshot into a scratch folder (never over the site), with restic's own check of every
// restored file against the repository (--verify), counts what came back, makes sure the database dump is complete
// (mariadb-dump writes "-- Dump completed" last) and loads it into a throw-away database to prove it imports, then
// compares the number of tables with the dump. A dump of the site's own PostgreSQL is read in full by pg_restore. Nothing of the site is touched; the scratch folder and the scratch
// database are removed whatever happens.
//
// checkRepository runs `restic check` on a destination, reading a part of the stored data (--read-data-subset) so
// that damaged or missing packs are found without downloading the whole repository each time.

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type verifyResult struct {
	Files      int64  `json:"files"`
	Bytes      int64  `json:"bytes"`
	DumpBytes  int64  `json:"dumpBytes"`
	DumpTables int    `json:"dumpTables"`
	Imported   bool   `json:"imported"`   // the dump was loaded into a scratch database
	Tables     int    `json:"tables"`     // tables found in that database after the import
	DurationMs int64  `json:"durationMs"` // whole drill
	Detail     string `json:"detail"`
}

var dumpCompleted = []byte("-- Dump completed")

// freeBytes is the space left for unprivileged writes on the file system of dir.
func freeBytes(dir string) (int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return 0, err
	}
	return int64(st.Bavail) * int64(st.Bsize), nil
}

// snapshotSize reads the size of a snapshot's content from restic's statistics (restore-size mode).
func (a *Agent) snapshotSize(tg *Target, ref string) (int64, error) {
	out, err := a.restic(tg, 10*time.Minute, "stats", "--json", "--mode", "restore-size", ref)
	if err != nil {
		return 0, err
	}
	m := regexp.MustCompile(`"total_size":\s*(\d+)`).FindSubmatch(out)
	if m == nil {
		return 0, errors.New("restic stats: no size")
	}
	return strconv.ParseInt(string(m[1]), 10, 64)
}

func (a *Agent) verifyBackup(slug, ref string, withDB bool, t *Target) (verifyResult, error) {
	start := time.Now()
	res := verifyResult{}
	if !regexpHex.MatchString(ref) {
		return res, errors.New("invalid snapshot reference")
	}
	tg, err := a.target(t)
	if err != nil {
		return res, err
	}
	snap, err := a.snapshot(tg, ref)
	if err != nil {
		return res, err
	}
	scratchRoot := filepath.Join(a.cfg.DataDir, "agent")
	if err := os.MkdirAll(scratchRoot, 0o700); err != nil {
		return res, err
	}
	// Room for the restored copy, plus a margin: a drill must never fill the server's disk.
	if size, err := a.snapshotSize(tg, ref); err == nil {
		if free, ferr := freeBytes(scratchRoot); ferr == nil && free < size+size/5+(512<<20) {
			return res, fmt.Errorf("not enough free disk for the drill: %d MB needed, %d MB free", (size+size/5)>>20, free>>20)
		}
	}
	tmp, err := os.MkdirTemp(scratchRoot, "verify-")
	if err != nil {
		return res, err
	}
	defer os.RemoveAll(tmp)
	if _, err := a.restic(tg, 6*time.Hour, "restore", ref, "--target", tmp, "--verify"); err != nil {
		return res, fmt.Errorf("restore failed: %w", err)
	}
	var dumpPath, pgPath string
	for _, p := range snap.Paths {
		full := filepath.Join(tmp, p)
		if strings.HasSuffix(p, "/db.sql") {
			dumpPath = full
			continue
		}
		if strings.HasSuffix(p, "/"+pgDumpName) {
			pgPath = full
			continue
		}
		if _, err := os.Lstat(full); err != nil {
			return res, errors.New("site files missing from the restored copy")
		}
		_ = filepath.WalkDir(full, func(_ string, d fs.DirEntry, err error) error {
			if err == nil && d.Type().IsRegular() {
				if info, ierr := d.Info(); ierr == nil {
					res.Files++
					res.Bytes += info.Size()
				}
			}
			return nil
		})
	}
	if dumpPath != "" {
		st, err := os.Stat(dumpPath)
		if err != nil {
			return res, errors.New("database dump missing from the restored copy")
		}
		res.DumpBytes = st.Size()
		f, err := os.Open(dumpPath)
		if err != nil {
			return res, err
		}
		if complete, err := dumpIsComplete(f); err != nil || !complete {
			f.Close()
			if err != nil {
				return res, err
			}
			return res, errors.New("database dump is incomplete (no end marker)")
		}
		tables, err := listDumpTables(f)
		f.Close()
		if err != nil {
			return res, err
		}
		res.DumpTables = len(tables)
		if withDB {
			n, err := a.importScratch(dumpPath)
			if err != nil {
				return res, fmt.Errorf("the dump does not import: %w", err)
			}
			res.Imported, res.Tables = true, n
			if n < len(tables) {
				return res, fmt.Errorf("%d table(s) after import, %d in the dump", n, len(tables))
			}
		}
	}
	if pgPath != "" {
		if err := a.checkPostgresDump(slug, pgPath); err != nil {
			return res, err
		}
		if st, err := os.Stat(pgPath); err == nil {
			res.DumpBytes += st.Size()
		}
	}
	res.DurationMs = time.Since(start).Milliseconds()
	res.Detail = fmt.Sprintf("%d fichier(s), %d Mo restaurés et vérifiés", res.Files, res.Bytes>>20)
	if pgPath != "" {
		res.Detail += " ; sauvegarde PostgreSQL lue en entier"
	}
	if res.Imported {
		res.Detail += fmt.Sprintf(" ; base importée (%d table(s))", res.Tables)
	}
	return res, nil
}

// checkPostgresDump has the site's own PostgreSQL read the whole dump, without writing anything to its database.
func (a *Agent) checkPostgresDump(slug, file string) error {
	st, err := os.Stat(file)
	if err != nil || st.Size() == 0 {
		return errors.New("PostgreSQL dump missing or empty in the restored copy")
	}
	has, err := a.hasPostgres(slug)
	if err != nil || !has {
		return err // the site no longer has this database: nothing here can read the dump
	}
	return a.withPostgres(slug, func(name string) error {
		f, err := os.Open(file)
		if err != nil {
			return err
		}
		defer f.Close()
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"exec", "-i", name, "pg_restore", "-f", "/dev/null"}, Stdin: f, Timeout: time.Hour}); err != nil {
			return fmt.Errorf("PostgreSQL dump unreadable: %w", err)
		}
		return nil
	})
}

// importScratch loads a dump into a throw-away database and returns how many tables it holds; the database is
// dropped afterwards in every case.
func (a *Agent) importScratch(dump string) (int, error) {
	b := make([]byte, 6)
	if _, err := rand.Read(b); err != nil {
		return 0, err
	}
	name := "navirack_verify_" + hex.EncodeToString(b)
	if err := a.mariadb(fmt.Sprintf("CREATE DATABASE `%s` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n", name), ""); err != nil {
		return 0, err
	}
	defer func() { _ = a.mariadb(fmt.Sprintf("DROP DATABASE IF EXISTS `%s`;\n", name), "") }()
	f, err := os.Open(dump)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	user, password, drop, err := a.scratchAccount(name)
	if err != nil {
		return 0, err
	}
	defer drop()
	if err := a.feed(sqlLimit, name, user, password, f); err != nil {
		return 0, err
	}
	out, err := a.must(Cmd{Name: "docker", Args: []string{"exec", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB, "mariadb", "-uroot", "-N", "-B", "-e",
		fmt.Sprintf("SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='%s' AND table_type='BASE TABLE'", name)}, Timeout: 2 * time.Minute})
	if err != nil {
		return 0, err
	}
	return strconv.Atoi(strings.TrimSpace(string(out)))
}

type repoCheck struct {
	OK         bool   `json:"ok"`
	Detail     string `json:"detail"`
	DurationMs int64  `json:"durationMs"`
}

// checkRepository checks the structure of a destination and reads `subset` percent of its data (1 to 100).
func (a *Agent) checkRepository(t *Target, subset int) (repoCheck, error) {
	start := time.Now()
	if subset < 1 || subset > 100 {
		return repoCheck{}, errors.New("subset must be between 1 and 100")
	}
	tg, err := a.target(t)
	if err != nil {
		return repoCheck{}, err
	}
	out, err := a.restic(tg, 12*time.Hour, "check", "--read-data-subset", strconv.Itoa(subset)+"%")
	d := time.Since(start).Milliseconds()
	if err != nil {
		msg := strings.TrimSpace(err.Error())
		if len(msg) > 2000 {
			msg = msg[len(msg)-2000:]
		}
		return repoCheck{OK: false, Detail: msg, DurationMs: d}, nil
	}
	_ = out
	return repoCheck{OK: true, Detail: fmt.Sprintf("Structure et %d %% des données vérifiées", subset), DurationMs: d}, nil
}
