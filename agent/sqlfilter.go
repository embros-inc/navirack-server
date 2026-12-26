package main

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"regexp"
	"strings"
)

// The regular expressions below only see whole statements, from their first word.
const (
	sqlName    = "(?:`(?:[^`]|``)*`|[\\w$-]+)"
	sqlAccount = "(?:`(?:[^`]|``)*`|'[^'\\\\]*'|\"[^\"\\\\]*\"|[\\w.%$-]+)"
	sqlOpen    = `(?:/\*M?!\d+\s*)?` // a statement kept for the servers from a given version on
)

var (
	// Statements about the server the dump comes from: its databases, its settings, its replication.
	sqlForeign = regexp.MustCompile(`(?is)^` + sqlOpen + `(?:(?:CREATE|DROP)\s+(?:DATABASE|SCHEMA)\b|SET\s+(?:GLOBAL\s|@@GLOBAL\.|(?:@@SESSION\.|SESSION\s+)?SQL_LOG_BIN\b|@MYSQLDUMP_TEMP_LOG_BIN\b))`)
	sqlUse     = regexp.MustCompile(`(?is)^USE\s+(` + sqlName + `)\s*\W*$`)
	sqlAlterDB = regexp.MustCompile(`(?is)^(` + sqlOpen + `ALTER\s+(?:DATABASE|SCHEMA)\s+)` + sqlName + `(\s+(?:DEFAULT\s+)?(?:CHARACTER|CHARSET|COLLATE)\b)`)
	// The account that owns a view, a trigger, a routine or an event: the one that runs the import, always.
	sqlDefiner = regexp.MustCompile(`(?is)^((?:/\*M?!\d+\s+CREATE\s*\*/\s*/\*M?!\d+\s+|` + sqlOpen + `CREATE\s+(?:OR\s+REPLACE\s+)?(?:ALGORITHM\s*=\s*\w+\s*(?:\*/\s*/\*M?!\d+\s+)?)?))DEFINER\s*=\s*(?:CURRENT_USER(?:\s*\(\s*\))?|` + sqlAccount + `(?:\s*@\s*` + sqlAccount + `)?)`)
	sqlMode    = regexp.MustCompile(`(?is)^` + sqlOpen + `SET\b.*\bSQL_MODE\b`)
	sqlDelim   = regexp.MustCompile(`(?i)^DELIMITER\s+(\S+)\s*$`)
)

var errManyDatabases = errors.New("this file holds several databases: export only the one of this site")

// sqlHeld is how much of a statement is kept to look at its beginning; the rest of a longer one goes straight through.
const sqlHeld = 64 << 10

// sqlFilter rewrites a dump as it goes through, statement by statement. It follows the texts, the comments and the
// delimiters: only the beginning of a statement is ever changed, never a text nor the body of a routine.
type sqlFilter struct {
	src     *bufio.Reader
	out     []byte
	done    []byte // buffer of out, used again
	err     error
	refused error
	started bool

	held    []byte // the current statement, while it is short
	holding bool
	delim   []byte
	matched int // bytes of the delimiter just seen
	used    string

	// Where the last byte stood: 0, a quote ('"`), '-' (comment up to the end of the line), '*' (comment up to */).
	in          byte
	maybe       bool
	escaped     bool
	raw         bool // NO_BACKSLASH_ESCAPES
	prev, prev2 byte
}

func newSQLFilter(r io.Reader) *sqlFilter {
	return &sqlFilter{src: bufio.NewReaderSize(r, 128<<10), holding: true, delim: []byte(";")}
}

func (f *sqlFilter) Read(p []byte) (int, error) {
	for len(f.out) == 0 {
		if f.err != nil {
			return 0, f.err
		}
		if !f.started {
			f.started = true
			if bom, _ := f.src.Peek(3); string(bom) == "\xef\xbb\xbf" {
				_, _ = f.src.Discard(3)
			}
		}
		f.done = f.done[:0]
		if _, err := f.src.Peek(1); err != nil {
			f.err = err
			f.finish(false)
		} else {
			part, _ := f.src.Peek(f.src.Buffered())
			f.take(part)
			_, _ = f.src.Discard(len(part))
		}
		if f.refused != nil {
			f.err = f.refused
			return 0, f.err
		}
		f.out = f.done
	}
	n := copy(p, f.out)
	f.out = f.out[n:]
	return n, nil
}

// take goes through some bytes, and passes them on or keeps them.
func (f *sqlFilter) take(part []byte) {
	from := 0
	flush := func(to int) {
		if f.holding {
			f.held = append(f.held, part[from:to]...)
		} else {
			f.done = append(f.done, part[from:to]...)
		}
		from = to
	}
	for i, c := range part {
		if f.follow(c) {
			flush(i + 1)
			if f.holding && isDelimiterLine(f.held) {
				continue // the delimiter it sets may well hold the current one
			}
			f.finish(true)
		} else if c == '\n' && f.holding && f.in == 0 && i+1-from+len(f.held) < sqlHeld {
			flush(i + 1)
			if leading(f.held) == len(f.held) { // blanks and whole comments: nothing to keep
				f.finish(true)
				continue
			}
			if !isDelimiterLine(f.held) {
				continue
			}
			if m := sqlDelim.FindSubmatch(f.held[leading(f.held):]); m != nil {
				f.finish(true)
				f.delim = bytes.Clone(m[1])
			}
		} else if f.holding && i+1-from+len(f.held) >= sqlHeld {
			flush(i + 1)
			f.finish(false)
			f.holding = false // until the end of this statement
		}
	}
	flush(len(part))
}

func isDelimiterLine(held []byte) bool {
	s := held[leading(held):]
	return len(s) > 9 && strings.EqualFold(string(s[:9]), "delimiter") && (s[9] == ' ' || s[9] == '\t')
}

// finish passes on what was kept, rewritten if need be. whole: up to the end of the statement.
func (f *sqlFilter) finish(whole bool) {
	if f.holding {
		start := leading(f.held)
		f.done = append(f.done, f.held[:start]...)
		f.done = append(f.done, f.rewrite(f.held[start:], whole)...)
		f.held = f.held[:0]
	}
	f.holding, f.matched = true, 0
}

func (f *sqlFilter) rewrite(s []byte, whole bool) []byte {
	if len(s) == 0 {
		return s
	}
	switch s[0] {
	case '/', 'A', 'a', 'C', 'c', 'D', 'd', 'S', 's', 'U', 'u':
	default:
		return s
	}
	if whole {
		if m := sqlUse.FindSubmatch(s); m != nil {
			name := strings.Trim(string(m[1]), "`")
			if f.used != "" && f.used != name {
				f.refused = errManyDatabases
			}
			f.used = name
			return blank(s)
		}
		if sqlForeign.Match(s) {
			return blank(s)
		}
		if sqlMode.Match(s) {
			f.raw = bytes.Contains(bytes.ToUpper(s), []byte("NO_BACKSLASH_ESCAPES"))
		}
	}
	if m := sqlAlterDB.FindSubmatchIndex(s); m != nil {
		return append(bytes.Clone(s[:m[3]]), s[m[4]:]...)
	}
	if m := sqlDefiner.FindSubmatchIndex(s); m != nil {
		return append(bytes.Clone(s[:m[3]]), s[m[1]:]...)
	}
	return s
}

// blank takes a statement out, and keeps its line breaks: the line numbers of the errors stay those of the file.
func blank(s []byte) []byte { return bytes.Repeat([]byte("\n"), bytes.Count(s, []byte("\n"))) }

// leading is the length of the blanks and comments before a statement.
func leading(s []byte) int {
	i := 0
	for i < len(s) {
		switch rest := s[i:]; {
		case s[i] <= ' ':
			i++
		case s[i] == '#', bytes.HasPrefix(rest, []byte("--")) && (len(rest) == 2 || rest[2] <= ' '):
			n := bytes.IndexByte(rest, '\n')
			if n < 0 {
				return len(s)
			}
			i += n + 1
		case bytes.HasPrefix(rest, []byte("/*")) && !bytes.HasPrefix(rest, []byte("/*!")) && !bytes.HasPrefix(rest, []byte("/*M!")):
			n := bytes.Index(rest[2:], []byte("*/"))
			if n < 0 {
				return len(s)
			}
			i += n + 4
		default:
			return i
		}
	}
	return i
}

// follow keeps track of what a byte opens and closes, and says whether it ends a statement.
func (f *sqlFilter) follow(c byte) (end bool) {
	p, p2 := f.prev, f.prev2
	f.prev2, f.prev = p, c
	switch f.in {
	case 0:
		switch {
		case p2 == '/' && p == '*' && c != '!':
			f.in, f.maybe, f.matched = '*', c == 'M', 0
			return false
		case p2 == '-' && p == '-' && c <= ' ':
			if c != '\n' {
				f.in, f.matched = '-', 0
			}
			return false
		case c == '\'' || c == '"' || c == '`':
			f.in, f.escaped, f.matched = c, false, 0
			return false
		case c == '#':
			f.in, f.matched = '-', 0
			return false
		}
		if c == f.delim[f.matched] {
			f.matched++
		} else if c == f.delim[0] {
			f.matched = 1
		} else {
			f.matched = 0
		}
		if f.matched == len(f.delim) {
			f.matched, f.prev, f.prev2 = 0, 0, 0
			return true
		}
	case '-':
		if c == '\n' {
			f.in = 0
		}
	case '*':
		if f.maybe && p == 'M' && c == '!' {
			f.in = 0 // M!: statements for MariaDB, not a comment
		}
		f.maybe = false
		if p == '*' && c == '/' {
			f.in, f.prev = 0, 0 // this slash opens nothing
		}
	default:
		if f.escaped {
			f.escaped = false
		} else if c == '\\' && f.in != '`' && !f.raw {
			f.escaped = true
		} else if c == f.in {
			f.in = 0 // a doubled quote closes, then opens again
		}
	}
	return false
}
