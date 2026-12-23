package main

// Tables listed in a database dump, as mariadb-dump writes it for a backup: each table is a section that starts with
// a "-- Table structure for table `name`" comment.

import (
	"bufio"
	"errors"
	"io"
	"regexp"
	"sort"
)

var (
	sectionTable   = regexp.MustCompile("^-- (?:Table structure|Dumping data) for table `([^`]+)`")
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
