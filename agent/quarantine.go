package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// Quarantined files are encrypted one block at a time (AES-256-GCM), so that a large one never sits in the agent's
// memory. Each file has its own key, derived from the server's; the block number and an "end" mark are part of each
// block's nonce, so blocks cannot be reordered, removed or cut off without being noticed.
// Layout: magic, 16-byte salt, then sealed blocks of quarantineBlock bytes (the last one may be shorter).

const (
	quarantineBlock = 1 << 20
	maxQuarantine   = 200 << 20
	// Files quarantined by former versions hold a single sealed block: opened whole, as they were written.
	quarantineSalt = 16
)

var quarantineMagic = []byte("NVQUAR02")

func (a *Agent) quarantineFile(ref string) string {
	return filepath.Join(a.cfg.DataDir, "quarantine", ref+".bin")
}

// quarantine moves a file out of the served tree into encrypted storage.
func (a *Agent) quarantine(slug, p string) (string, error) {
	vol, err := a.volumePath(slug)
	if err != nil {
		return "", err
	}
	root, rel, err := openSite(vol, p)
	if err != nil {
		return "", err
	}
	defer root.Close()
	src, fi, err := openSiteFile(root, rel)
	if err != nil {
		return "", errors.New("not a regular file")
	}
	defer src.Close()
	if fi.Size() > maxQuarantine {
		return "", fmt.Errorf("file larger than %d MB", maxQuarantine>>20)
	}
	id := make([]byte, 16)
	if _, err := rand.Read(id); err != nil {
		return "", err
	}
	ref := hex.EncodeToString(id)
	if err := os.MkdirAll(filepath.Join(a.cfg.DataDir, "quarantine"), 0o700); err != nil {
		return "", err
	}
	dst, err := os.OpenFile(a.quarantineFile(ref), os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	err = sealStream(a.cfg.QuarantineKey, dst, io.LimitReader(src, maxQuarantine))
	if cerr := dst.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = root.Remove(rel)
	}
	if err != nil {
		os.Remove(a.quarantineFile(ref))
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
	src, err := os.Open(a.quarantineFile(ref))
	if err != nil {
		return err
	}
	defer src.Close()
	if err := fsWriteWith(vol, p, a.cfg.SiteUID, func(w io.Writer) error { return openSealed(a.cfg.QuarantineKey, w, src) }); err != nil {
		return err
	}
	return os.Remove(a.quarantineFile(ref))
}

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func quarantineCipher(key, salt []byte) (cipher.AEAD, error) {
	m := hmac.New(sha256.New, key)
	m.Write(quarantineMagic)
	m.Write(salt)
	return newGCM(m.Sum(nil))
}

func blockNonce(n uint32, last bool) []byte {
	b := make([]byte, 12)
	binary.BigEndian.PutUint32(b[7:], n)
	if last {
		b[11] = 1
	}
	return b
}

func sealStream(key []byte, w io.Writer, r io.Reader) error {
	salt := make([]byte, quarantineSalt)
	if _, err := rand.Read(salt); err != nil {
		return err
	}
	gcm, err := quarantineCipher(key, salt)
	if err != nil {
		return err
	}
	if _, err := w.Write(append(bytes.Clone(quarantineMagic), salt...)); err != nil {
		return err
	}
	return eachBlock(r, quarantineBlock, func(n uint32, last bool, b []byte) error {
		_, err := w.Write(gcm.Seal(nil, blockNonce(n, last), b, nil))
		return err
	})
}

// openSealed writes the clear bytes to w. They are only to be trusted once it returns without error.
func openSealed(key []byte, w io.Writer, r io.Reader) error {
	head := make([]byte, len(quarantineMagic)+quarantineSalt)
	n, err := io.ReadFull(r, head)
	if err != nil && !errors.Is(err, io.ErrUnexpectedEOF) {
		return errors.New("corrupted quarantine file")
	}
	if n < len(head) || !bytes.HasPrefix(head, quarantineMagic) {
		return openWhole(key, w, io.MultiReader(bytes.NewReader(head[:n]), r))
	}
	gcm, err := quarantineCipher(key, head[len(quarantineMagic):])
	if err != nil {
		return err
	}
	return eachBlock(r, quarantineBlock+gcm.Overhead(), func(n uint32, last bool, b []byte) error {
		clear, err := gcm.Open(nil, blockNonce(n, last), b, nil)
		if err != nil {
			return errors.New("corrupted quarantine file")
		}
		_, err = w.Write(clear)
		return err
	})
}

// openWhole opens a file quarantined by a former version: nonce, then a single sealed block.
func openWhole(key []byte, w io.Writer, r io.Reader) error {
	gcm, err := newGCM(key)
	if err != nil {
		return err
	}
	enc, err := io.ReadAll(io.LimitReader(r, maxQuarantine+1<<10))
	if err != nil {
		return err
	}
	if len(enc) < gcm.NonceSize() {
		return errors.New("corrupted quarantine file")
	}
	clear, err := gcm.Open(enc[gcm.NonceSize():gcm.NonceSize()], enc[:gcm.NonceSize()], enc[gcm.NonceSize():], nil)
	if err != nil {
		return errors.New("corrupted quarantine file")
	}
	_, err = w.Write(clear)
	return err
}

// eachBlock calls fn on every block of size bytes, telling which one is the last (always one, even for an empty input).
func eachBlock(r io.Reader, size int, fn func(n uint32, last bool, b []byte) error) error {
	cur, next := make([]byte, size), make([]byte, size)
	read := func(b []byte) (int, error) {
		n, err := io.ReadFull(r, b)
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			err = nil
		}
		return n, err
	}
	have, err := read(cur)
	for n := uint32(0); err == nil; n++ {
		var ahead int
		if have == size {
			if ahead, err = read(next); err != nil {
				return err
			}
		}
		if err = fn(n, ahead == 0, cur[:have]); err != nil || ahead == 0 {
			return err
		}
		cur, next, have = next, cur, ahead
	}
	return err
}
