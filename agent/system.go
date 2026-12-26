package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type systemStatus struct {
	OS                  string `json:"os"`
	Kernel              string `json:"kernel"`
	Updates             int    `json:"updates"`
	SecurityUpdates     int    `json:"security_updates"`
	RebootRequired      bool   `json:"reboot_required"`
	AutoSecurityUpdates *bool  `json:"auto_security_updates"`
	CheckedAt           string `json:"checked_at"`
}

var etcRoot = "/etc"         // overridden in tests
var runRoot = "/var/run"     // overridden in tests
var lookPath = exec.LookPath // overridden in tests

func osPrettyName() string {
	f, err := os.ReadFile(filepath.Join(etcRoot, "os-release"))
	if err != nil {
		return "inconnu"
	}
	for _, l := range strings.Split(string(f), "\n") {
		if strings.HasPrefix(l, "PRETTY_NAME=") {
			return strings.Trim(strings.TrimPrefix(l, "PRETTY_NAME="), `"`)
		}
	}
	return "inconnu"
}

func (a *Agent) systemStatus() (systemStatus, error) {
	s := systemStatus{OS: osPrettyName(), CheckedAt: time.Now().UTC().Format(time.RFC3339)}
	if out, err := a.must(Cmd{Name: "uname", Args: []string{"-r"}, Timeout: 10 * time.Second}); err == nil {
		s.Kernel = strings.TrimSpace(string(out))
	}
	if _, err := lookPath("apt"); err == nil {
		r, err := a.run.Run(Cmd{Name: "apt", Args: []string{"list", "--upgradable"}, Env: []string{"LC_ALL=C"}, Timeout: 2 * time.Minute})
		if err == nil {
			s.Updates, s.SecurityUpdates = parseAptUpgradable(r.Stdout)
		}
		_, err = os.Stat(filepath.Join(runRoot, "reboot-required"))
		s.RebootRequired = err == nil
		auto := false
		if b, err := os.ReadFile(filepath.Join(etcRoot, "apt/apt.conf.d/20auto-upgrades")); err == nil {
			auto = strings.Contains(string(b), `Unattended-Upgrade "1"`)
		}
		s.AutoSecurityUpdates = &auto
	} else if _, err := lookPath("dnf"); err == nil {
		if r, err := a.run.Run(Cmd{Name: "dnf", Args: []string{"-q", "check-update"}, Timeout: 5 * time.Minute}); err == nil && r.ExitCode == 100 {
			s.Updates = countNonEmpty(r.Stdout)
		}
		if r, err := a.run.Run(Cmd{Name: "dnf", Args: []string{"-q", "updateinfo", "list", "--security"}, Timeout: 5 * time.Minute}); err == nil {
			s.SecurityUpdates = countNonEmpty(r.Stdout)
		}
		if r, err := a.run.Run(Cmd{Name: "needs-restarting", Args: []string{"-r"}, Timeout: time.Minute}); err == nil {
			s.RebootRequired = r.ExitCode == 1
		}
		r, err := a.run.Run(Cmd{Name: "systemctl", Args: []string{"is-enabled", "dnf-automatic.timer"}, Timeout: 10 * time.Second})
		auto := err == nil && r.ExitCode == 0
		s.AutoSecurityUpdates = &auto
	}
	return s, nil
}

// parseAptUpgradable counts "pkg/suite version arch [upgradable from: x]" lines; security when the
// suite is a *-security one.
func parseAptUpgradable(out []byte) (int, int) {
	n, sec := 0, 0
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		l := sc.Text()
		if !strings.Contains(l, "upgradable from") {
			continue
		}
		n++
		if i := strings.Index(l, "/"); i > 0 {
			suite := strings.SplitN(strings.Fields(l[i+1:])[0], ",", -1)
			for _, s := range suite {
				if strings.HasSuffix(s, "-security") {
					sec++
					break
				}
			}
		}
	}
	return n, sec
}

func countNonEmpty(b []byte) int {
	n := 0
	for _, l := range strings.Split(string(b), "\n") {
		if strings.TrimSpace(l) != "" {
			n++
		}
	}
	return n
}

type authEvent struct {
	At     string `json:"at"`
	Kind   string `json:"kind"`
	User   string `json:"user"`
	IP     string `json:"ip"`
	Method string `json:"method,omitempty"`
}

var (
	reAccepted = regexp.MustCompile(`^Accepted (\S+) for (\S+) from (\S+) port \d+`)
	reFailed   = regexp.MustCompile(`^Failed \S+ for (?:invalid user )?(\S+) from (\S+) port \d+`)
	reInvalid  = regexp.MustCompile(`^Invalid user (\S*) from (\S+)(?: port \d+)?`)
)

func parseSSHMessage(msg string) (kind, user, ip, method string, ok bool) {
	if m := reAccepted.FindStringSubmatch(msg); m != nil {
		return "success", m[2], m[3], m[1], true
	}
	if m := reInvalid.FindStringSubmatch(msg); m != nil {
		return "invalid_user", m[1], m[2], "", true
	}
	if m := reFailed.FindStringSubmatch(msg); m != nil {
		return "failure", m[1], m[2], "", true
	}
	return "", "", "", "", false
}

// hostAuthEvents reads SSH events from the systemd journal (Debian, Ubuntu, Red Hat).
func (a *Agent) hostAuthEvents(since time.Time) ([]authEvent, error) {
	r, err := a.run.Run(Cmd{Name: "journalctl", Args: []string{"--no-pager", "-o", "json", "--since", since.UTC().Format("2006-01-02 15:04:05"),
		"--utc", "-t", "sshd", "-t", "sshd-session"}, Env: []string{"TZ=UTC"}, Timeout: 2 * time.Minute})
	if err != nil {
		return nil, err
	}
	return parseJournal(r.Stdout), nil
}

func parseJournal(out []byte) []authEvent {
	res := []authEvent{}
	sc := bufio.NewScanner(bytes.NewReader(out))
	sc.Buffer(make([]byte, 1<<20), 1<<22)
	for sc.Scan() {
		var e struct {
			Message string `json:"MESSAGE"`
			TS      string `json:"__REALTIME_TIMESTAMP"`
		}
		if json.Unmarshal(sc.Bytes(), &e) != nil {
			continue
		}
		kind, user, ip, method, ok := parseSSHMessage(e.Message)
		if !ok {
			continue
		}
		us, _ := strconv.ParseInt(e.TS, 10, 64)
		at := time.UnixMicro(us).UTC().Format(time.RFC3339)
		res = append(res, authEvent{At: at, Kind: kind, User: user, IP: ip, Method: method})
	}
	return res
}

type logArchive struct {
	Name            string `json:"name"`
	OriginalBytes   int64  `json:"originalBytes"`
	CompressedBytes int64  `json:"compressedBytes"`
	Sha256          string `json:"sha256"`
}

type countingWriter struct {
	w io.Writer
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

// archiveLogs compresses one day of raw logs (SSH, reverse proxy, panel) with zstd -19.
func (a *Agent) archiveLogs(day string) ([]logArchive, error) {
	d, err := time.Parse("2006-01-02", day)
	if err != nil {
		return nil, errors.New("invalid day")
	}
	since, until := d.Format("2006-01-02")+" 00:00:00", d.Add(24*time.Hour).Format("2006-01-02")+" 00:00:00"
	sources := []struct {
		name string
		cmd  Cmd
	}{
		{"ssh", Cmd{Name: "journalctl", Args: []string{"--no-pager", "--utc", "-o", "short-iso", "-t", "sshd", "-t", "sshd-session", "--since", since, "--until", until}}},
		{"proxy", Cmd{Name: "docker", Args: []string{"logs", "--since", d.Format(time.RFC3339), "--until", d.Add(24 * time.Hour).Format(time.RFC3339), a.ecfg().proxyContainer()}}},
		{"panel", Cmd{Name: "docker", Args: []string{"logs", "--since", d.Format(time.RFC3339), "--until", d.Add(24 * time.Hour).Format(time.RFC3339), a.cfg.PanelContainer}}},
	}
	dir := filepath.Join(a.cfg.DataDir, "archives", d.Format("2006"), d.Format("01"))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	out := []logArchive{}
	for _, s := range sources {
		// A day of the proxy's log can weigh gigabytes: it goes through a file, never through the agent's memory.
		raw, size, err := a.spoolLog(dir, s.cmd)
		if err != nil {
			return nil, err
		}
		if raw == nil {
			continue // source absent on this server (no proxy container, no journal…), or nothing that day
		}
		file := filepath.Join(dir, s.name+"-"+day+".log.zst")
		f, err := os.OpenFile(file+".tmp", os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			raw.Close()
			return nil, err
		}
		h := sha256.New()
		cw := &countingWriter{w: io.MultiWriter(f, h)}
		_, err = a.must(Cmd{Name: "zstd", Args: []string{"-19", "-T1", "-q", "-c"}, Stdin: raw, Stdout: cw, Timeout: 30 * time.Minute, Background: true})
		f.Close()
		raw.Close()
		if err != nil {
			os.Remove(file + ".tmp")
			return nil, err
		}
		if err := os.Rename(file+".tmp", file); err != nil {
			return nil, err
		}
		out = append(out, logArchive{Name: s.name, OriginalBytes: size, CompressedBytes: cw.n, Sha256: hex.EncodeToString(h.Sum(nil))})
	}
	return out, nil
}

// spoolLog writes a log command's output to an unnamed file and returns it rewound, or nil when the source is absent or
// silent. The file has no name left on the disk: it disappears when closed, even if the agent stops first.
func (a *Agent) spoolLog(dir string, c Cmd) (*os.File, int64, error) {
	f, err := os.CreateTemp(dir, ".log-*")
	if err != nil {
		return nil, 0, err
	}
	os.Remove(f.Name())
	c.Env, c.Timeout, c.Stdout, c.Stderr = []string{"TZ=UTC"}, 30*time.Minute, f, f
	r, err := a.run.Run(c)
	if err != nil || r.ExitCode != 0 {
		f.Close()
		return nil, 0, nil
	}
	head := make([]byte, 4096)
	n, _ := f.ReadAt(head, 0)
	if head = bytes.TrimSpace(head[:n]); len(head) == 0 || bytes.HasPrefix(head, []byte("-- No entries --")) {
		f.Close()
		return nil, 0, nil
	}
	size, err := f.Seek(0, io.SeekEnd)
	if err == nil {
		_, err = f.Seek(0, io.SeekStart)
	}
	if err != nil {
		f.Close()
		return nil, 0, err
	}
	return f, size, nil
}

var dayRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
var nameRe = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)

func (a *Agent) deleteArchives(list []struct{ Day, Name string }) error {
	for _, x := range list {
		if !dayRe.MatchString(x.Day) || !nameRe.MatchString(x.Name) {
			return errors.New("invalid archive name")
		}
		p := filepath.Join(a.cfg.DataDir, "archives", x.Day[:4], x.Day[5:7], x.Name+"-"+x.Day+".log.zst")
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

type intrusion struct {
	ID       string `json:"id"`
	IP       string `json:"ip"`
	Scenario string `json:"scenario"`
	Origin   string `json:"origin"`
	Until    string `json:"until"`
	Events   int    `json:"events"`
}

// intrusions lists CrowdSec decisions; nil when CrowdSec is not installed.
func (a *Agent) intrusions() ([]intrusion, error) {
	if _, err := lookPath("cscli"); err != nil {
		return nil, nil
	}
	out, err := a.must(Cmd{Name: "cscli", Args: []string{"decisions", "list", "-o", "json"}, Timeout: time.Minute})
	if err != nil {
		return nil, err
	}
	return parseDecisions(out, time.Now()), nil
}

func parseDecisions(out []byte, now time.Time) []intrusion {
	res := []intrusion{}
	var alerts []struct {
		EventsCount int `json:"events_count"`
		Decisions   []struct {
			ID       int64  `json:"id"`
			Origin   string `json:"origin"`
			Scenario string `json:"scenario"`
			Value    string `json:"value"`
			Duration string `json:"duration"`
			Type     string `json:"type"`
		} `json:"decisions"`
	}
	if json.Unmarshal(out, &alerts) != nil {
		return res
	}
	for _, al := range alerts {
		for _, d := range al.Decisions {
			if d.Type != "" && d.Type != "ban" {
				continue
			}
			dur, _ := time.ParseDuration(strings.Split(d.Duration, ".")[0] + "s")
			if dd, err := time.ParseDuration(d.Duration); err == nil {
				dur = dd
			}
			res = append(res, intrusion{ID: strconv.FormatInt(d.ID, 10), IP: d.Value, Scenario: d.Scenario, Origin: d.Origin,
				Until: now.Add(dur).UTC().Format(time.RFC3339), Events: al.EventsCount})
		}
	}
	return res
}

var digitsRe = regexp.MustCompile(`^[0-9]{1,18}$`)

func (a *Agent) unblock(id string) error {
	if !digitsRe.MatchString(id) {
		return errors.New("invalid decision id")
	}
	_, err := a.must(Cmd{Name: "cscli", Args: []string{"decisions", "delete", "--id", id}, Timeout: time.Minute})
	return err
}
