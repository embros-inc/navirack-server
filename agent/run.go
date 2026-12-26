package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Cmd describes one external command; every host action goes through a Runner so tests can
// check the exact commands without executing them.
type Cmd struct {
	Name    string
	Args    []string
	Env     []string // extra environment (KEY=value)
	Stdin   io.Reader
	Stdout  io.Writer       // optional streaming destination (else captured)
	Stderr  io.Writer       // optional streaming destination of stderr (else captured)
	Cancel  <-chan struct{} // closed to stop the command early (cancelled build)
	Dir     string
	Timeout time.Duration
	// Background marks heavy, non-urgent work (backups, scans, compression): it runs at the lowest CPU
	// priority and in the idle I/O class, so the hosted sites keep the machine first.
	Background bool
	// OwnScope runs the command in a systemd scope of its own, out of the agent's unit: restic, ClamAV and
	// dumps need far more memory than the agent's own limit (MemoryMax), where the kernel killed them.
	// Background commands always get one.
	OwnScope bool
}

var lowPrio struct {
	once         sync.Once
	nice, ionice string
}

var scopeRun struct {
	once sync.Once
	bin  string
}

// scopeBin is systemd-run when a command can get a scope of its own (root, under systemd), else "".
var scopeBin = func() string {
	scopeRun.once.Do(func() {
		if os.Geteuid() != 0 {
			return
		}
		if _, err := os.Stat("/run/systemd/system"); err != nil {
			return
		}
		scopeRun.bin, _ = exec.LookPath("systemd-run")
	})
	return scopeRun.bin
}

var scopeSeq atomic.Uint64

// inScope wraps a command so that it runs in a transient systemd scope: its memory is counted on its own,
// not against the agent's limit, and it keeps a small CPU and I/O weight so the sites come first.
// systemd-run --scope execs the command in place: same process, same exit code, same stdio.
func inScope(label, name string, args []string) (string, []string) {
	sr := scopeBin()
	if sr == "" {
		return name, args
	}
	unit := fmt.Sprintf("navirack-job-%d-%d", os.Getpid(), scopeSeq.Add(1))
	return sr, append([]string{"--scope", "--quiet", "--collect", "--unit", unit, "--description", "Navirack agent job: " + filepath.Base(label),
		"-p", "CPUWeight=20", "-p", "IOWeight=20", name}, args...)
}

// background wraps a command with nice/ionice when they exist on the host.
func background(c Cmd) (string, []string) {
	lowPrio.once.Do(func() {
		lowPrio.nice, _ = exec.LookPath("nice")
		lowPrio.ionice, _ = exec.LookPath("ionice")
	})
	name, args := c.Name, c.Args
	if lowPrio.ionice != "" {
		name, args = lowPrio.ionice, append([]string{"-c", "3", name}, args...)
	}
	if lowPrio.nice != "" {
		name, args = lowPrio.nice, append([]string{"-n", "19", name}, args...)
	}
	return name, args
}

var errTimeLimit = errors.New("time limit exceeded")

// lastOf keeps the end of an output and lets the rest go.
type lastOf struct{ b []byte }

func (l *lastOf) Write(p []byte) (int, error) {
	const keep = 1 << 20
	l.b = append(l.b, p[max(0, len(p)-keep):]...)
	if len(l.b) > 2*keep {
		l.b = append(l.b[:0], l.b[len(l.b)-keep:]...)
	}
	return len(p), nil
}

type Result struct {
	Stdout   []byte
	Stderr   []byte
	ExitCode int
}

// maxCapture bounds what a command may leave in the agent's memory. A command whose output has no known size is read as
// it comes (Cmd.Stdout); one that goes past this is stopped instead of taking the whole agent down with it.
const maxCapture = 64 << 20

var errTooMuchOutput = errors.New("output too large, command stopped")

type capture struct {
	buf  bytes.Buffer
	over bool
	stop func()
}

func (c *capture) Write(p []byte) (int, error) {
	if c.buf.Len()+len(p) > maxCapture {
		if !c.over {
			c.over = true
			c.stop()
		}
		return 0, errTooMuchOutput
	}
	return c.buf.Write(p)
}

// lineFeed hands a command's output over line by line, so that a long log never sits in memory whole. Call flush
// once the command has ended. A line longer than maxLine is dropped.
type lineFeed struct {
	line func(string)
	rest []byte
	skip bool
}

const maxLine = 1 << 20

func (w *lineFeed) Write(p []byte) (int, error) {
	n := len(p)
	for {
		i := bytes.IndexByte(p, '\n')
		if i < 0 {
			break
		}
		if !w.skip && len(w.rest)+i <= maxLine {
			w.line(string(append(w.rest, p[:i]...)))
		}
		w.rest, w.skip = w.rest[:0], false
		p = p[i+1:]
	}
	if w.skip || len(w.rest)+len(p) > maxLine {
		w.rest, w.skip = nil, true
	} else {
		w.rest = append(w.rest, p...)
	}
	return n, nil
}

func (w *lineFeed) flush() {
	if !w.skip && len(w.rest) > 0 {
		w.line(string(w.rest))
	}
	w.rest, w.skip = nil, false
}

type Runner interface {
	Run(c Cmd) (Result, error)
}

type execRunner struct{}

func (execRunner) Run(c Cmd) (Result, error) {
	if c.Timeout == 0 {
		c.Timeout = 10 * time.Minute
	}
	ctx, cancel := context.WithTimeout(context.Background(), c.Timeout)
	defer cancel()
	if c.Cancel != nil {
		go func() {
			select {
			case <-c.Cancel:
				cancel()
			case <-ctx.Done():
			}
		}()
	}
	name, args := c.Name, c.Args
	if c.Background {
		name, args = background(c)
	}
	if c.Background || c.OwnScope {
		name, args = inScope(c.Name, name, args)
	}
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = append(os.Environ(), c.Env...)
	cmd.Dir = c.Dir
	cmd.Stdin = c.Stdin
	out, errb := capture{stop: cancel}, capture{stop: cancel}
	if c.Stdout != nil {
		cmd.Stdout = c.Stdout
	} else {
		cmd.Stdout = &out
	}
	if c.Stderr != nil {
		cmd.Stderr = c.Stderr
	} else {
		cmd.Stderr = &errb
	}
	err := cmd.Run()
	res := Result{Stdout: out.buf.Bytes(), Stderr: errb.buf.Bytes()}
	if cmd.ProcessState != nil {
		res.ExitCode = cmd.ProcessState.ExitCode()
	}
	if out.over || errb.over {
		return res, fmt.Errorf("%s: %w", c.Name, errTooMuchOutput)
	}
	if ctx.Err() == context.DeadlineExceeded {
		return res, fmt.Errorf("%s: %w (%s)", c.Name, errTimeLimit, c.Timeout)
	}
	if err != nil {
		if _, ok := err.(*exec.ExitError); ok {
			return res, nil // non-zero exit: callers decide with ExitCode
		}
		return res, fmt.Errorf("%s: %v", c.Name, err)
	}
	return res, nil
}

// must runs a command and turns a non-zero exit into an error carrying stderr.
func (a *Agent) must(c Cmd) ([]byte, error) {
	r, err := a.run.Run(c)
	if err != nil {
		return nil, err
	}
	if r.ExitCode != 0 {
		msg := strings.TrimSpace(string(r.Stderr))
		if msg == "" {
			msg = strings.TrimSpace(string(r.Stdout))
		}
		if len(msg) > 600 {
			msg = msg[len(msg)-600:]
		}
		return nil, fmt.Errorf("%s %s: exit %d: %s", c.Name, firstArg(c.Args), r.ExitCode, msg)
	}
	return r.Stdout, nil
}

func firstArg(a []string) string {
	if len(a) == 0 {
		return ""
	}
	return a[0]
}
