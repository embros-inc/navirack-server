package main

// Root terminal of the server, relayed by the agent: the panel opens a session, then exchanges input
// and output with short calls (termIO), which work the same over the local socket and over join
// mode's long poll, through any proxy. The server's owner can switch it off on the server itself:
// AGENT_ROOT_TERMINAL=off in the agent's environment, or the file $NAVIRACK_DATA/root-terminal.off.

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	termMaxSessions = 4
	termOutMax      = 1 << 20          // output kept while nobody reads (oldest dropped)
	termIdle        = 2 * time.Minute  // a session nobody reads is closed
	termMaxWait     = 20 * time.Second // longest wait of one termIO for output
)

var termIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

type hostTerm struct {
	mu     sync.Mutex
	cond   *sync.Cond
	pty    *os.File
	cmd    *exec.Cmd
	out    []byte
	closed bool
	code   int
	seen   time.Time
	site   string        // environment of a site terminal (siteterm.go); empty for a root terminal
	clean  func()        // removes what the command leaves (the container of a site terminal), or nil
	done   chan struct{} // closed once the command has ended and what it left is cleaned
}

var (
	termsMu sync.Mutex
	terms   = map[string]*hostTerm{}
)

type termArgs struct {
	Session string `json:"session"`
	Input   string `json:"input"` // base64
	Cols    int    `json:"cols"`
	Rows    int    `json:"rows"`
	WaitMs  int    `json:"waitMs"`
	// WriteOnly sends input (and a size) without taking any output: only the panel's reading loop
	// drains the output, so it reaches the browser in order.
	WriteOnly bool `json:"writeOnly"`
	// Terminal of a site (termOpenSite).
	EnvSlug   string `json:"envSlug"`
	WordPress bool   `json:"wordpress"`
	Static    bool   `json:"static"` // files served by nginx, which only reads them
}

func (a *Agent) rootTerminalAllowed() error {
	if v := os.Getenv("AGENT_ROOT_TERMINAL"); v == "off" || v == "0" || v == "false" {
		return errors.New("root terminal switched off on this server (AGENT_ROOT_TERMINAL=off)")
	}
	if _, err := os.Stat(filepath.Join(a.cfg.DataDir, "root-terminal.off")); err == nil {
		return errors.New("root terminal switched off on this server (" + filepath.Join(a.cfg.DataDir, "root-terminal.off") + ")")
	}
	return nil
}

func (a *Agent) hostTerm(method string, raw json.RawMessage) (interface{}, error) {
	var x termArgs
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &x); err != nil {
			return nil, fmt.Errorf("invalid arguments: %v", err)
		}
	}
	if method == "termAllowed" {
		return map[string]interface{}{"allowed": a.rootTerminalAllowed() == nil}, nil
	}
	if !termIDRe.MatchString(x.Session) {
		return nil, errors.New("invalid terminal session")
	}
	switch method {
	case "termOpen":
		if err := a.rootTerminalAllowed(); err != nil {
			return nil, err
		}
		return nil, openHostTerm(x)
	case "termOpenSite":
		return nil, a.openSiteTerm(x)
	case "termIO":
		return ioHostTerm(x)
	case "termClose":
		closeHostTerm(x.Session)
		return nil, nil
	}
	return nil, fmt.Errorf("unknown method %s", method)
}

func openHostTerm(x termArgs) error {
	shell := "/bin/bash"
	if _, err := os.Stat(shell); err != nil {
		shell = "/bin/sh"
	}
	cmd := exec.Command(shell, "-l")
	if sr := termScope(); sr != "" {
		// The shell runs in a scope of its own, out of the agent's unit: what it starts (docker, a navirack update)
		// is not counted against the agent's small memory limit, where the kernel killed it and the agent with it,
		// which ended the session; and it survives an agent restart.
		cmd = exec.Command(sr, "--scope", "--quiet", "--collect", "--unit", "navirack-terminal-"+x.Session,
			"--description", "Navirack root terminal", "--nice=0", shell, "-l")
	}
	// The agent runs as root on a server; under another user (tests) the shell starts in that user's home.
	home, user := "/root", "root"
	if os.Geteuid() != 0 {
		home, _ = os.UserHomeDir()
		user = os.Getenv("USER")
	}
	cmd.Dir = home
	if fi, err := os.Stat(home); err != nil || !fi.IsDir() || syscall.Access(home, 1) != nil {
		cmd.Dir = "/"
	}
	cmd.Env = []string{"TERM=xterm-256color", "HOME=" + home, "USER=" + user, "LOGNAME=" + user, "SHELL=" + shell, "LANG=C.UTF-8",
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}
	return startTerm(x, cmd, "", nil, nil)
}

// startTerm runs a command on a terminal of its own, as session x. ready, asked with termsMu held just before the start,
// may still refuse it; ended is called once the command has ended.
func startTerm(x termArgs, cmd *exec.Cmd, site string, ready func() error, ended func()) error {
	termsMu.Lock()
	defer termsMu.Unlock()
	reapTermsLocked()
	if _, ok := terms[x.Session]; ok {
		return errors.New("terminal session already open")
	}
	open := 0
	for _, t := range terms {
		if (t.site == "") == (site == "") {
			open++
		}
	}
	if site == "" && open >= termMaxSessions {
		return fmt.Errorf("%d root terminals already open on this server", termMaxSessions)
	}
	if site != "" && open >= siteTermMax() {
		return errors.New("too many site terminals open on this server")
	}
	if ready != nil {
		if err := ready(); err != nil {
			return err
		}
	}
	master, slave, err := openPTY()
	if err != nil {
		return err
	}
	setWinsize(master, x.Cols, x.Rows)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}
	if err := cmd.Start(); err != nil {
		master.Close()
		slave.Close()
		return err
	}
	slave.Close()
	t := &hostTerm{pty: master, cmd: cmd, seen: time.Now(), site: site, clean: ended, done: make(chan struct{})}
	t.cond = sync.NewCond(&t.mu)
	terms[x.Session] = t
	go func() {
		buf := make([]byte, 32<<10)
		for {
			n, err := master.Read(buf)
			t.mu.Lock()
			if n > 0 {
				t.out = append(t.out, buf[:n]...)
				if len(t.out) > termOutMax {
					t.out = t.out[len(t.out)-termOutMax:]
				}
			}
			if err != nil {
				t.closed = true
			}
			t.cond.Broadcast()
			t.mu.Unlock()
			if err != nil {
				break
			}
		}
		code := 0
		if err := cmd.Wait(); err != nil {
			if ee, ok := err.(*exec.ExitError); ok {
				code = ee.ExitCode()
			}
		}
		if ended != nil {
			ended()
		}
		close(t.done)
		t.mu.Lock()
		t.code, t.closed = code, true
		t.cond.Broadcast()
		t.mu.Unlock()
	}()
	return nil
}

func ioHostTerm(x termArgs) (interface{}, error) {
	termsMu.Lock()
	t := terms[x.Session]
	termsMu.Unlock()
	if t == nil {
		return map[string]interface{}{"output": "", "closed": true, "code": 0}, nil
	}
	if x.Input != "" {
		in, err := base64.StdEncoding.DecodeString(x.Input)
		if err != nil {
			return nil, errors.New("invalid input")
		}
		if _, err := t.pty.Write(in); err != nil && !errors.Is(err, os.ErrClosed) {
			return nil, err
		}
	}
	if x.Cols > 0 && x.Rows > 0 {
		setWinsize(t.pty, x.Cols, x.Rows)
	}
	if x.WriteOnly {
		t.mu.Lock()
		t.seen = time.Now()
		t.mu.Unlock()
		return map[string]interface{}{"output": "", "closed": false, "code": 0}, nil
	}
	wait := time.Duration(x.WaitMs) * time.Millisecond
	if wait > termMaxWait {
		wait = termMaxWait
	}
	deadline := time.Now().Add(wait)
	t.mu.Lock()
	defer t.mu.Unlock()
	t.seen = time.Now()
	for len(t.out) == 0 && !t.closed && time.Now().Before(deadline) {
		// sync.Cond has no timeout: a timer wakes the wait at the deadline.
		tm := time.AfterFunc(time.Until(deadline), func() { t.mu.Lock(); t.cond.Broadcast(); t.mu.Unlock() })
		t.cond.Wait()
		tm.Stop()
	}
	out := base64.StdEncoding.EncodeToString(t.out)
	t.out = t.out[:0]
	t.seen = time.Now()
	closed := t.closed && len(out) == 0
	if closed {
		go closeHostTerm(x.Session)
	}
	return map[string]interface{}{"output": out, "closed": closed, "code": t.code}, nil
}

func closeHostTerm(id string) {
	termsMu.Lock()
	t := terms[id]
	delete(terms, id)
	termsMu.Unlock()
	if t != nil {
		t.end()
	}
}

// end stops the command of a session already taken out of terms.
func (t *hostTerm) end() {
	if t.cmd.Process != nil {
		// The whole session (the shell and what it started) gets SIGHUP, like a closed SSH connection.
		syscall.Kill(-t.cmd.Process.Pid, syscall.SIGHUP)
	}
	if t.clean != nil {
		// Not left to the hang-up alone: the shell of a container may ignore it.
		go t.clean()
	}
	t.pty.Close()
}

// reapTermsLocked closes the sessions nobody has read for termIdle (the panel went away).
func reapTermsLocked() {
	for id, t := range terms {
		t.mu.Lock()
		idle := time.Since(t.seen) > termIdle
		t.mu.Unlock()
		if idle {
			go t.end()
			delete(terms, id)
		}
	}
}

func init() {
	go func() {
		for range time.Tick(30 * time.Second) {
			termsMu.Lock()
			reapTermsLocked()
			termsMu.Unlock()
		}
	}()
}

func openPTY() (*os.File, *os.File, error) {
	master, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, err
	}
	var unlock int32
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCSPTLCK, uintptr(unsafe.Pointer(&unlock))); e != 0 {
		master.Close()
		return nil, nil, e
	}
	var n uint32
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCGPTN, uintptr(unsafe.Pointer(&n))); e != 0 {
		master.Close()
		return nil, nil, e
	}
	slave, err := os.OpenFile("/dev/pts/"+strconv.Itoa(int(n)), os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		master.Close()
		return nil, nil, err
	}
	return master, slave, nil
}

func setWinsize(f *os.File, cols, rows int) {
	if cols < 20 || rows < 5 || cols > 500 || rows > 300 {
		return
	}
	ws := struct{ Row, Col, X, Y uint16 }{uint16(rows), uint16(cols), 0, 0}
	syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), syscall.TIOCSWINSZ, uintptr(unsafe.Pointer(&ws)))
}

// termScope is the systemd-run command when the shell can get a scope of its own (root, under systemd).
var termScope = func() string {
	if os.Geteuid() != 0 {
		return ""
	}
	if _, err := os.Stat("/run/systemd/system"); err != nil {
		return ""
	}
	sr, err := exec.LookPath("systemd-run")
	if err != nil {
		return ""
	}
	return sr
}
