package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// wp-config.php from the panel: list its constants and variables, change or remove them, renew the
// security keys. Changes are made by WP-CLI (`wp config set|delete`, which writes valid PHP), in one
// batch: the file is copied first, and put back if WordPress can no longer read it afterwards.

type wpConfigEntry struct {
	Name   string      `json:"name"`
	Value  interface{} `json:"value"`
	Type   string      `json:"type"` // constant | variable
	Secret bool        `json:"secret,omitempty"`
	Locked bool        `json:"locked,omitempty"`
}

type wpConfigChange struct {
	Name   string `json:"name"`
	Type   string `json:"type"`   // constant | variable
	Value  string `json:"value"`  // as typed; with Raw, a PHP literal (true, 512, E_ALL & ~E_NOTICE)
	Raw    bool   `json:"raw"`    // false: written as a quoted string
	Remove bool   `json:"remove"` // true: the entry is deleted
}

var (
	wpConfigNameRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
	// A raw value is a literal or an expression of constants and operators: no quotes, no variables, no calls.
	wpRawRe  = regexp.MustCompile(`^[A-Za-z0-9_ .+\-*/%&|^~<>()!]{1,200}$`)
	wpCallRe = regexp.MustCompile(`[A-Za-z0-9_]\s*\(|\$|;|\x60`)
	// Never returned in clear, whatever their name: passwords, keys, salts, tokens.
	wpSecretRe = regexp.MustCompile(`(?i)(PASSWORD|PASS$|SECRET|_KEY$|^KEY_|SALT|TOKEN|PRIVATE|CREDENTIAL|API_?KEY|LICEN[CS]E_KEY)`)
)

// Managed by the panel: changing them would cut the site from its database or break WordPress loading.
var wpLockedNames = map[string]bool{
	"DB_NAME": true, "DB_USER": true, "DB_PASSWORD": true, "DB_HOST": true, "ABSPATH": true, "table_prefix": true,
	"AUTH_KEY": true, "SECURE_AUTH_KEY": true, "LOGGED_IN_KEY": true, "NONCE_KEY": true,
	"AUTH_SALT": true, "SECURE_AUTH_SALT": true, "LOGGED_IN_SALT": true, "NONCE_SALT": true,
}

func wpConfigSecret(name string) bool { return wpSecretRe.MatchString(name) }

// validateWPConfigChange checks one change before anything is written.
func validateWPConfigChange(c wpConfigChange) error {
	if !wpConfigNameRe.MatchString(c.Name) {
		return fmt.Errorf("invalid name: %q", c.Name)
	}
	if c.Type != "constant" && c.Type != "variable" {
		return fmt.Errorf("invalid type for %s", c.Name)
	}
	if wpLockedNames[c.Name] {
		return fmt.Errorf("%s is managed by the panel", c.Name)
	}
	if c.Remove {
		return nil
	}
	if len(c.Value) > 2000 || strings.ContainsAny(c.Value, "\x00\r\n") {
		return fmt.Errorf("invalid value for %s", c.Name)
	}
	if strings.HasPrefix(c.Value, "--") {
		return fmt.Errorf("a value cannot start with -- (%s)", c.Name)
	}
	if c.Raw && (!wpRawRe.MatchString(c.Value) || wpCallRe.MatchString(c.Value)) {
		return fmt.Errorf("%s: a PHP value may only hold numbers, true/false/null, constants and operators", c.Name)
	}
	return nil
}

func (a *Agent) wpConfigList(slug string) ([]wpConfigEntry, error) {
	raw, err := a.wp(slug, 2*time.Minute, "config", "list", "--format=json", "--fields=name,value,type")
	if err != nil {
		return nil, err
	}
	var items []wpConfigEntry
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil, fmt.Errorf("wp config list: %v", err)
	}
	out := []wpConfigEntry{}
	for _, it := range items {
		if it.Type != "constant" && it.Type != "variable" {
			continue // includes
		}
		it.Locked = wpLockedNames[it.Name]
		if wpConfigSecret(it.Name) {
			it.Secret = true
			it.Value = nil
		}
		out = append(out, it)
	}
	return out, nil
}

// wpConfigApply makes every change, or none: wp-config.php is restored when one fails or when WordPress
// can no longer read the file afterwards.
func (a *Agent) wpConfigApply(slug string, changes []wpConfigChange) ([]wpConfigEntry, error) {
	if len(changes) == 0 || len(changes) > 50 {
		return nil, errors.New("between 1 and 50 changes")
	}
	for _, c := range changes {
		if err := validateWPConfigChange(c); err != nil {
			return nil, err
		}
	}
	vol, err := a.volumePath(slug)
	if err != nil {
		return nil, err
	}
	path := filepath.Join(vol, "wp-config.php")
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() {
		return nil, errors.New("wp-config.php not found at the root of the site")
	}
	before, err := readFileNoFollow(path)
	if err != nil {
		return nil, errors.New("wp-config.php not found at the root of the site")
	}
	restore := func() { _ = writeFileNoFollow(path, before, st.Mode().Perm()) }
	for _, c := range changes {
		if err := a.wpConfigOne(slug, c); err != nil {
			restore()
			return nil, err
		}
	}
	list, err := a.wpConfigList(slug)
	if err != nil {
		restore()
		return nil, fmt.Errorf("WordPress could not read wp-config.php after the change, the previous file was put back: %v", err)
	}
	return list, nil
}

func (a *Agent) wpConfigOne(slug string, c wpConfigChange) error {
	if c.Remove {
		r, err := a.wpRaw(slug, "", "config", "delete", c.Name, "--type="+c.Type)
		if err != nil {
			return err
		}
		if r.ExitCode != 0 && !strings.Contains(string(r.Stderr), "does not exist") {
			return fmt.Errorf("wp config delete %s: %s", c.Name, strings.TrimSpace(string(r.Stderr)))
		}
		return nil
	}
	args := []string{"config", "set", c.Name, c.Value, "--type=" + c.Type}
	if c.Raw {
		args = append(args, "--raw")
	}
	r, err := a.wpRaw(slug, "", args...)
	if err != nil {
		return err
	}
	// A new entry goes above "That's all, stop editing!"; files without that line take it above the loading of WordPress.
	if r.ExitCode != 0 && strings.Contains(string(r.Stderr), "anchor") {
		r, err = a.wpRaw(slug, "", append(args, "--anchor=require_once ABSPATH", "--placement=before")...)
		if err != nil {
			return err
		}
	}
	if r.ExitCode != 0 {
		return fmt.Errorf("wp config set %s: %s", c.Name, strings.TrimSpace(string(r.Stderr)))
	}
	return nil
}

// wpConfigShuffleSalts renews the eight keys and salts: everyone is signed out.
func (a *Agent) wpConfigShuffleSalts(slug string) error {
	_, err := a.wp(slug, 2*time.Minute, "config", "shuffle-salts")
	return err
}
