package main

import (
	"errors"
	"fmt"
	"os"
	"time"
)

// pgDumpName is the PostgreSQL dump of a site in its backups (custom format, next to db.sql).
const pgDumpName = "postgres.dump"

// The one-click PostgreSQL of a site (engineDbCreate) has a single database and a single role, both named "app".
const pgApp = "app"

// hasPostgres: the environment has its own PostgreSQL container, created by the native engine.
func (a *Agent) hasPostgres(slug string) (bool, error) {
	st, err := a.inspectContainer(dbContainer(slug, "postgresql"))
	if err != nil {
		return false, err
	}
	return st.Exists && st.Managed && st.Env == slug, nil
}

// withPostgres runs fn with the environment's PostgreSQL answering. The database of a stopped site is stopped too:
// it is started for the time of the work, then stopped again.
func (a *Agent) withPostgres(slug string, fn func(container string) error) error {
	name := dbContainer(slug, "postgresql")
	st, err := a.inspectContainer(name)
	if err != nil {
		return err
	}
	if st.Status != "running" {
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"start", name}, Timeout: time.Minute}); err != nil {
			return err
		}
		defer func() {
			_, _ = a.must(Cmd{Name: "docker", Args: []string{"stop", "-t", "30", name}, Timeout: 2 * time.Minute})
		}()
	}
	for i := 0; ; i++ {
		// Over TCP: while the image initialises a new database it only listens on its socket.
		r, err := a.run.Run(Cmd{Name: "docker", Args: []string{"exec", name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", pgApp, "-d", pgApp}, Timeout: 20 * time.Second})
		if err == nil && r.ExitCode == 0 {
			break
		}
		if i >= 30 {
			return errors.New("the site's PostgreSQL database does not answer")
		}
		a.engine().sleep(2 * time.Second)
	}
	return fn(name)
}

func (a *Agent) dumpPostgres(slug, file string) error {
	return a.withPostgres(slug, func(name string) error {
		f, err := os.OpenFile(file, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			return err
		}
		if _, err := a.must(Cmd{Name: "docker", Args: []string{"exec", name, "pg_dump", "-U", pgApp, "-Fc", pgApp}, Stdout: f, Timeout: 3 * time.Hour}); err != nil {
			f.Close()
			return fmt.Errorf("PostgreSQL backup: %w", err)
		}
		return f.Close()
	})
}

// restorePostgres replaces the content of the environment's PostgreSQL database with a dump. The dump is read once
// in full first: the database is only emptied when it is sound.
func (a *Agent) restorePostgres(slug, file string) error {
	has, err := a.hasPostgres(slug)
	if err != nil {
		return err
	}
	if !has {
		return errors.New("files restored, but not the PostgreSQL database of this backup: the site no longer has one (add it again, then restore)")
	}
	return a.withPostgres(slug, func(name string) error {
		load := func(timeout time.Duration, args ...string) error {
			f, err := os.Open(file)
			if err != nil {
				return err
			}
			defer f.Close()
			_, err = a.must(Cmd{Name: "docker", Args: append([]string{"exec", "-i", name}, args...), Stdin: f, Timeout: timeout})
			return err
		}
		if err := load(time.Hour, "pg_restore", "-f", "/dev/null"); err != nil {
			return fmt.Errorf("PostgreSQL dump unreadable, database left as it was: %w", err)
		}
		for _, sql := range []string{"DROP DATABASE IF EXISTS " + pgApp + " WITH (FORCE)", "CREATE DATABASE " + pgApp + " OWNER " + pgApp} {
			if _, err := a.must(Cmd{Name: "docker", Args: []string{"exec", name, "psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", pgApp, "-d", "postgres", "-c", sql}, Timeout: 2 * time.Minute}); err != nil {
				return err
			}
		}
		if err := load(3*time.Hour, "pg_restore", "-U", pgApp, "-d", pgApp, "--no-owner", "--exit-on-error"); err != nil {
			return fmt.Errorf("PostgreSQL restore: %w", err)
		}
		return nil
	})
}
