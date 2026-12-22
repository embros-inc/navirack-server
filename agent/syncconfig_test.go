package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSyncWritesTheWordPressSettingsOfAnEmptyTarget(t *testing.T) {
	a, _, _ := newTestAgent(t)
	a.cfg.SiteUID = os.Getuid()
	src, dst := t.TempDir(), t.TempDir()
	conf := "<?php\ndefine( 'DB_NAME', 'prod' );\ndefine('DB_USER', 'prod');\ndefine('DB_PASSWORD', 'secret');\ndefine('DB_HOST', 'mariadb');\ndefine('WP_HOME', 'https://site.ci');\n$table_prefix = 'abc_';\n"
	os.WriteFile(filepath.Join(src, "wp-config.php"), []byte(conf), 0o640)
	from := envRef{Slug: "p", DB: "prod", URL: "https://site.ci"}
	to := envRef{Slug: "s", DB: "stg", DBHost: "mariadb", DBUser: "stg_u", DBPassword: "it's", URL: "https://stg.site.ci"}
	read := func() string { b, _ := os.ReadFile(filepath.Join(dst, "wp-config.php")); return string(b) }
	if err := a.syncWpConfig(src, dst, from, to, true); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"'DB_NAME', 'stg'", "'DB_USER', 'stg_u'", `'it\'s'`, "https://stg.site.ci", "'abc_'"} {
		if !strings.Contains(read(), want) {
			t.Fatalf("missing %s in %s", want, read())
		}
	}
	// A target with its own settings keeps them; only the table prefix follows the copied tables.
	own := "<?php\ndefine('DB_NAME', 'mine');\n$table_prefix = 'wp_';\n"
	os.WriteFile(filepath.Join(dst, "wp-config.php"), []byte(own), 0o640)
	if err := a.syncWpConfig(src, dst, from, to, false); err != nil || read() != own {
		t.Fatalf("files only: settings must not change: %v %s", err, read())
	}
	if err := a.syncWpConfig(src, dst, from, to, true); err != nil || !strings.Contains(read(), "'mine'") || !strings.Contains(read(), "$table_prefix = 'abc_'") {
		t.Fatalf("%v %s", err, read())
	}
}
