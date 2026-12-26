package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestClosedSite(t *testing.T) {
	a, vol := &Agent{}, t.TempDir()
	file := filepath.Join(vol, ".maintenance")
	c, err := a.closeSite(vol)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(file); !strings.HasPrefix(string(b), "<?php $upgrading = ") {
		t.Fatalf("closed with %q", b)
	}
	c.open()
	if _, err := os.Lstat(file); !os.IsNotExist(err) {
		t.Fatal("the site stays closed")
	}
	// Closed by somebody before: it stays so.
	_ = os.WriteFile(file, []byte("mine"), 0o644)
	if c, err = a.closeSite(vol); err != nil {
		t.Fatal(err)
	}
	c.open()
	if b, _ := os.ReadFile(file); string(b) != "mine" {
		t.Fatalf("found %q", b)
	}
	// A link planted by the site leads nowhere.
	out := filepath.Join(t.TempDir(), "other")
	_ = os.WriteFile(out, []byte("kept"), 0o644)
	_ = os.Remove(file)
	_ = os.Symlink(out, file)
	if _, err := a.closeSite(vol); err == nil {
		t.Fatal("a link was followed")
	}
	if b, _ := os.ReadFile(out); string(b) != "kept" {
		t.Fatal("a file out of the site was written")
	}
}

func TestInspectDatabase(t *testing.T) {
	a := &Agent{cfg: &Config{DataDir: t.TempDir()}}
	vol := t.TempDir()
	table := func(p string) string {
		return "CREATE TABLE `" + p + "options` (a int);\nCREATE TABLE `" + p + "posts` (a int);\n"
	}
	file := func(body string) string {
		p := filepath.Join(t.TempDir(), "x.sql")
		if err := os.WriteFile(p, []byte("-- MariaDB dump 10.19\n"+body+"-- Dump completed on 2026-12-26\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	config := func(prefix string) {
		if err := os.WriteFile(filepath.Join(vol, "wp-config.php"), []byte("<?php\n$table_prefix = '"+prefix+"';\n"), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	// Not a WordPress: nothing is asked about prefixes.
	if c, err := a.inspectDatabase("s", vol, file("CREATE TABLE `x` (a int);\n"), dbLoad{Replace: true}); err != nil || c.WordPress {
		t.Fatalf("other site: %+v %v", c, err)
	}
	config("wp_")
	for _, tc := range []struct {
		name, body, ask, want, fails string
		add                          bool
	}{
		{name: "same prefix", body: table("wp_"), want: "wp_"},
		{name: "another prefix", body: table("old_"), want: "old_"},
		{name: "own prefix among several", body: table("a_") + table("wp_"), want: "wp_"},
		{name: "several, none known: a person says", body: table("a_") + table("b_"), want: ""},
		{name: "several, one chosen", body: table("a_") + table("b_"), ask: "b_", want: "b_"},
		{name: "chosen but not there", body: table("a_"), ask: "z_", fails: "no WordPress with this prefix"},
		{name: "no WordPress in it", body: "CREATE TABLE `x` (a int);\n", fails: "holds no WordPress"},
		{name: "added to what is there", body: "CREATE TABLE `x` (a int);\n", add: true, want: ""},
		{name: "added: the site keeps its tables", body: table("old_"), add: true, want: ""},
	} {
		c, err := a.inspectDatabase("s", vol, file(tc.body), dbLoad{Replace: !tc.add, Prefix: tc.ask})
		if tc.fails != "" {
			if err == nil || !strings.Contains(err.Error(), tc.fails) {
				t.Errorf("%s: %v", tc.name, err)
			}
			continue
		}
		if err != nil || c.Prefix != tc.want {
			t.Errorf("%s: got %q, %v", tc.name, c.Prefix, err)
		}
	}
	cut := filepath.Join(t.TempDir(), "cut.sql")
	_ = os.WriteFile(cut, []byte("-- MariaDB dump 10.19\n"+table("wp_")), 0o600)
	if _, err := a.inspectDatabase("s", vol, cut, dbLoad{Replace: true}); err == nil || !strings.Contains(err.Error(), "incomplete") {
		t.Errorf("cut file: %v", err)
	}
	// Larger than the plan, small as it may be once compressed.
	if _, err := a.inspectDatabase("s", vol, file(table("wp_")), dbLoad{Replace: true, MaxBytes: 50}); err != errDumpOverPlan {
		t.Errorf("over the plan: %v", err)
	}
	if _, err := a.inspectDatabase("s", vol, file(table("wp_")), dbLoad{Replace: true, MaxBytes: 1 << 20}); err != nil {
		t.Errorf("within the plan: %v", err)
	}
}

func TestTablePrefix(t *testing.T) {
	for config, want := range map[string]string{
		"<?php\n$table_prefix = 'wp_';\n":                                                "wp_",
		"<?php\n// $table_prefix = 'old_';\n$table_prefix = 'new_';\n":                   "new_",
		"<?php\n#$table_prefix = 'old_';\n * $table_prefix = 'x_';\n":                    "",
		"<?php $table_prefix  =  \"a_\"; // was b_\n":                                    "a_",
		"<?php\n/* $table_prefix = 'old_'; */\n  $table_prefix = 'in_'; // the prefix\n": "in_",
	} {
		if got := tablePrefix([]byte(config)); got != want {
			t.Errorf("%q: %q, want %q", config, got, want)
		}
	}
}

func TestLoadLimit(t *testing.T) {
	if d := loadLimit(10 << 20); d > 31*time.Minute {
		t.Fatal(d)
	}
	if d := loadLimit(1 << 50); d > 13*time.Hour {
		t.Fatal(d)
	}
}
