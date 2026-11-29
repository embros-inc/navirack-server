package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func TestJoinPollsRunsAndReports(t *testing.T) {
	a, _, _ := newTestAgent(t)
	var mu sync.Mutex
	var results []joinResult
	var auth []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		auth = append(auth, r.Header.Get("Authorization"))
		switch r.URL.Path {
		case "/api/agent/poll":
			json.NewEncoder(w).Encode(map[string]interface{}{"calls": []map[string]interface{}{
				{"id": "c1", "method": "fsList", "args": map[string]string{"envSlug": "boutique", "path": "/"}},
				{"id": "c2", "method": "backupPanel", "args": map[string]string{}},
				{"id": "c3", "method": "nope", "args": map[string]string{}},
			}})
		case "/api/agent/result":
			var r1 joinResult
			json.NewDecoder(r.Body).Decode(&r1)
			results = append(results, r1)
		}
	}))
	defer srv.Close()
	if _, err := newJoiner(a, "http://panel.example", strings.Repeat("t", 30)); err == nil {
		t.Fatal("plain http accepted")
	}
	j, _ := newJoiner(a, "http://127.0.0.1"+strings.TrimPrefix(srv.URL, "http://127.0.0.1"), strings.Repeat("t", 30))
	var wg sync.WaitGroup
	n, err := j.once(&wg)
	wg.Wait()
	if err != nil || n != 3 {
		t.Fatalf("n=%d err=%v", n, err)
	}
	by := map[string]joinResult{}
	for _, r := range results {
		by[r.ID] = r
	}
	if !by["c1"].OK || !strings.Contains(by["c2"].Error, "secondary server") || by["c3"].OK {
		t.Fatalf("results %+v", by)
	}
	for _, h := range auth {
		if h != "Bearer "+strings.Repeat("t", 30) {
			t.Fatalf("auth header %q", h)
		}
	}
}
