package main

// Streams: a file download or a database export leaves the agent as raw bytes, read from disk as it is
// sent, instead of a base64 string inside a JSON answer. Neither the agent nor the panel holds the whole
// file in memory, and the size limit of a JSON answer no longer applies.
//
// Local agent: POST /v1/stream {method, args} answers the bytes (200) or a JSON error (4xx/5xx).
// Joined agent: the panel sends the call "stream" with a ticket; the agent posts the bytes to
// /api/agent/stream/<ticket> on the panel, or an empty body with X-Stream-Error when it cannot open them.

import (
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
)

// Files up to 10 GB can be downloaded this way (the editor keeps its own 1 MB limit, in the panel).
const maxStreamFile = 10 << 30

var ticketRe = regexp.MustCompile(`^[A-Za-z0-9_-]{32,64}$`)

type cleanupReader struct {
	io.Reader
	close func() error
}

func (c cleanupReader) Close() error { return c.close() }

// openStream opens the bytes of a streamable method. size is -1 when it is not known in advance.
func (a *Agent) openStream(method string, raw json.RawMessage) (io.ReadCloser, int64, error) {
	var x Args
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &x); err != nil {
			return nil, 0, fmt.Errorf("invalid arguments: %v", err)
		}
	}
	switch method {
	case "moveList", "moveFiles", "moveDumpRead":
		return a.openMove(method, &x)
	case "fsRead":
		v, err := a.volumePath(x.EnvSlug)
		if err != nil {
			return nil, 0, err
		}
		full, err := resolve(v, x.Path)
		if err != nil {
			return nil, 0, err
		}
		if fi, err := os.Lstat(full); err != nil {
			return nil, 0, err
		} else if !fi.Mode().IsRegular() {
			return nil, 0, errors.New("not a regular file")
		}
		f, fi, err := openRegularNoFollow(full)
		if err != nil {
			return nil, 0, errors.New("not a regular file")
		}
		if fi.Size() > maxStreamFile {
			f.Close()
			return nil, 0, fmt.Errorf("file larger than %d GB", maxStreamFile>>30)
		}
		return f, fi.Size(), nil
	case "dumpDatabase":
		tmp, err := os.CreateTemp("", "navirack-dump-*.sql")
		if err != nil {
			return nil, 0, err
		}
		tmp.Close()
		if err := a.dumpToFile(x.DBName, tmp.Name()); err != nil {
			os.Remove(tmp.Name())
			return nil, 0, err
		}
		src, err := os.Open(tmp.Name())
		if err != nil {
			os.Remove(tmp.Name())
			return nil, 0, err
		}
		// gzip on the fly: the compressed bytes are written to the pipe as the dump is read.
		pr, pw := io.Pipe()
		go func() {
			zw := gzip.NewWriter(pw)
			_, err := io.Copy(zw, src)
			if cerr := zw.Close(); err == nil {
				err = cerr
			}
			pw.CloseWithError(err)
		}()
		return cleanupReader{pr, func() error {
			pr.Close()
			src.Close()
			return os.Remove(tmp.Name())
		}}, -1, nil
	}
	return nil, 0, fmt.Errorf("method %s cannot be streamed", method)
}

// serveStream answers POST /v1/stream on the local socket.
func (a *Agent) serveStream(w http.ResponseWriter, r *http.Request) {
	var c call
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&c); err != nil {
		writeJSON(w, 400, reply{Error: "invalid request: " + err.Error()})
		return
	}
	body, size, err := a.openStream(c.Method, c.Args)
	if err != nil {
		writeJSON(w, 422, reply{Error: err.Error()})
		return
	}
	defer body.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	if size >= 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	}
	w.WriteHeader(200)
	io.Copy(w, body)
}

// streamTo sends the bytes of a call to the panel (joined agent).
func (j *joiner) streamTo(ticket, method string, args json.RawMessage) error {
	if !ticketRe.MatchString(ticket) {
		return errors.New("invalid stream ticket")
	}
	url := j.panel + "/api/agent/stream/" + ticket
	body, size, openErr := j.a.openStream(method, args)
	var req *http.Request
	if openErr != nil {
		req, _ = http.NewRequest(http.MethodPost, url, http.NoBody)
		req.Header.Set("X-Stream-Error", sanitizeHeader(openErr.Error()))
	} else {
		defer body.Close()
		req, _ = http.NewRequest(http.MethodPost, url, body)
		if size >= 0 {
			req.ContentLength = size
		}
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Authorization", "Bearer "+j.token)
	// No overall timeout: a large file over a slow link can take long; the panel ends idle transfers.
	res, err := (&http.Client{Transport: j.client.Transport}).Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
	if res.StatusCode >= 300 {
		return fmt.Errorf("panel answered %d to the stream", res.StatusCode)
	}
	return openErr
}

func sanitizeHeader(s string) string {
	b := []rune(s)
	for i, r := range b {
		if r < 0x20 || r > 0x7e {
			b[i] = ' '
		}
	}
	if len(b) > 500 {
		b = b[:500]
	}
	return string(b)
}
