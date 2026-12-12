package main

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRootTerminalRoundTrip(t *testing.T) {
	a, _, _ := newTestAgent(t)
	sid := "session_0123456789abcdef"
	call := func(m string, x termArgs) (map[string]interface{}, error) {
		raw, _ := json.Marshal(x)
		r, err := a.dispatch(m, raw)
		if r == nil {
			return nil, err
		}
		return r.(map[string]interface{}), err
	}
	if _, err := call("termOpen", termArgs{Session: "bad"}); err == nil {
		t.Fatal("invalid session id accepted")
	}
	if _, err := call("termOpen", termArgs{Session: sid, Cols: 100, Rows: 30}); err != nil {
		t.Fatal(err)
	}
	if _, err := call("termOpen", termArgs{Session: sid}); err == nil {
		t.Fatal("same session opened twice")
	}
	in := base64.StdEncoding.EncodeToString([]byte("echo navi$((40+2))rack; stty size\n"))
	var out strings.Builder
	r, _ := call("termIO", termArgs{Session: sid, Input: in, WaitMs: 2000})
	for i := 0; i < 20 && !strings.Contains(out.String(), "navi42rack"); i++ {
		b, _ := base64.StdEncoding.DecodeString(r["output"].(string))
		out.Write(b)
		if strings.Contains(out.String(), "navi42rack") {
			break
		}
		r, _ = call("termIO", termArgs{Session: sid, WaitMs: 1000})
	}
	if !strings.Contains(out.String(), "navi42rack") {
		t.Fatalf("output: %q", out.String())
	}
	call("termIO", termArgs{Session: sid, Input: base64.StdEncoding.EncodeToString([]byte("exit 7\n")), WaitMs: 100})
	closed := false
	for i := 0; i < 50 && !closed; i++ {
		r, _ = call("termIO", termArgs{Session: sid, WaitMs: 500})
		closed = r["closed"] == true
	}
	if !closed {
		t.Fatal("session not closed after exit")
	}
	// Switched off by the server's owner.
	os.WriteFile(filepath.Join(a.cfg.DataDir, "root-terminal.off"), nil, 0o600)
	if _, err := call("termOpen", termArgs{Session: sid + "x"}); err == nil || !strings.Contains(err.Error(), "switched off") {
		t.Fatalf("switch ignored: %v", err)
	}
	if r, _ := call("termAllowed", termArgs{}); r["allowed"] != false {
		t.Fatal("termAllowed should say false")
	}
	time.Sleep(10 * time.Millisecond)
}
