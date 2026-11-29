package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"
)

// Cmd describes one external command; every host action goes through a Runner so tests can
// check the exact commands without executing them.
type Cmd struct {
	Name    string
	Args    []string
	Env     []string // extra environment (KEY=value)
	Stdin   io.Reader
	Stdout  io.Writer // optional streaming destination (else captured)
	Dir     string
	Timeout time.Duration
}

type Result struct {
	Stdout   []byte
	Stderr   []byte
	ExitCode int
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
	cmd := exec.CommandContext(ctx, c.Name, c.Args...)
	cmd.Env = append(os.Environ(), c.Env...)
	cmd.Dir = c.Dir
	cmd.Stdin = c.Stdin
	var out, errb bytes.Buffer
	if c.Stdout != nil {
		cmd.Stdout = c.Stdout
	} else {
		cmd.Stdout = &out
	}
	cmd.Stderr = &errb
	err := cmd.Run()
	res := Result{Stdout: out.Bytes(), Stderr: errb.Bytes()}
	if cmd.ProcessState != nil {
		res.ExitCode = cmd.ProcessState.ExitCode()
	}
	if ctx.Err() == context.DeadlineExceeded {
		return res, fmt.Errorf("%s: time limit (%s) exceeded", c.Name, c.Timeout)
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
