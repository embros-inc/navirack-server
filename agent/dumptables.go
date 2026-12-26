package main

// Tables of a database dump kept in a backup: listing them, and restoring only some of them.
//
// The dump is the one mariadb-dump writes for a backup (see backup and dumpToFile): each table is a section that
// starts with a "-- Table structure for table `name`" comment, then "-- Dumping data for table `name`" (its rows and
// triggers). Restoring some tables keeps the dump's header and footer (character set, modes, time zone) and the
// sections of those tables only; views, routines and events are left as they are in the live database.

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"
)

var tableRe = regexp.MustCompile(`^[A-Za-z0-9_$]{1,64}$`)

var (
	sectionTable   = regexp.MustCompile("^-- (?:Table structure|Dumping data) for table `([^`]+)`")
	sectionView    = regexp.MustCompile("^-- (?:Temporary table structure|Temporary view structure|Final view structure) for view `([^`]+)`")
	sectionOther   = regexp.MustCompile(`^-- Dumping (?:routines|events) for database`)
	sectionFooter  = []byte("/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */")
	maxDumpTables  = 5000
	errDumpTooWide = errors.New("too many tables in this dump")
)

// readLine reads one line, however long (rows of an extended INSERT), with its end of line.
func readLine(r *bufio.Reader) ([]byte, error) {
	line, err := r.ReadBytes('\n')
	if err == io.EOF && len(line) > 0 {
		return line, nil
	}
	return line, err
}

// listDumpTables returns the tables of a dump, sorted, each once.
func listDumpTables(r io.Reader) ([]string, error) {
	br := bufio.NewReaderSize(r, 1<<20)
	seen := map[string]bool{}
	for {
		line, err := readLine(br)
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		if len(line) < 3 || line[0] != '-' || line[1] != '-' {
			continue
		}
		if m := sectionTable.FindSubmatch(line); m != nil {
			seen[string(m[1])] = true
			if len(seen) > maxDumpTables {
				return nil, errDumpTooWide
			}
		}
	}
	out := make([]string, 0, len(seen))
	for t := range seen {
		out = append(out, t)
	}
	sort.Strings(out)
	return out, nil
}

// filterDumpTables copies to w the header, the footer and the sections of the given tables only.
func filterDumpTables(r io.Reader, w io.Writer, tables []string) error {
	want := map[string]bool{}
	for _, t := range tables {
		want[t] = true
	}
	br := bufio.NewReaderSize(r, 1<<20)
	bw := bufio.NewWriterSize(w, 1<<20)
	keep, footer := true, false
	for {
		line, err := readLine(br)
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		if !footer && len(line) > 3 && line[0] == '-' && line[1] == '-' {
			if m := sectionTable.FindSubmatch(line); m != nil {
				keep = want[string(m[1])]
			} else if m := sectionView.FindSubmatch(line); m != nil {
				keep = false
			} else if sectionOther.Match(line) {
				keep = false
			}
		}
		if !footer && bytes.HasPrefix(line, sectionFooter) {
			footer, keep = true, true
		}
		if keep {
			if _, err := bw.Write(line); err != nil {
				return err
			}
		}
	}
	return bw.Flush()
}

// checkDumpTables makes sure every requested table is in the dump, before anything is imported.
func checkDumpTables(r io.Reader, tables []string) error {
	have, err := listDumpTables(r)
	if err != nil {
		return err
	}
	set := map[string]bool{}
	for _, t := range have {
		set[t] = true
	}
	var missing []string
	for _, t := range tables {
		if !set[t] {
			missing = append(missing, t)
		}
	}
	if len(missing) > 0 {
		return fmt.Errorf("not in this backup: %s", strings.Join(missing, ", "))
	}
	return nil
}

// snapshotTables lists the database tables kept in a snapshot. The dump is streamed from the backup
// (restic dump), never written to disk.
func (a *Agent) snapshotTables(ref string, t *Target) ([]string, error) {
	if !regexpHex.MatchString(ref) {
		return nil, errors.New("invalid snapshot reference")
	}
	tg, err := a.target(t)
	if err != nil {
		return nil, err
	}
	snap, err := a.snapshot(tg, ref)
	if err != nil {
		return nil, err
	}
	dump := ""
	for _, p := range snap.Paths {
		if strings.HasSuffix(p, "/db.sql") {
			dump = p
		}
	}
	if dump == "" {
		return []string{}, nil
	}
	pr, pw := io.Pipe()
	type result struct {
		tables []string
		err    error
	}
	done := make(chan result, 1)
	go func() {
		ts, err := listDumpTables(pr)
		_, _ = io.Copy(io.Discard, pr) // let restic finish writing
		done <- result{ts, err}
	}()
	_, err = a.must(Cmd{Name: "restic", Args: []string{"dump", ref, dump}, Env: a.resticEnv(tg), Stdout: pw, Timeout: 30 * time.Minute, OwnScope: true})
	pw.CloseWithError(err)
	res := <-done
	if err != nil {
		return nil, err
	}
	return res.tables, res.err
}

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
