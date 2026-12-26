package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestWPConfigValidation(t *testing.T) {
	ok := []wpConfigChange{
		{Name: "WP_DEBUG", Type: "constant", Value: "true", Raw: true},
		{Name: "WP_MEMORY_LIMIT", Type: "constant", Value: "256M"},
		{Name: "WP_POST_REVISIONS", Type: "constant", Value: "-1", Raw: true},
		{Name: "ERROR_LEVEL", Type: "constant", Value: "E_ALL & ~E_DEPRECATED", Raw: true},
		{Name: "MY_TEXT", Type: "constant", Value: "it's $x; system('id')"}, // quoted by WP-CLI: harmless text
		{Name: "my_var", Type: "variable", Value: "5", Raw: true},
		{Name: "WP_CACHE", Type: "constant", Remove: true},
	}
	for _, c := range ok {
		if err := validateWPConfigChange(c); err != nil {
			t.Errorf("%s refused: %v", c.Name, err)
		}
	}
	bad := []wpConfigChange{
		{Name: "DB_PASSWORD", Type: "constant", Value: "x"},
		{Name: "table_prefix", Type: "variable", Value: "x_"},
		{Name: "AUTH_KEY", Type: "constant", Remove: true},
		{Name: "1BAD", Type: "constant", Value: "x"},
		{Name: "X", Type: "include", Value: "x"},
		{Name: "X", Type: "constant", Value: "system('id')", Raw: true},
		{Name: "X", Type: "constant", Value: "chr(105).chr(100)", Raw: true},
		{Name: "X", Type: "constant", Value: "$_GET", Raw: true},
		{Name: "X", Type: "constant", Value: "'a'", Raw: true},
		{Name: "X", Type: "constant", Value: "`id`", Raw: true},
		{Name: "X", Type: "constant", Value: "a\nb"},
		{Name: "X", Type: "constant", Value: "--path=/"},
	}
	for _, c := range bad {
		if err := validateWPConfigChange(c); err == nil {
			t.Errorf("%s %q accepted", c.Name, c.Value)
		}
	}
	if !wpConfigSecret("DB_PASSWORD") || !wpConfigSecret("STRIPE_SECRET") || !wpConfigSecret("NONCE_SALT") || !wpConfigSecret("MY_API_KEY") || wpConfigSecret("WP_DEBUG") {
		t.Fatal("secret detection")
	}
}

// With a real WP-CLI (WPCLI_PHAR=/path/to/wp-cli.phar, php installed), the docker call runs it on the test volume.
func TestWPConfigWithWPCLI(t *testing.T) {
	phar := os.Getenv("WPCLI_PHAR")
	if phar == "" {
		t.Skip("WPCLI_PHAR not set")
	}
	a, fr, vol := newTestAgent(t)
	cfg := "<?php\ndefine( 'DB_NAME', 'db1' );\ndefine( 'DB_PASSWORD', 'secretpw' );\ndefine( 'AUTH_KEY', 'abc' );\ndefine( 'WP_DEBUG', false );\n$table_prefix = 'wp_';\n" +
		"if ( ! defined( 'ABSPATH' ) ) { define( 'ABSPATH', __DIR__ . '/' ); }\nrequire_once ABSPATH . 'wp-settings.php';\n"
	os.WriteFile(filepath.Join(vol, "wp-config.php"), []byte(cfg), 0o644)
	os.WriteFile(filepath.Join(vol, "wp-settings.php"), nil, 0o644)
	fr.docker = func(c Cmd) (Result, bool) {
		if c.Args[0] == "ps" {
			return Result{Stdout: []byte("abc123\n")}, true
		}
		if c.Args[0] != "run" {
			return Result{}, false
		}
		i := 0
		for i < len(c.Args) && !strings.HasPrefix(c.Args[i], "--path=") {
			i++
		}
		cmd := exec.Command("php", append([]string{phar, "--allow-root", "--path=" + vol}, c.Args[i+1:]...)...)
		var out, errb strings.Builder
		cmd.Stdout, cmd.Stderr = &out, &errb
		r := Result{}
		if err := cmd.Run(); err != nil {
			r.ExitCode = 1
		}
		r.Stdout, r.Stderr = []byte(out.String()), []byte(errb.String())
		return r, true
	}
	list, err := a.wpConfigList("boutique")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range list {
		if e.Name == "DB_PASSWORD" && (e.Value != nil || !e.Secret || !e.Locked) {
			t.Fatalf("DB_PASSWORD must be masked and locked: %+v", e)
		}
	}
	list, err = a.wpConfigApply("boutique", []wpConfigChange{
		{Name: "WP_DEBUG", Type: "constant", Value: "true", Raw: true},
		{Name: "WP_MEMORY_LIMIT", Type: "constant", Value: "256M"},
		{Name: "MY_TEXT", Type: "constant", Value: "it's $x"},
	})
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]interface{}{}
	for _, e := range list {
		got[e.Name] = e.Value
	}
	if got["WP_DEBUG"] != true || got["WP_MEMORY_LIMIT"] != "256M" || got["MY_TEXT"] != "it's $x" {
		t.Fatalf("%v", got)
	}
	// A failing change puts the file back as it was.
	before, _ := os.ReadFile(filepath.Join(vol, "wp-config.php"))
	if _, err := a.wpConfigApply("boutique", []wpConfigChange{{Name: "WP_CACHE", Type: "constant", Value: "true", Raw: true}, {Name: "UNDEFINED_THING", Type: "constant", Value: "NOT_A_CONSTANT + ", Raw: true}}); err == nil {
		t.Fatal("broken PHP must fail")
	}
	after, _ := os.ReadFile(filepath.Join(vol, "wp-config.php"))
	if string(after) != string(before) {
		t.Fatalf("file not restored:\n%s", after)
	}
	if _, err := a.wpConfigApply("boutique", []wpConfigChange{{Name: "MY_TEXT", Type: "constant", Remove: true}}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "wp-config.php")); strings.Contains(string(b), "MY_TEXT") {
		t.Fatal("MY_TEXT not removed")
	}
}
