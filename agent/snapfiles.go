package main

// Browsing a backup and restoring a single file or folder from it (self-service restore).

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// filesRoot is the directory of the site files inside a snapshot (the volume path at backup time).
func filesRoot(s snapshotInfo) (string, error) {
	for _, p := range s.Paths {
		if !strings.HasSuffix(p, "/db.sql") && !strings.HasSuffix(p, "/"+pgDumpName) {
			return p, nil
		}
	}
	return "", errors.New("snapshot without site files")
}

func cleanRel(p string) (string, error) {
	if strings.ContainsRune(p, 0) {
		return "", errors.New("invalid path")
	}
	c := path.Clean("/" + p)
	return c, nil
}

// snapshotList lists one directory of a snapshot (direct children only).
func (a *Agent) snapshotList(ref, p string, t *Target) ([]fileEntry, error) {
	if !regexpHex.MatchString(ref) {
		return nil, errors.New("invalid snapshot reference")
	}
	rel, err := cleanRel(p)
	if err != nil {
		return nil, err
	}
	tg, err := a.target(t)
	if err != nil {
		return nil, err
	}
	snap, err := a.snapshot(tg, ref)
	if err != nil {
		return nil, err
	}
	root, err := filesRoot(snap)
	if err != nil {
		return nil, err
	}
	dir := strings.TrimSuffix(root+rel, "/")
	out, err := a.restic(tg, 5*time.Minute, "ls", "--json", ref, dir)
	if err != nil {
		return nil, err
	}
	list := []fileEntry{}
	sc := bufio.NewScanner(bytes.NewReader(out))
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		var n struct {
			StructType string    `json:"struct_type"`
			Name       string    `json:"name"`
			Type       string    `json:"type"`
			Path       string    `json:"path"`
			Size       int64     `json:"size"`
			Mtime      time.Time `json:"mtime"`
		}
		if json.Unmarshal(sc.Bytes(), &n) != nil || n.StructType != "node" || path.Dir(n.Path) != dir {
			continue
		}
		typ := "file"
		if n.Type == "dir" {
			typ = "dir"
		} else if n.Type != "file" {
			continue
		}
		list = append(list, fileEntry{Name: n.Name, Type: typ, Size: n.Size, Mtime: n.Mtime.UTC().Format(time.RFC3339)})
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].Type != list[j].Type {
			return list[i].Type == "dir"
		}
		return list[i].Name < list[j].Name
	})
	return list, nil
}

// restorePath puts one file or folder of a snapshot back in place in the site (the panel takes a
// backup of the current state first). Other files are not touched.
func (a *Agent) restorePath(slug, ref, p string, t *Target) error {
	if !regexpHex.MatchString(ref) {
		return errors.New("invalid snapshot reference")
	}
	rel, err := cleanRel(p)
	if err != nil {
		return err
	}
	if rel == "/" {
		return errors.New("use the full restore for the whole site")
	}
	vol, err := a.volumePath(slug)
	if err != nil {
		return err
	}
	dst, err := resolve(vol, rel)
	if err != nil {
		return err
	}
	tg, err := a.target(t)
	if err != nil {
		return err
	}
	snap, err := a.snapshot(tg, ref)
	if err != nil {
		return err
	}
	root, err := filesRoot(snap)
	if err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(filepath.Join(a.cfg.DataDir, "agent"), "restore-path-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	if _, err := a.restic(tg, 3*time.Hour, "restore", ref, "--target", tmp, "--include", root+rel); err != nil {
		return err
	}
	src := filepath.Join(tmp, filepath.FromSlash(root+rel))
	fi, err := os.Lstat(src)
	if err != nil {
		return errors.New("path not found in this backup")
	}
	if err := makeParents(filepath.Dir(src), filepath.Dir(dst)); err != nil {
		return err
	}
	if fi.IsDir() {
		if err := os.RemoveAll(dst); err != nil {
			return err
		}
		if err := os.MkdirAll(dst, fi.Mode().Perm()); err != nil {
			return err
		}
		if err := copyDirAccess(src, dst); err != nil {
			return err
		}
		return copyTree(src, dst, nil)
	}
	if !fi.Mode().IsRegular() {
		return errors.New("only files and folders can be restored")
	}
	if err := copyFile(src, dst, fi.Mode().Perm()); err != nil {
		return err
	}
	uid, gid := ownerOf(fi)
	_ = os.Lchown(dst, uid, gid)
	return nil
}

// makeParents creates the folders above a restored path that are missing, as they were in the backup: made by root,
// they would refuse the site's own writes.
func makeParents(src, dst string) error {
	if _, err := os.Lstat(dst); err == nil {
		return nil
	}
	if err := makeParents(filepath.Dir(src), filepath.Dir(dst)); err != nil {
		return err
	}
	if err := os.Mkdir(dst, 0o755); err != nil {
		return err
	}
	return copyDirAccess(src, dst)
}
