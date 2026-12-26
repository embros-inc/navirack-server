package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

type wpComponent struct {
	Type    string `json:"type"`
	Slug    string `json:"slug"`
	Version string `json:"version"`
	Active  bool   `json:"active"`
}

var wpSlugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,99}$`)
var versionRe = regexp.MustCompile(`^[0-9][0-9A-Za-z.+-]{0,30}$`)

func (a *Agent) wpInventory(slug string) ([]wpComponent, error) {
	core, err := a.wp(slug, 2*time.Minute, "core", "version")
	if err != nil {
		return nil, err
	}
	out := []wpComponent{{Type: "core", Slug: "wordpress", Version: strings.TrimSpace(string(core)), Active: true}}
	for _, kind := range []string{"plugin", "theme"} {
		raw, err := a.wp(slug, 2*time.Minute, kind, "list", "--format=json", "--fields=name,version,status")
		if err != nil {
			return nil, err
		}
		var items []struct{ Name, Version, Status string }
		if err := json.Unmarshal(raw, &items); err != nil {
			return nil, fmt.Errorf("wp %s list: %v", kind, err)
		}
		for _, it := range items {
			out = append(out, wpComponent{Type: kind, Slug: it.Name, Version: it.Version, Active: it.Status == "active" || it.Status == "parent"})
		}
	}
	return out, nil
}

func (a *Agent) wpUpdate(slug, typ, name, version string) error {
	if !versionRe.MatchString(version) {
		return errors.New("invalid version")
	}
	switch typ {
	case "core":
		_, err := a.wp(slug, 15*time.Minute, "core", "update", "--version="+version, "--force")
		if err == nil {
			_, err = a.wp(slug, 15*time.Minute, "core", "update-db")
		}
		return err
	case "plugin", "theme":
		if !wpSlugRe.MatchString(name) {
			return errors.New("invalid slug")
		}
		// The version the site itself is offered is installed from the package it names: with --version WP-CLI only
		// looks on WordPress.org, where commercial plugins and themes are missing (or carry the name of another one).
		if offered, err := a.wpOffered(slug, typ, name); err == nil && offered == version {
			_, err := a.wp(slug, 15*time.Minute, typ, "update", name)
			return err
		}
		_, err := a.wp(slug, 15*time.Minute, typ, "update", name, "--version="+version)
		return err
	}
	return errors.New("invalid component type")
}

type wpListed struct {
	Name, Version string
	Update        string `json:"update_version"`
	Package       string `json:"update_package"`
}

// wpInstallable lists the plugins or themes with an update the site can download. A commercial component without a
// valid licence announces its new version but no package: there is nothing to install.
func (a *Agent) wpInstallable(slug, typ string) ([]wpListed, error) {
	raw, err := a.wp(slug, 2*time.Minute, typ, "list", "--update=available", "--format=json", "--fields=name,version,update_version,update_package")
	if err != nil {
		return nil, err
	}
	var items, out []wpListed
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil, fmt.Errorf("wp %s list: %v", typ, err)
	}
	for _, it := range items {
		if it.Package != "" {
			out = append(out, it)
		}
	}
	return out, nil
}

func (a *Agent) wpOffered(slug, typ, name string) (string, error) {
	items, err := a.wpInstallable(slug, typ)
	for _, it := range items {
		if it.Name == name {
			return it.Update, nil
		}
	}
	return "", err
}

func (a *Agent) wpRepairCore(slug string) error {
	if _, err := a.wp(slug, 5*time.Minute, "core", "verify-checksums"); err == nil {
		return nil
	}
	v, err := a.wp(slug, 2*time.Minute, "core", "version")
	if err != nil {
		return err
	}
	_, err = a.wp(slug, 15*time.Minute, "core", "download", "--force", "--skip-content", "--version="+strings.TrimSpace(string(v)))
	return err
}

type wpUpdateAvail struct {
	Type    string `json:"type"`
	Slug    string `json:"slug"`
	Current string `json:"current"`
	Latest  string `json:"latest"`
}

func (a *Agent) wpAvailableUpdates(slug string) ([]wpUpdateAvail, error) {
	out := []wpUpdateAvail{}
	cur, err := a.wp(slug, 2*time.Minute, "core", "version")
	if err != nil {
		return nil, err
	}
	if raw, err := a.wp(slug, 2*time.Minute, "core", "check-update", "--format=json"); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		var ups []struct{ Version string }
		if json.Unmarshal(raw, &ups) == nil && len(ups) > 0 {
			out = append(out, wpUpdateAvail{Type: "core", Slug: "wordpress", Current: strings.TrimSpace(string(cur)), Latest: ups[0].Version})
		}
	}
	for _, kind := range []string{"plugin", "theme"} {
		items, err := a.wpInstallable(slug, kind)
		if err != nil {
			return nil, err
		}
		for _, it := range items {
			out = append(out, wpUpdateAvail{Type: kind, Slug: it.Name, Current: it.Version, Latest: it.Update})
		}
	}
	return out, nil
}

func (a *Agent) wpMaintenance(slug string, on *bool) (bool, error) {
	if on != nil {
		action := "deactivate"
		if *on {
			action = "activate"
		}
		r, err := a.wpRaw(slug, "", "maintenance-mode", action)
		if err != nil {
			return false, err
		}
		if r.ExitCode != 0 && !strings.Contains(string(r.Stderr), "already") {
			return false, fmt.Errorf("maintenance-mode %s: %s", action, strings.TrimSpace(string(r.Stderr)))
		}
	}
	r, err := a.wpRaw(slug, "", "maintenance-mode", "is-active")
	if err != nil {
		return false, err
	}
	return r.ExitCode == 0, nil
}

// wpRaw runs WP-CLI without turning a non-zero exit into an error (some commands answer by exit code);
// stdin carries secrets so they never appear in a process list.
func (a *Agent) wpRaw(slug, stdin string, args ...string) (Result, error) {
	cid, err := a.container(slug)
	if err != nil {
		return Result{}, err
	}
	name := toolName()
	base := []string{"run", "--rm", "--name", name, "-i", "--volumes-from", cid, "--network", "container:" + cid, "--user", strconv.Itoa(a.cfg.SiteUID),
		"-w", a.cfg.WebRoot, "--memory", "512m", "--cpus", "1", "--pids-limit", "256", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
		"--label", "managed-by=navirack-agent", a.cfg.WPCLIImage, "wp", "--path=" + a.cfg.WebRoot}
	c := Cmd{Name: "docker", Args: append(base, args...), Timeout: 15 * time.Minute, MaxOutput: siteOutput}
	if stdin != "" {
		c.Stdin = strings.NewReader(stdin)
	}
	r, err := a.run.Run(c)
	a.stopTool(name, err)
	return r, err
}

func (a *Agent) wpWithSecret(slug, secret string, args ...string) error {
	r, err := a.wpRaw(slug, secret+"\n", args...)
	if err != nil {
		return err
	}
	if r.ExitCode != 0 {
		return fmt.Errorf("wp %s: %s", args[0], strings.TrimSpace(string(r.Stderr)))
	}
	return nil
}

func (a *Agent) wpSetPluginActive(slug, name string, active bool) error {
	if !wpSlugRe.MatchString(name) {
		return errors.New("invalid slug")
	}
	action := "deactivate"
	if active {
		action = "activate"
	}
	_, err := a.wp(slug, 5*time.Minute, "plugin", action, name)
	return err
}

type wpAdmin struct {
	Login string `json:"login"`
	Email string `json:"email"`
}

func (a *Agent) wpAdmins(slug string) ([]wpAdmin, error) {
	raw, err := a.wp(slug, 2*time.Minute, "user", "list", "--role=administrator", "--fields=user_login,user_email", "--format=json")
	if err != nil {
		return nil, err
	}
	var items []struct {
		Login string `json:"user_login"`
		Email string `json:"user_email"`
	}
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil, err
	}
	out := []wpAdmin{}
	for _, it := range items {
		out = append(out, wpAdmin{Login: it.Login, Email: it.Email})
	}
	return out, nil
}

var loginRe = regexp.MustCompile(`^[A-Za-z0-9._@-]{1,60}$`)

func (a *Agent) wpSetPassword(slug, login, password string) error {
	if !loginRe.MatchString(login) {
		return errors.New("invalid login")
	}
	return a.wpWithSecret(slug, password, "user", "update", login, "--prompt=user_pass", "--skip-email")
}

func (a *Agent) wpSearchReplace(slug, from, to string) (int, error) {
	if from == "" || strings.ContainsAny(from+to, "\x00\n") {
		return 0, errors.New("invalid search or replacement")
	}
	return a.searchReplace(slug, 6*time.Hour, from, to)
}

func (a *Agent) searchReplace(slug string, limit time.Duration, args ...string) (int, error) {
	raw, err := a.wp(slug, limit, append(append([]string{"search-replace"}, args...), "--all-tables", "--precise", "--skip-plugins", "--skip-themes", "--format=count")...)
	if err != nil {
		return 0, err
	}
	// The count has a line of its own: a wp-config.php can print other things around it.
	lines := strings.Split(string(raw), "\n")
	for _, l := range slices.Backward(lines) {
		if n, err := strconv.Atoi(strings.TrimSpace(l)); err == nil {
			return n, nil
		}
	}
	// It succeeded: only the figure is missing.
	log.Printf("wp search-replace on %s: count not understood: %.200q", slug, raw)
	return 0, nil
}

type appSpec struct {
	App           string `json:"app"`
	URL           string `json:"url"`
	Title         string `json:"title"`
	Locale        string `json:"locale"`
	AdminUser     string `json:"adminUser"`
	AdminEmail    string `json:"adminEmail"`
	AdminPassword string `json:"adminPassword"`
	TablePrefix   string `json:"tablePrefix"`
	DB            struct {
		Host     string `json:"host"`
		Name     string `json:"name"`
		User     string `json:"user"`
		Password string `json:"password"`
	} `json:"db"`
}

var localeRe = regexp.MustCompile(`^[a-z]{2}_[A-Z]{2}$`)
var prefixRe = regexp.MustCompile(`^[a-z0-9_]{1,20}_$`)

func (a *Agent) installApp(slug string, s appSpec) (string, error) {
	if s.App != "wordpress" {
		return "", errors.New("unsupported application")
	}
	if !localeRe.MatchString(s.Locale) || !prefixRe.MatchString(s.TablePrefix) || !loginRe.MatchString(s.AdminUser) || !identRe.MatchString(s.DB.Name) || !identRe.MatchString(s.DB.User) {
		return "", errors.New("invalid installation parameters")
	}
	vol, err := a.volumePath(slug)
	if err != nil {
		return "", err
	}
	if _, err := os.Stat(filepath.Join(vol, "wp-config.php")); err == nil {
		return "", errors.New("a site is already installed in the web root")
	}
	if _, err := a.wp(slug, 15*time.Minute, "core", "download", "--locale="+s.Locale); err != nil {
		return "", err
	}
	if err := a.wpWithSecret(slug, s.DB.Password, "config", "create", "--dbhost="+s.DB.Host, "--dbname="+s.DB.Name, "--dbuser="+s.DB.User,
		"--dbprefix="+s.TablePrefix, "--prompt=dbpass", "--skip-check"); err != nil {
		return "", err
	}
	if err := a.wpWithSecret(slug, s.AdminPassword, "core", "install", "--url="+s.URL, "--title="+s.Title, "--admin_user="+s.AdminUser,
		"--admin_email="+s.AdminEmail, "--prompt=admin_password", "--skip-email"); err != nil {
		return "", err
	}
	v, err := a.wp(slug, 2*time.Minute, "core", "version")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(v)), nil
}

type envRef struct {
	Slug string `json:"slug"`
	DB   string `json:"db"`
	// Database access of a copy's target, and its address: used to write the WordPress settings of a target that has none.
	DBHost     string `json:"dbHost"`
	DBUser     string `json:"dbUser"`
	DBPassword string `json:"dbPassword"`
	URL        string `json:"url"`
}

// syncWpConfig: the target of a copy keeps its own wp-config.php. When it has none (a new, empty environment), it gets the
// source's with its own database and address: without it the copied WordPress cannot start. When the tables are copied
// too, a target with another table prefix takes the source's, or WordPress would not find them.
func (a *Agent) syncWpConfig(src, dst string, from, to envRef, database bool) error {
	const name = "wp-config.php"
	b, err := readFileNoFollow(filepath.Join(src, name))
	if err != nil {
		return nil // not a WordPress site
	}
	target := filepath.Join(dst, name)
	own, err := readFileNoFollow(target)
	switch {
	case err == nil:
		m, n := prefixDefRe.FindSubmatch(b), prefixDefRe.FindSubmatch(own)
		if !database || m == nil || n == nil || string(m[1]) == string(n[1]) {
			return nil
		}
		b = prefixDefRe.ReplaceAllLiteral(own, m[0])
	case errors.Is(err, os.ErrNotExist) && to.DB != "" && to.DBUser != "":
		b, _ = rewriteWpConfig(b, map[string]string{"DB_NAME": to.DB, "DB_USER": to.DBUser, "DB_PASSWORD": to.DBPassword, "DB_HOST": to.DBHost})
		// WP_HOME and WP_SITEURL written in the file would send the visitors of the copy to the source.
		if from.URL != "" && to.URL != "" {
			b = []byte(strings.ReplaceAll(string(b), from.URL, to.URL))
		}
	default:
		return nil
	}
	if err := writeFileNoFollow(target, b, 0o640); err != nil {
		return err
	}
	return os.Lchown(target, a.cfg.SiteUID, a.cfg.SiteUID)
}

// syncEnvironment copies files (keeping the target's own configuration) and/or the database.
func (a *Agent) syncEnvironment(from, to envRef, files, database bool) error {
	if files {
		src, err := a.volumePath(from.Slug)
		if err != nil {
			return err
		}
		dst, err := a.volumePath(to.Slug)
		if err != nil {
			return err
		}
		keep := map[string]bool{"wp-config.php": true, ".env": true}
		if err := roomToReplace(src, dst); err != nil {
			return err
		}
		if err := emptyDir(dst, keep); err != nil {
			return err
		}
		if err := copyTree(src, dst, keep); err != nil {
			return err
		}
		if err := a.syncWpConfig(src, dst, from, to, database); err != nil {
			return err
		}
	}
	if database && from.DB != "" && to.DB != "" {
		tmp, err := os.CreateTemp("", "navirack-sync-*.sql")
		if err != nil {
			return err
		}
		tmp.Close()
		defer os.Remove(tmp.Name())
		if err := a.dumpToFile(from.DB, tmp.Name()); err != nil {
			return err
		}
		f, err := os.Open(tmp.Name())
		if err != nil {
			return err
		}
		defer f.Close()
		return a.importAs(to.DB, to.DBUser, to.DBPassword, f)
	}
	return nil
}
