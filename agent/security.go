package main

import (
	"bufio"
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// deriveKey: the "gsm-agent:" label is a fixed derivation constant from before the rename, kept so that the
// files already in quarantine stay readable. It never appears outside this computation.
func deriveKey(s string) []byte {
	h := sha256.Sum256([]byte("gsm-agent:" + s))
	return h[:]
}

type detection struct {
	Path      string `json:"path"`
	Signature string `json:"signature"`
	Sha256    string `json:"sha256"`
}

// scanMalware runs ClamAV on the volume (read-only) and returns the infected files with their
// path relative to the site.
func (a *Agent) scanMalware(slug string) ([]detection, error) {
	vol, err := a.volumePath(slug)
	if err != nil {
		return nil, err
	}
	r, err := a.run.Run(Cmd{Name: "clamscan", Args: []string{"-r", "-i", "--no-summary", "--max-filesize=50M", "--max-scansize=200M", vol}, Timeout: 3 * time.Hour, Background: true})
	if err != nil {
		return nil, err
	}
	if r.ExitCode > 1 { // 0 clean, 1 infected found, 2 error
		return nil, errors.New("clamscan: " + strings.TrimSpace(string(r.Stderr)))
	}
	return parseClamscan(r.Stdout, vol), nil
}

func parseClamscan(out []byte, root string) []detection {
	res := []detection{}
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasSuffix(line, " FOUND") {
			continue
		}
		i := strings.LastIndex(line, ": ")
		if i < 0 {
			continue
		}
		full := line[:i]
		sig := strings.TrimSuffix(line[i+2:], " FOUND")
		rel := "/" + strings.TrimPrefix(strings.TrimPrefix(full, root), "/")
		sum := ""
		if b, err := os.ReadFile(full); err == nil {
			h := sha256.Sum256(b)
			sum = hex.EncodeToString(h[:])
		}
		res = append(res, detection{Path: rel, Signature: sig, Sha256: sum})
	}
	return res
}

// quarantine moves a file out of the served tree into encrypted storage (AES-256-GCM).
func (a *Agent) quarantine(slug, p string) (string, error) {
	vol, err := a.volumePath(slug)
	if err != nil {
		return "", err
	}
	data, err := fsRead(vol, p, 200<<20)
	if err != nil {
		return "", err
	}
	id := make([]byte, 16)
	_, _ = rand.Read(id)
	ref := hex.EncodeToString(id)
	enc, err := seal(a.cfg.QuarantineKey, data)
	if err != nil {
		return "", err
	}
	dir := filepath.Join(a.cfg.DataDir, "quarantine")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(dir, ref+".bin"), enc, 0o600); err != nil {
		return "", err
	}
	full, _ := resolve(vol, p)
	if err := os.Remove(full); err != nil {
		return "", err
	}
	return ref, nil
}

func (a *Agent) restoreQuarantined(slug, ref, p string) error {
	if !regexpHex.MatchString(ref) {
		return errors.New("invalid quarantine reference")
	}
	vol, err := a.volumePath(slug)
	if err != nil {
		return err
	}
	enc, err := os.ReadFile(filepath.Join(a.cfg.DataDir, "quarantine", ref+".bin"))
	if err != nil {
		return err
	}
	data, err := open(a.cfg.QuarantineKey, enc)
	if err != nil {
		return err
	}
	if err := fsWrite(vol, p, data, a.cfg.SiteUID); err != nil {
		return err
	}
	return os.Remove(filepath.Join(a.cfg.DataDir, "quarantine", ref+".bin"))
}

func seal(key, plain []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	_, _ = rand.Read(nonce)
	return gcm.Seal(nonce, nonce, plain, nil), nil
}

func open(key, enc []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(enc) < gcm.NonceSize() {
		return nil, errors.New("corrupted quarantine file")
	}
	return gcm.Open(nil, enc[:gcm.NonceSize()], enc[gcm.NonceSize():], nil)
}
