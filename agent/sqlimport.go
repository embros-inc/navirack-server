package main

// SQL files given by people (a dump sent through the panel, the one found in a site archive) run with the site's own
// database account: the server itself keeps them inside that site's database. A dump often carries lines that only make
// sense on the machine it comes from (another database's name, another account's name): sqlFilter takes them out.

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"
)

// clientFlags: the file holds SQL and nothing else, the client's own commands stay off (loose: older clients lack that option).
var clientFlags = []string{"--binary-mode", "--loose-sandbox", "--local-infile=0"}

// importAs feeds SQL (plain or gzip) into a database with the account of its site.
func (a *Agent) importAs(dbName, user, password string, r io.Reader) error {
	if !identRe.MatchString(dbName) || !identRe.MatchString(user) || password == "" {
		return errors.New("database account missing: update the panel, then try again")
	}
	return a.feed(dbName, user, password, "", r)
}

// importStream does the same as the administrator of the databases, for the dumps the agent made itself (restore, copy
// between environments, restore test). What it creates belongs to the site's account, never to the administrator.
func (a *Agent) importStream(dbName string, r io.Reader) error {
	if !identRe.MatchString(dbName) {
		return errors.New("invalid database name")
	}
	owner, err := a.databaseOwner(dbName)
	if err != nil {
		return err
	}
	return a.feed(dbName, "root", a.cfg.MariaDBRootPW, fmt.Sprintf("DEFINER=`%s`@`%%`", owner), r)
}

// databaseOwner is the account a database was created for; "navirack_nobody" (it does not exist) for a scratch database.
func (a *Agent) databaseOwner(dbName string) (string, error) {
	out, err := a.must(Cmd{Name: "docker", Args: []string{"exec", "-i", "-e", "MYSQL_PWD=" + a.cfg.MariaDBRootPW, a.cfg.MariaDB, "mariadb", "-uroot", "-N", "-B"},
		Stdin: strings.NewReader(fmt.Sprintf("SELECT User FROM mysql.db WHERE Db=%s AND Host='%%' LIMIT 1;\n", sqlString(dbName))), Timeout: time.Minute})
	if err != nil {
		return "", err
	}
	if u := strings.TrimSpace(string(out)); identRe.MatchString(u) {
		return u, nil
	}
	return "navirack_nobody", nil
}

func (a *Agent) feed(dbName, user, password, definer string, r io.Reader) error {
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
	args := append([]string{"exec", "-i", "-e", "MYSQL_PWD=" + password, a.cfg.MariaDB, "mariadb"}, clientFlags...)
	_, err := a.must(Cmd{Name: "docker", Args: append(args, "-u"+user, dbName), Stdin: newSQLFilter(r, definer), Timeout: 12 * time.Hour})
	return err
}

var (
	// Lines about the database as a whole, or about the replication of the server the dump comes from.
	sqlForeignLine = regexp.MustCompile("(?i)^\\s*(?:/\\*M?!\\d+\\s*)?(?:(?:CREATE|DROP)\\s+(?:DATABASE|SCHEMA)\\b[^;]*;|USE\\s+(?:`(?:[^`]|``)+`|[\\w$-]+)\\s*;|SET\\s+@@(?:GLOBAL\\.GTID_PURGED|SESSION\\.SQL_LOG_BIN)\\b[^;]*;|SET\\s+@MYSQLDUMP_TEMP_LOG_BIN\\b[^;]*;)\\s*(?:\\*/\\s*;?)?\\s*$")
	sqlAccount     = "(?:`(?:[^`]|``)*`|'(?:[^']|'')*'|\"(?:[^\"]|\"\")*\"|[\\w.%-]+)"
	sqlDefiner     = regexp.MustCompile(`(?i)^(\s*(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:ALGORITHM\s*=\s*\w+\s+)?|/\*M?!\d+\s+(?:CREATE\s*\*/\s*/\*M?!\d+\s+)?))DEFINER\s*=\s*` + sqlAccount + `(?:\s*@\s*` + sqlAccount + `)?`)
)

// sqlFilter rewrites a dump as it goes through, line by line, holding at most one buffer of it. The lines it looks at
// are statements: never the inside of a text, however many lines it has.
type sqlFilter struct {
	src     *bufio.Reader
	definer string // put in place of the accounts named by the dump; empty: the account that runs the import
	out     []byte
	err     error
	inLine  bool // the previous read stopped in the middle of a line
	started bool
	// Where the last byte stood: 0, a quote ('"`), '-' (comment up to the end of the line), '*' (comment up to */).
	in      byte
	maybe   bool
	escaped bool
	prev    byte
	prev2   byte
}

func newSQLFilter(r io.Reader, definer string) *sqlFilter {
	return &sqlFilter{src: bufio.NewReaderSize(r, 256<<10), definer: definer}
}

func (f *sqlFilter) Read(p []byte) (int, error) {
	for len(f.out) == 0 {
		if f.err != nil {
			return 0, f.err
		}
		var line []byte
		line, f.err = f.src.ReadSlice('\n')
		if errors.Is(f.err, bufio.ErrBufferFull) {
			f.err = nil
		}
		if !f.started {
			f.started = true
			line = bytes.TrimPrefix(line, []byte("\xef\xbb\xbf"))
		}
		if !f.inLine && f.in == 0 {
			line = f.rewrite(line)
		}
		if len(line) > 0 {
			f.inLine = line[len(line)-1] != '\n'
		}
		f.follow(line)
		f.out = line
	}
	n := copy(p, f.out)
	f.out = f.out[n:]
	return n, nil
}

func (f *sqlFilter) rewrite(line []byte) []byte {
	start := bytes.TrimLeft(line, " \t")
	if len(start) == 0 {
		return line
	}
	switch start[0] {
	case '/', 'C', 'c', 'D', 'd', 'U', 'u', 'S', 's':
	default:
		return line
	}
	if len(line) < 4096 && sqlForeignLine.Match(line) {
		return []byte("\n") // the line numbers of the errors stay those of the file
	}
	if m := sqlDefiner.FindSubmatchIndex(line); m != nil {
		return bytes.Join([][]byte{line[:m[3]], []byte(f.definer), line[m[1]:]}, nil)
	}
	return line
}

// follow keeps track of the texts and comments the bytes open and close.
func (f *sqlFilter) follow(line []byte) {
	for _, c := range line {
		switch f.in {
		case 0:
			switch {
			case c == '\'' || c == '"' || c == '`':
				f.in = c
			case c == '#':
				f.in = '-'
			case f.prev2 == '-' && f.prev == '-' && c <= ' ':
				if c != '\n' {
					f.in = '-'
				}
			case f.prev2 == '/' && f.prev == '*' && c != '!':
				f.in, f.maybe = '*', c == 'M'
				f.prev2, f.prev = f.prev, c
				continue
			}
		case '-':
			if c == '\n' {
				f.in = 0
			}
		case '*':
			if f.maybe && f.prev == 'M' && c == '!' {
				f.in = 0 // M!: statements kept for MariaDB, not a comment
			}
			f.maybe = false
			if f.prev == '*' && c == '/' {
				f.in = 0
				c = 0 // this slash opens nothing
			}
		default:
			if f.escaped {
				f.escaped = false
			} else if c == '\\' && f.in != '`' {
				f.escaped = true
			} else if c == f.in {
				f.in = 0 // a doubled quote closes, then opens again
			}
		}
		f.prev2, f.prev = f.prev, c
	}
}
