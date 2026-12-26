package main

// Uploads: a file sent to a site or a database to import reaches the agent as raw bytes, written to disk as they come,
// instead of a base64 string inside a JSON call. Neither the panel nor the agent holds the file in memory.
//
// Local agent: POST /v1/upload, the call {method, args} in the X-Navirack-Call header (base64url), the bytes as the body.
// Joined agent: the panel sends the call "upload" with a ticket; the agent fetches the bytes from
// /api/agent/upload/<ticket>. The size and SHA-256 are part of the call, which the panel signs: bytes changed on the
// way are refused before anything uses them.

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

var errUploadDamaged = errors.New("the file received is not the one sent: transfer cut or damaged, try again")

// copyChecked copies exactly the announced bytes, or fails.
func copyChecked(w io.Writer, r io.Reader, size int64, sum string) error {
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(w, h), io.LimitReader(r, size+1))
	if err != nil {
		return err
	}
	if n != size || hex.EncodeToString(h.Sum(nil)) != sum {
		return errUploadDamaged
	}
	return nil
}

// uploadMethods are the calls that take their data as an upload.
var uploadMethods = map[string]bool{"fsWrite": true, "importDatabase": true}

// receive runs a call whose data comes as a stream. The bytes are first kept in a file of the agent and checked: the site
// or the database only sees them once they are known to be whole, and a slow transfer holds nothing else up.
func (a *Agent) receive(method string, raw json.RawMessage, body io.Reader) error {
	if !uploadMethods[method] {
		return fmt.Errorf("method %s does not take an upload", method)
	}
	var x struct {
		Size   int64  `json:"size"`
		Sha256 string `json:"sha256"`
	}
	if err := json.Unmarshal(raw, &x); err != nil {
		return fmt.Errorf("invalid arguments: %v", err)
	}
	if x.Size < 0 || len(x.Sha256) != 64 {
		return errors.New("upload without its size and checksum")
	}
	dir := filepath.Join(a.cfg.DataDir, "agent")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if free, err := freeBytes(dir); err == nil && free < 2*x.Size+uploadMargin {
		return errors.New("not enough free disk space on the server for this file")
	}
	f, err := os.CreateTemp(dir, "upload-*")
	if err != nil {
		return err
	}
	defer f.Close()
	os.Remove(f.Name()) // no name left on the disk: it disappears when closed, whatever happens
	if err := copyChecked(f, body, x.Size, x.Sha256); err != nil {
		return err
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	_, err = a.dispatchWith(method, raw, f)
	return err
}

// uploadMargin is what an upload leaves free on the disk: a full disk stops every database of the server.
const uploadMargin = 256 << 20

// serveUpload answers POST /v1/upload on the local socket.
func (a *Agent) serveUpload(w http.ResponseWriter, r *http.Request) {
	var c call
	head, err := base64.RawURLEncoding.DecodeString(r.Header.Get("X-Navirack-Call"))
	if err == nil {
		err = json.Unmarshal(head, &c)
	}
	if err != nil {
		writeJSON(w, 400, reply{Error: "invalid request: " + err.Error()})
		return
	}
	if err := a.receive(c.Method, c.Args, r.Body); err != nil {
		writeJSON(w, 200, reply{Error: err.Error()})
		return
	}
	writeJSON(w, 200, reply{OK: true})
}

// uploadFrom fetches the bytes of a call from the panel (joined agent).
func (j *joiner) uploadFrom(ticket, method string, args json.RawMessage) error {
	if !ticketRe.MatchString(ticket) {
		return errors.New("invalid upload ticket")
	}
	req, err := http.NewRequest(http.MethodGet, j.panel+"/api/agent/upload/"+ticket, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+j.token)
	// No overall timeout (a large file over a slow link), but a transfer that stops for 5 minutes is cut.
	res, err := (&http.Client{Transport: j.client.Transport}).Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("panel answered %d to the upload", res.StatusCode)
	}
	idle := time.AfterFunc(uploadIdle, func() { res.Body.Close() })
	defer idle.Stop()
	return j.a.receive(method, args, idleReader{res.Body, idle})
}

const uploadIdle = 5 * time.Minute

type idleReader struct {
	r    io.Reader
	idle *time.Timer
}

func (i idleReader) Read(p []byte) (int, error) {
	n, err := i.r.Read(p)
	if err != nil {
		i.idle.Stop() // all received: what follows (the import) takes the time it takes
	} else {
		i.idle.Reset(uploadIdle)
	}
	return n, err
}
