package main

// Backups of the hosted mailboxes, apart from those of the sites. The panel keeps a compressed copy of each mailbox in
// mail-work/backups/<mailbox>: messages/<ab>/<sha256>.eml.gz (one file per message, named after its content) and
// manifest.json (folders, flags, dates). The agent turns that folder into a snapshot, and brings messages of a snapshot
// back into a new folder of mail-work, from which the panel puts them into the mailbox.

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	mailAddressRe = regexp.MustCompile(`^[a-z0-9._+-]{1,64}@[a-z0-9.-]{1,253}$`)
	mailFileRe    = regexp.MustCompile(`^([0-9a-f]{2})[0-9a-f]{62}$`)
)

// mailIncludeMax: above this number of messages, the whole snapshot is read instead of naming each file.
const mailIncludeMax = 500

func (a *Agent) mailWorkDir() string { return filepath.Join(a.cfg.DataDir, "mail-work") }

func (a *Agent) mailBackup(mailbox int, address string, t *Target) (snapshotResult, error) {
	if mailbox <= 0 || !mailAddressRe.MatchString(address) {
		return snapshotResult{}, errors.New("invalid mailbox")
	}
	dir := filepath.Join(a.mailWorkDir(), "backups", strconv.Itoa(mailbox))
	if _, err := os.Stat(filepath.Join(dir, "manifest.json")); err != nil {
		return snapshotResult{}, fmt.Errorf("copy of the mailbox not found: %v", err)
	}
	tg, err := a.target(t)
	if err != nil {
		return snapshotResult{}, err
	}
	out, err := a.restic(tg, 6*time.Hour, "backup", "--json", "--host", "navirack", "--tag", "navirack-mail", "--tag", "mailbox="+address, dir)
	if err != nil {
		return snapshotResult{}, err
	}
	return parseSummary(out)
}

type mailRestoreResult struct {
	// Dir is the folder of mail-work holding manifest.json and messages/. The panel deletes it when it is done.
	Dir string `json:"dir"`
}

// mailRestore brings messages of a snapshot back (all of them when none is named).
func (a *Agent) mailRestore(ref string, hashes []string, t *Target) (res mailRestoreResult, err error) {
	if !regexpHex.MatchString(ref) {
		return res, errors.New("invalid snapshot reference")
	}
	for _, f := range hashes {
		if !mailFileRe.MatchString(f) {
			return res, fmt.Errorf("invalid message reference %q", f)
		}
	}
	tg, err := a.target(t)
	if err != nil {
		return res, err
	}
	snap, err := a.snapshot(tg, ref)
	if err != nil {
		return res, err
	}
	if len(snap.Paths) != 1 || filepath.Base(filepath.Dir(snap.Paths[0])) != "backups" {
		return res, errors.New("this backup is not one of a mailbox")
	}
	root := snap.Paths[0]
	work, err := os.Stat(a.mailWorkDir())
	if err != nil {
		return res, err
	}
	args := []string{"restore", ref}
	if len(hashes) > 0 && len(hashes) <= mailIncludeMax {
		for _, f := range hashes {
			args = append(args, "--include", root+"/messages/"+f[:2]+"/"+f+".eml.gz")
		}
	} else if size, err := a.snapshotSize(tg, ref); err == nil {
		if free, err := freeBytes(a.mailWorkDir()); err == nil && free < size+size/10+(512<<20) {
			return res, fmt.Errorf("not enough free disk to restore: %d MB needed, %d MB free", (size+size/10)>>20+512, free>>20)
		}
	}
	tmp, err := os.MkdirTemp(a.mailWorkDir(), "restore-")
	if err != nil {
		return res, err
	}
	defer func() {
		if err != nil {
			_ = os.RemoveAll(tmp)
		}
	}()
	if _, err = a.restic(tg, 6*time.Hour, append(args, "--target", tmp+"/raw")...); err != nil {
		return res, err
	}
	if err = os.Rename(filepath.Join(tmp, "raw", root), filepath.Join(tmp, "mailbox")); err != nil {
		return res, errors.New("messages not found in this backup")
	}
	if err = os.RemoveAll(filepath.Join(tmp, "raw")); err != nil {
		return res, err
	}
	// The panel reads and deletes them: they belong to it, like the folder they are in.
	uid, gid := ownerOf(work)
	if err = filepath.WalkDir(tmp, func(p string, _ fs.DirEntry, werr error) error {
		if werr != nil {
			return werr
		}
		return os.Lchown(p, uid, gid)
	}); err != nil {
		return res, err
	}
	return mailRestoreResult{Dir: strings.TrimPrefix(tmp, a.mailWorkDir()+"/") + "/mailbox"}, nil
}
