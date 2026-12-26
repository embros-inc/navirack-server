package main

// Files sent from a browser, in pieces, for an import. They are written straight on the site's own server, outside its
// web root (an export of the database must never be reachable from the web), and a transfer cut short goes on from the
// last byte received.

import (
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

var uploadIDRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

// uploadKept is how long a file waits for its import, or for the rest of itself, once nothing more arrives.
const uploadKept = 3 * 24 * time.Hour

func (a *Agent) uploadDir() string { return filepath.Join(a.cfg.DataDir, "agent", "uploads") }

func (a *Agent) uploadFile(slug, id string) (string, error) {
	if err := checkSlug(slug); err != nil {
		return "", err
	}
	if !uploadIDRe.MatchString(id) {
		return "", errors.New("invalid upload")
	}
	return filepath.Join(a.uploadDir(), slug, id), nil
}

// uploadPath is the file of a finished upload of this site.
func (a *Agent) uploadPath(slug, id string) (string, error) {
	p, err := a.uploadFile(slug, id)
	if err != nil {
		return "", err
	}
	if !fileExists(p) {
		return "", errUploadGone
	}
	return p, nil
}

// uploadStart prepares the file, after checking that the disk can hold it.
func (a *Agent) uploadStart(slug, id string, size int64) error {
	p, err := a.uploadFile(slug, id)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	if free, err := freeBytes(filepath.Dir(p)); err == nil && free-a.uploadsToCome() < size+importReserve {
		return errNoUploadRoom
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	a.expected.Store(p, size)
	return f.Close()
}

var (
	errNoUploadRoom = errors.New("not enough free disk on the server for this file")
	errUploadGone   = errors.New("the file sent is no longer on the server: send it again")
)

// uploadsToCome is what the transfers under way still have to write. A file only announced, or left halfway, holds no
// room; neither do those begun before the agent started: uploadPiece checks the disk again anyway.
func (a *Agent) uploadsToCome() (left int64) {
	a.expected.Range(func(p, size any) bool {
		fi, err := os.Stat(p.(string))
		if err != nil || fi.Size() >= size.(int64) {
			a.expected.Delete(p)
			return true
		}
		if fi.Size() > 0 && time.Since(fi.ModTime()) < time.Hour {
			left += size.(int64) - fi.Size()
		}
		return true
	})
	return left
}

// uploadPiece writes a piece at its place and returns what the file holds. A piece that does not follow the last one is
// not written: the size returned says where to go on from.
func (a *Agent) uploadPiece(slug, id string, offset int64, data []byte) (int64, error) {
	p, err := a.uploadPath(slug, id)
	if err != nil {
		return 0, err
	}
	f, err := os.OpenFile(p, os.O_WRONLY, 0)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	size, err := f.Seek(0, io.SeekEnd)
	if err != nil || size != offset {
		return size, err
	}
	if free, err := freeBytes(filepath.Dir(p)); err == nil && free < int64(len(data))+importReserve/2 {
		return size, errNoUploadRoom
	}
	n, err := f.Write(data)
	if err != nil {
		_ = f.Truncate(size) // half a piece: sent again whole
		return size, err
	}
	return size + int64(n), nil
}

func (a *Agent) uploadDrop(slug, id string) error {
	p, err := a.uploadFile(slug, id)
	if err != nil {
		return err
	}
	a.expected.Delete(p)
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// sweepUploads removes the files nobody came back for.
func (a *Agent) sweepUploads(now time.Time) {
	found, _ := filepath.Glob(filepath.Join(a.uploadDir(), "*", "*"))
	for _, p := range found {
		if fi, err := os.Stat(p); err == nil && now.Sub(fi.ModTime()) > uploadKept && os.Remove(p) == nil {
			log.Printf("upload never used, removed: %s", p)
		}
	}
}

func (a *Agent) sweepUploadsLoop() {
	for {
		a.sweepUploads(time.Now())
		time.Sleep(6 * time.Hour)
	}
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }
