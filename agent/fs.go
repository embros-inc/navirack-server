package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type fileEntry struct {
	Name  string `json:"name"`
	Type  string `json:"type"`
	Size  int64  `json:"size"`
	Mtime string `json:"mtime"`
}

// resolve maps a panel path ("/wp-content/x.php") onto the volume and refuses anything that leaves
// it, including through symbolic links (checked on the deepest existing ancestor).
func resolve(root, p string) (string, error) {
	if strings.ContainsRune(p, 0) {
		return "", errors.New("invalid path")
	}
	clean := path.Clean("/" + p)
	full := filepath.Join(root, filepath.FromSlash(clean))
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", err
	}
	probe := full
	for {
		if _, err := os.Lstat(probe); err == nil {
			break
		}
		parent := filepath.Dir(probe)
		if parent == probe {
			break
		}
		probe = parent
	}
	real, err := filepath.EvalSymlinks(probe)
	if err != nil {
		return "", err
	}
	if real != realRoot && !strings.HasPrefix(real, realRoot+string(os.PathSeparator)) {
		return "", errors.New("path outside the site")
	}
	return full, nil
}

func (a *Agent) fsPath(slug, p string) (string, error) {
	root, err := a.volumePath(slug)
	if err != nil {
		return "", err
	}
	return resolve(root, p)
}

func entryOf(fi os.FileInfo) fileEntry {
	t := "file"
	if fi.IsDir() {
		t = "dir"
	}
	return fileEntry{Name: fi.Name(), Type: t, Size: fi.Size(), Mtime: fi.ModTime().UTC().Format(time.RFC3339)}
}

func fsList(root, p string) ([]fileEntry, error) {
	full, err := resolve(root, p)
	if err != nil {
		return nil, err
	}
	des, err := os.ReadDir(full)
	if err != nil {
		return nil, err
	}
	out := []fileEntry{}
	for _, d := range des {
		fi, err := d.Info()
		if err != nil || fi.Mode()&os.ModeSymlink != 0 {
			continue // symbolic links are not shown nor followed
		}
		out = append(out, entryOf(fi))
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Type != out[j].Type {
			return out[i].Type == "dir"
		}
		return out[i].Name < out[j].Name
	})
	return out, nil
}

func fsRead(root, p string, max int64) ([]byte, error) {
	full, err := resolve(root, p)
	if err != nil {
		return nil, err
	}
	if fi, err := os.Lstat(full); err != nil {
		return nil, err
	} else if !fi.Mode().IsRegular() {
		return nil, errors.New("not a regular file")
	}
	f, fi, err := openRegularNoFollow(full)
	if err != nil {
		return nil, errors.New("not a regular file")
	}
	defer f.Close()
	if fi.Size() > max {
		return nil, fmt.Errorf("file larger than %d MB", max>>20)
	}
	return io.ReadAll(io.LimitReader(f, max+1))
}

// fsWrite writes atomically (temporary file + rename) and gives the file to the site user.
func fsWrite(root, p string, data []byte, uid int) error {
	return fsWriteFrom(root, p, bytes.NewReader(data), uid)
}

func fsWriteFrom(root, p string, r io.Reader, uid int) error {
	return fsWriteWith(root, p, uid, func(w io.Writer) error { _, err := io.Copy(w, r); return err })
}

// fsWriteWith does the same with content produced as it is written. The file in place is only replaced once fill succeeds.
func fsWriteWith(root, p string, uid int, fill func(w io.Writer) error) error {
	full, err := resolve(root, p)
	if err != nil {
		return err
	}
	if fi, err := os.Lstat(full); err == nil && !fi.Mode().IsRegular() {
		return errors.New("not a regular file")
	}
	tmp, err := os.CreateTemp(filepath.Dir(full), ".navirack-write-*")
	if err != nil {
		return err
	}
	err = fill(tmp)
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		_ = os.Chmod(tmp.Name(), 0o644)
		_ = os.Lchown(tmp.Name(), uid, uid)
		err = os.Rename(tmp.Name(), full)
	}
	if err != nil {
		os.Remove(tmp.Name())
	}
	return err
}

func fsMkdir(root, p string, uid int) error {
	full, err := resolve(root, p)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(full, 0o755); err != nil {
		return err
	}
	_ = os.Lchown(full, uid, uid)
	return nil
}

func fsRename(root, from, to string) error {
	f, err := resolve(root, from)
	if err != nil {
		return err
	}
	t, err := resolve(root, to)
	if err != nil {
		return err
	}
	if _, err := os.Lstat(t); err == nil {
		return errors.New("destination already exists")
	}
	return os.Rename(f, t)
}

func fsDelete(root, p string) error {
	full, err := resolve(root, p)
	if err != nil {
		return err
	}
	if rr, _ := filepath.EvalSymlinks(root); full == root || full == rr {
		return errors.New("the site root cannot be deleted")
	}
	return os.RemoveAll(full)
}

func fsStat(root, p string) (*fileEntry, error) {
	full, err := resolve(root, p)
	if err != nil {
		return nil, err
	}
	fi, err := os.Lstat(full)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	e := entryOf(fi)
	return &e, nil
}

// copyTree copies src into dst (dst emptied first unless keep is set), preserving modes, owners,
// times and symbolic links; `exclude` holds paths relative to src that are left untouched in dst.
func copyTree(src, dst string, exclude map[string]bool) error {
	return filepath.Walk(src, func(p string, fi os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		if rel == "." {
			return nil
		}
		if exclude[filepath.ToSlash(rel)] {
			if fi.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		target := filepath.Join(dst, rel)
		uid, gid := ownerOf(fi)
		switch {
		case fi.Mode()&os.ModeSymlink != 0:
			link, err := os.Readlink(p)
			if err != nil {
				return err
			}
			_ = os.RemoveAll(target)
			if err := os.Symlink(link, target); err != nil {
				return err
			}
			_ = os.Lchown(target, uid, gid)
		case fi.IsDir():
			if err := os.MkdirAll(target, fi.Mode().Perm()); err != nil {
				return err
			}
			if err := copyDirAccess(p, target); err != nil {
				return err
			}
		case fi.Mode().IsRegular():
			if err := copyFile(p, target, fi.Mode().Perm()); err != nil {
				return err
			}
			_ = os.Lchown(target, uid, gid)
			_ = os.Chtimes(target, fi.ModTime(), fi.ModTime())
		}
		return nil
	})
}

// copyDirAccess gives a folder the owner and the rights of another one, setgid and sticky bits included.
func copyDirAccess(src, dst string) error {
	fi, err := os.Stat(src)
	if err != nil {
		return err
	}
	uid, gid := ownerOf(fi)
	_ = os.Lchown(dst, uid, gid)
	return os.Chmod(dst, fi.Mode()&(os.ModePerm|os.ModeSetgid|os.ModeSticky))
}

func copyFile(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	_ = os.RemoveAll(dst)
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if err := out.Chmod(mode); err != nil { // the process's mask took the group's write right away
		out.Close()
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// emptyDir removes the content of dir, except the relative paths in keep.
func emptyDir(dir string, keep map[string]bool) error {
	des, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, d := range des {
		if keep[d.Name()] {
			continue
		}
		if err := os.RemoveAll(filepath.Join(dir, d.Name())); err != nil {
			return err
		}
	}
	return nil
}
