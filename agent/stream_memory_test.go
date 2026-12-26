package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestQuarantineBlocks(t *testing.T) {
	key := bytes.Repeat([]byte{7}, 32)
	for _, n := range []int{0, 1, quarantineBlock - 1, quarantineBlock, quarantineBlock + 1, 3 * quarantineBlock} {
		plain := make([]byte, n)
		rand.Read(plain)
		var enc, back bytes.Buffer
		if err := sealStream(key, &enc, bytes.NewReader(plain)); err != nil {
			t.Fatal(err)
		}
		sealed := enc.Bytes()
		if err := openSealed(key, &back, bytes.NewReader(sealed)); err != nil || !bytes.Equal(back.Bytes(), plain) {
			t.Fatalf("%d bytes: %v", n, err)
		}
		refused := func(what string, b []byte) {
			if openSealed(key, io.Discard, bytes.NewReader(b)) == nil {
				t.Fatalf("%d bytes, %s: accepted", n, what)
			}
		}
		refused("last byte cut", sealed[:len(sealed)-1])
		head, block := len(quarantineMagic)+quarantineSalt, quarantineBlock+16
		refused("no block left", sealed[:head])
		bad := bytes.Clone(sealed)
		bad[len(bad)-1] ^= 1
		refused("byte changed", bad)
		if len(sealed) > head+block {
			refused("cut between two blocks", sealed[:head+block])
			if len(sealed) >= head+2*block {
				swap := append(bytes.Clone(sealed[:head]), sealed[head+block:head+2*block]...)
				swap = append(append(swap, sealed[head:head+block]...), sealed[head+2*block:]...)
				refused("blocks swapped", swap)
			}
		}
	}
}

// A file quarantined by a former version is still restored.
func TestQuarantineFormerFormat(t *testing.T) {
	key := bytes.Repeat([]byte{9}, 32)
	gcm, err := newGCM(key)
	if err != nil {
		t.Fatal(err)
	}
	for _, plain := range []string{"", "<?php eval($_POST[1]);"} {
		nonce := make([]byte, gcm.NonceSize())
		rand.Read(nonce)
		var out bytes.Buffer
		if err := openSealed(key, &out, bytes.NewReader(gcm.Seal(nonce, nonce, []byte(plain), nil))); err != nil || out.String() != plain {
			t.Fatalf("%q %v", out.String(), err)
		}
	}
	if openSealed(key, io.Discard, strings.NewReader("short")) == nil {
		t.Fatal("damaged file accepted")
	}
}

func TestCommandOutputBounded(t *testing.T) {
	_, err := execRunner{}.Run(Cmd{Name: "sh", Args: []string{"-c", "yes"}, Timeout: 30 * time.Second})
	if err == nil || !strings.Contains(err.Error(), "output too large") {
		t.Fatalf("%v", err)
	}
}

func TestLineFeed(t *testing.T) {
	var got []string
	w := &lineFeed{line: func(l string) { got = append(got, l) }}
	for _, p := range []string{"a", "b\ncd\n\ne", strings.Repeat("x", maxLine), "y\nlast"} {
		if n, err := w.Write([]byte(p)); err != nil || n != len(p) {
			t.Fatal(n, err)
		}
	}
	w.flush()
	if strings.Join(got, "|") != "ab|cd||last" {
		t.Fatalf("%q", got)
	}
}

func TestSettingsFileBounded(t *testing.T) {
	p := filepath.Join(t.TempDir(), "wp-config.php")
	if err := os.WriteFile(p, make([]byte, maxSettingsFile+1), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readFileNoFollow(p); err == nil {
		t.Fatal("oversized settings file read")
	}
	os.Truncate(p, maxSettingsFile)
	if b, err := readFileNoFollow(p); err != nil || len(b) != maxSettingsFile {
		t.Fatal(err)
	}
}

func uploadArgs(fields map[string]interface{}, data []byte) []byte {
	h := sha256.Sum256(data)
	fields["size"], fields["sha256"] = len(data), hex.EncodeToString(h[:])
	b, _ := json.Marshal(fields)
	return b
}

func TestUpload(t *testing.T) {
	a, fr, vol := newTestAgent(t)
	srv := httptest.NewServer(a.handler())
	defer srv.Close()
	send := func(token, method string, args, body []byte) reply {
		head, _ := json.Marshal(map[string]interface{}{"method": method, "args": json.RawMessage(args)})
		req, _ := http.NewRequest("POST", srv.URL+"/v1/upload", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Navirack-Call", base64.RawURLEncoding.EncodeToString(head))
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var r reply
		json.NewDecoder(res.Body).Decode(&r)
		return r
	}
	data := make([]byte, 3<<20)
	rand.Read(data)
	file := func() map[string]interface{} {
		return map[string]interface{}{"envSlug": "boutique", "path": "/big.bin"}
	}
	if r := send("wrong", "fsWrite", uploadArgs(file(), data), data); r.OK {
		t.Fatal("no token")
	}
	if r := send(a.cfg.Token, "fsWrite", uploadArgs(file(), data), data); !r.OK {
		t.Fatal(r.Error)
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "big.bin")); !bytes.Equal(b, data) {
		t.Fatal("content differs")
	}
	// Cut, longer, or changed on the way: refused, and the file in place stays as it was.
	changed := bytes.Clone(data)
	changed[5] ^= 1
	for _, body := range [][]byte{data[:100], append(bytes.Clone(data), 'x'), changed} {
		if r := send(a.cfg.Token, "fsWrite", uploadArgs(file(), data), body); r.OK {
			t.Fatal("damaged upload accepted")
		}
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "big.bin")); !bytes.Equal(b, data) {
		t.Fatal("file replaced by a damaged one")
	}
	if r := send(a.cfg.Token, "fsWrite", uploadArgs(map[string]interface{}{"envSlug": "boutique", "path": "/../../out"}, data), data); r.OK {
		if _, err := os.Stat(filepath.Join(filepath.Dir(vol), "out")); err == nil {
			t.Fatal("written outside the site")
		}
	}
	if r := send(a.cfg.Token, "exec", uploadArgs(file(), data), data); r.OK {
		t.Fatal("any method accepted")
	}
	sql := []byte("CREATE TABLE t (a int);")
	if r := send(a.cfg.Token, "importDatabase", uploadArgs(map[string]interface{}{"dbName": "db_acme", "dbUser": "u_acme", "dbPassword": "pw"}, sql), sql); !r.OK || fr.imported["db_acme"] != string(sql) {
		t.Fatalf("%v %q", r.Error, fr.imported["db_acme"])
	}
	if left, _ := filepath.Glob(filepath.Join(a.cfg.DataDir, "agent", "upload-*")); len(left) > 0 {
		t.Fatal("temporary files left")
	}
}

func TestJoinedUpload(t *testing.T) {
	a, _, vol := newTestAgent(t)
	data := []byte("hello from the panel")
	ticket := strings.Repeat("a", 43)
	panel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/agent/upload/"+ticket || r.Header.Get("Authorization") != "Bearer "+strings.Repeat("t", 32) {
			w.WriteHeader(404)
			return
		}
		w.Write(data)
	}))
	defer panel.Close()
	j, err := newJoiner(a, strings.Replace(panel.URL, "127.0.0.1", "localhost", 1), strings.Repeat("t", 32))
	if err != nil {
		t.Fatal(err)
	}
	args := uploadArgs(map[string]interface{}{"envSlug": "boutique", "path": "/hello.txt"}, data)
	if err := j.uploadFrom(ticket, "fsWrite", args); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(vol, "hello.txt")); string(b) != string(data) {
		t.Fatalf("%q", b)
	}
	if j.uploadFrom(strings.Repeat("b", 43), "fsWrite", args) == nil || j.uploadFrom("../../x", "fsWrite", args) == nil {
		t.Fatal("unknown ticket accepted")
	}
}
