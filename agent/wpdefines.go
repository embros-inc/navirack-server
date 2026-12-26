package main

// Reading and changing wp-config.php without running it.

import (
	"regexp"
	"strings"
)

// phpString quotes a value for a single-quoted PHP string.
func phpString(s string) string {
	return "'" + strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(s) + "'"
}

// phpEnd finds, from i, the character that closes an expression: the first stop outside of any string and parenthesis.
func phpEnd(s string, i int, stop byte) int {
	depth := 0
	for ; i < len(s); i++ {
		switch c := s[i]; {
		case c == '#', strings.HasPrefix(s[i:], "//"), strings.HasPrefix(s[i:], "/*"):
			n := strings.IndexAny(s[i:], "\r\n")
			if strings.HasPrefix(s[i:], "/*") {
				if n = strings.Index(s[i+2:], "*/"); n >= 0 {
					n += 3
				}
			}
			if n < 0 {
				return -1
			}
			i += n
		case c == '\'' || c == '"':
			for i++; i < len(s) && s[i] != c; i++ {
				if s[i] == '\\' {
					i++
				}
			}
		case depth == 0 && c == stop:
			return i
		case c == '(' || c == '[':
			depth++
		case c == ')' || c == ']':
			depth--
		}
	}
	return -1
}

// rewriteWpConfig points wp-config.php at the new database (other settings, salts included, are kept). The former value
// may be computed: define('DB_NAME', getenv('X')).
func rewriteWpConfig(src []byte, vals map[string]string) ([]byte, []string) {
	out := string(src)
	var missing []string
	for _, k := range []string{"DB_NAME", "DB_USER", "DB_PASSWORD", "DB_HOST"} {
		found := false
		at := regexp.MustCompile(`\bdefine\s*\(\s*['"]`+k+`['"]\s*,`).FindAllStringIndex(out, -1)
		for i := len(at) - 1; i >= 0; i-- {
			if end := phpEnd(out, at[i][1], ')'); end >= 0 {
				out = out[:at[i][0]] + "define( '" + k + "', " + phpString(vals[k]) + " )" + out[end+1:]
				found = true
			}
		}
		if !found {
			missing = append(missing, k)
		}
	}
	return []byte(out), missing
}
