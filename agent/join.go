package main

// Join mode: on a secondary server there is no panel container to mount the socket into. The agent
// calls the panel instead (outbound HTTPS only, nothing to open on the server): it long-polls for
// work with its own server token and posts each result back.

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
)

type joinCall struct {
	ID     string          `json:"id"`
	Method string          `json:"method"`
	Args   json.RawMessage `json:"args"`
	free   bool            // runs without taking a slot
}

type joinResult struct {
	ID     string      `json:"id"`
	OK     bool        `json:"ok"`
	Result interface{} `json:"result,omitempty"`
	Error  string      `json:"error,omitempty"`
}

// Methods a secondary server never runs: they concern the panel's own host.
var panelOnly = map[string]bool{"backupPanel": true}

type joiner struct {
	a      *Agent
	panel  string
	token  string
	client *http.Client
	slots  chan struct{}
	key    ed25519.PublicKey // when set, only calls signed by the panel run
	seen   map[string]time.Time
}

// Signed batches older (or further in the future) than this are refused; call ids seen within it never run twice.
const signedWindow = 5 * time.Minute

// pin sets the panel's public key (base64url, 32 bytes); empty keeps unsigned calls (older installs).
func (j *joiner) pin(b64 string) error {
	if b64 == "" {
		return nil
	}
	k, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(b64, "="))
	if err != nil || len(k) != ed25519.PublicKeySize {
		return errors.New("AGENT_PANEL_KEY is not a valid panel key")
	}
	j.key = ed25519.PublicKey(k)
	return nil
}

// verified returns the calls of a signed batch, or an error when anything is off.
func (j *joiner) verified(signed, sig string) ([]joinCall, error) {
	s, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(sig, "="))
	if err != nil || !ed25519.Verify(j.key, []byte(signed), s) {
		return nil, errors.New("calls not signed by the panel: refused")
	}
	var env struct {
		To    string     `json:"to"`
		At    int64      `json:"at"`
		Calls []joinCall `json:"calls"`
	}
	if err := json.Unmarshal([]byte(signed), &env); err != nil {
		return nil, err
	}
	sum := sha256.Sum256([]byte(j.token))
	if env.To != hex.EncodeToString(sum[:]) {
		return nil, errors.New("signed calls meant for another server: refused")
	}
	if d := time.Since(time.UnixMilli(env.At)); d > signedWindow || d < -signedWindow {
		return nil, errors.New("signed calls too old or from the future (check the clock): refused")
	}
	now := time.Now()
	for id, at := range j.seen {
		if now.Sub(at) > 2*signedWindow {
			delete(j.seen, id)
		}
	}
	out := env.Calls[:0]
	for _, c := range env.Calls {
		if _, dup := j.seen[c.ID]; dup {
			log.Printf("call %s already received: replay ignored", c.ID)
			continue
		}
		j.seen[c.ID] = now
		out = append(out, c)
	}
	return out, nil
}

func newJoiner(a *Agent, panel, token string) (*joiner, error) {
	if !strings.HasPrefix(panel, "https://") && !strings.HasPrefix(panel, "http://localhost") && !strings.HasPrefix(panel, "http://127.0.0.1") {
		return nil, errors.New("AGENT_PANEL_URL must be https://")
	}
	if len(token) < 24 {
		return nil, errors.New("AGENT_PANEL_TOKEN missing or too short")
	}
	return &joiner{a: a, panel: strings.TrimRight(panel, "/"), token: token, client: &http.Client{Timeout: 70 * time.Second}, slots: make(chan struct{}, 4), seen: map[string]time.Time{}}, nil
}

func (j *joiner) post(path string, body interface{}, out interface{}) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, _ := http.NewRequest(http.MethodPost, j.panel+path, bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+j.token)
	res, err := j.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 128<<20))
	if res.StatusCode == 401 {
		return errUnauthorized
	}
	if res.StatusCode >= 300 {
		return fmt.Errorf("panel answered %d: %s", res.StatusCode, strings.TrimSpace(string(data)))
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}

// bootID tells this run of the agent from the one before: the panel then knows which calls were lost with it.
var bootID = randomID()

var errUnauthorized = errors.New("panel refused the server token (revoked or rotated?)")

func (j *joiner) run1(c joinCall) {
	if !c.free {
		defer func() { <-j.slots }()
	}
	r := joinResult{ID: c.ID}
	if panelOnly[c.Method] {
		r.Error = "not available on a secondary server"
	} else if c.Method == "stream" {
		// The bytes go to their own URL; the result only says whether they were sent.
		var s struct {
			Ticket string          `json:"ticket"`
			Method string          `json:"method"`
			Args   json.RawMessage `json:"args"`
		}
		if err := json.Unmarshal(c.Args, &s); err != nil {
			r.Error = "invalid stream arguments"
		} else if err := j.streamTo(s.Ticket, s.Method, s.Args); err != nil {
			r.Error = err.Error()
		} else {
			r.OK, r.Result = true, map[string]bool{"sent": true}
		}
	} else if c.Method == "upload" {
		var s struct {
			Ticket string          `json:"ticket"`
			Method string          `json:"method"`
			Args   json.RawMessage `json:"args"`
		}
		if err := json.Unmarshal(c.Args, &s); err != nil {
			r.Error = "invalid upload arguments"
		} else if err := j.uploadFrom(s.Ticket, s.Method, s.Args); err != nil {
			r.Error = err.Error()
		} else {
			r.OK, r.Result = true, map[string]bool{"received": true}
		}
	} else if res, err := j.a.dispatch(c.Method, c.Args); err != nil {
		r.Error = err.Error()
	} else {
		r.OK, r.Result = true, res
	}
	for i := 0; i < 5; i++ {
		if err := j.post("/api/agent/result", r, nil); err == nil || errors.Is(err, errUnauthorized) {
			return
		}
		time.Sleep(time.Duration(i+1) * 2 * time.Second)
	}
	log.Printf("result of %s (%s) could not be delivered", c.Method, c.ID)
}

// once polls one time and starts the calls received; it returns how many were received.
func (j *joiner) once(wg *sync.WaitGroup) (int, error) {
	var resp struct {
		Calls  []joinCall `json:"calls"`
		Signed string     `json:"signed"`
		Sig    string     `json:"sig"`
	}
	if err := j.post("/api/agent/poll", map[string]interface{}{"version": version, "features": []string{"stream", "upload", "firewall", "site-account", "partial-restore", "site-import", "database-load", "site-move", "service-move"}, "boot": bootID}, &resp); err != nil {
		return 0, err
	}
	if j.key != nil {
		calls, err := j.verified(resp.Signed, resp.Sig)
		if err != nil {
			return 0, err
		}
		resp.Calls = calls
	}
	for _, c := range resp.Calls {
		// Terminal exchanges are short and interactive, and siteProgress tells where a long job is at: they never wait
		// behind long jobs for a slot.
		if !strings.HasPrefix(c.Method, "term") && c.Method != "siteProgress" {
			j.slots <- struct{}{}
		} else {
			c.free = true
		}
		wg.Add(1)
		go func(c joinCall) { defer wg.Done(); j.run1(c) }(c)
	}
	return len(resp.Calls), nil
}

func (j *joiner) loop(stop <-chan struct{}) {
	var wg sync.WaitGroup
	backoff := time.Second
	log.Printf("navirack-agent %s joined to %s", version, j.panel)
	for {
		select {
		case <-stop:
			wg.Wait()
			return
		default:
		}
		if _, err := j.once(&wg); err != nil {
			log.Printf("poll: %v (retry in %s)", err, backoff)
			select {
			case <-stop:
				wg.Wait()
				return
			case <-time.After(backoff):
			}
			if backoff < time.Minute {
				backoff *= 2
			}
			continue
		}
		backoff = time.Second
	}
}
