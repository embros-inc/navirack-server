package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestLocalStreamServesFilesAndDumps(t *testing.T) {
	a, _, vol := newTestAgent(t)
	big := bytes.Repeat([]byte("navirack"), 1<<20) // 8 MB, over what a JSON answer would carry well
	os.WriteFile(filepath.Join(vol, "big.bin"), big, 0o644)
	srv := httptest.NewServer(a.handler())
	defer srv.Close()
	post := func(token, body string) *http.Response {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/stream", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	if r := post("wrong", `{}`); r.StatusCode != 401 {
		t.Fatalf("bad token: %d", r.StatusCode)
	}
	r := post(a.cfg.Token, `{"method":"fsRead","args":{"envSlug":"boutique","path":"/big.bin"}}`)
	got, _ := io.ReadAll(r.Body)
	if r.StatusCode != 200 || !bytes.Equal(got, big) || r.ContentLength != int64(len(big)) {
		t.Fatalf("file: %d, %d bytes", r.StatusCode, len(got))
	}
	if r := post(a.cfg.Token, `{"method":"fsRead","args":{"envSlug":"boutique","path":"/wp-content"}}`); r.StatusCode != 422 {
		t.Fatalf("folder streamed: %d", r.StatusCode)
	}
	if r := post(a.cfg.Token, `{"method":"fsRead","args":{"envSlug":"boutique","path":"/../../etc/passwd"}}`); r.StatusCode != 422 {
		t.Fatalf("escape: %d", r.StatusCode)
	}
	if r := post(a.cfg.Token, `{"method":"exec","args":{}}`); r.StatusCode != 422 {
		t.Fatalf("non-streamable method: %d", r.StatusCode)
	}
	r = post(a.cfg.Token, `{"method":"dumpDatabase","args":{"dbName":"navirack_boutique"}}`)
	zr, err := gzip.NewReader(r.Body)
	if err != nil {
		t.Fatal(err)
	}
	sql, _ := io.ReadAll(zr)
	if !strings.Contains(string(sql), "CREATE TABLE") {
		t.Fatalf("dump: %q", sql)
	}
}

func TestJoinedStreamPostsBytesToTicket(t *testing.T) {
	a, _, vol := newTestAgent(t)
	big := bytes.Repeat([]byte("x"), 3<<20)
	os.WriteFile(filepath.Join(vol, "big.bin"), big, 0o644)
	ticket := strings.Repeat("T", 43)
	var mu sync.Mutex
	streamed := map[string][]byte{}
	streamErr := map[string]string{}
	var results []joinResult
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/agent/poll":
			json.NewEncoder(w).Encode(map[string]interface{}{"calls": []map[string]interface{}{
				{"id": "s1", "method": "stream", "args": map[string]interface{}{"ticket": ticket, "method": "fsRead", "args": map[string]string{"envSlug": "boutique", "path": "/big.bin"}}},
				{"id": "s2", "method": "stream", "args": map[string]interface{}{"ticket": ticket + "2", "method": "fsRead", "args": map[string]string{"envSlug": "boutique", "path": "/nope"}}},
				{"id": "s3", "method": "stream", "args": map[string]interface{}{"ticket": "../../x", "method": "fsRead", "args": map[string]string{}}},
			}})
		case strings.HasPrefix(r.URL.Path, "/api/agent/stream/"):
			b, _ := io.ReadAll(r.Body)
			mu.Lock()
			k := strings.TrimPrefix(r.URL.Path, "/api/agent/stream/")
			streamed[k], streamErr[k] = b, r.Header.Get("X-Stream-Error")
			mu.Unlock()
		case r.URL.Path == "/api/agent/result":
			var r1 joinResult
			json.NewDecoder(r.Body).Decode(&r1)
			mu.Lock()
			results = append(results, r1)
			mu.Unlock()
		}
	}))
	defer srv.Close()
	j, _ := newJoiner(a, "http://127.0.0.1"+strings.TrimPrefix(srv.URL, "http://127.0.0.1"), strings.Repeat("t", 30))
	var wg sync.WaitGroup
	if _, err := j.once(&wg); err != nil {
		t.Fatal(err)
	}
	wg.Wait()
	if !bytes.Equal(streamed[ticket], big) {
		t.Fatalf("streamed %d bytes", len(streamed[ticket]))
	}
	if streamErr[ticket+"2"] == "" {
		t.Fatal("missing file: no X-Stream-Error")
	}
	if _, ok := streamed["../../x"]; ok {
		t.Fatal("invalid ticket posted")
	}
	by := map[string]joinResult{}
	for _, r := range results {
		by[r.ID] = r
	}
	if !by["s1"].OK || by["s2"].OK || by["s3"].OK {
		t.Fatalf("results %+v", by)
	}
}
