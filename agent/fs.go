package main

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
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

// openSite opens a site's volume and gives the name of a panel path inside it. The code of the site runs at the same time
// and can turn any folder into a link between two steps: everything goes through the opened root, out of which no path leads.
func openSite(vol, p string) (*os.Root, string, error) {
	if strings.ContainsRune(p, 0) {
		return nil, "", errors.New("invalid path")
	}
	rel := strings.TrimPrefix(path.Clean("/"+p), "/")
	if rel == "" {
		rel = "."
	}
	root, err := os.OpenRoot(vol)
	return root, rel, err
}

// openSiteFile opens a regular file of the volume for reading, never through a link at its own name.
func openSiteFile(root *os.Root, rel string) (*os.File, os.FileInfo, error) {
	if fi, err := root.Lstat(rel); err != nil {
		return nil, nil, err
	} else if !fi.Mode().IsRegular() {
		return nil, nil, errors.New("not a regular file")
	}
	f, err := root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK, 0) // a named pipe put there meanwhile does not hold the agent
	if err != nil {
		return nil, nil, err
	}
	fi, err := f.Stat()
	if err == nil && !fi.Mode().IsRegular() {
		err = errors.New("not a regular file")
	}
	if err != nil {
		f.Close()
		return nil, nil, err
	}
	return f, fi, nil
}

func entryOf(fi os.FileInfo) fileEntry {
	t := "file"
	if fi.IsDir() {
		t = "dir"
	}
	return fileEntry{Name: fi.Name(), Type: t, Size: fi.Size(), Mtime: fi.ModTime().UTC().Format(time.RFC3339)}
}

func fsList(vol, p string) ([]fileEntry, error) {
	root, rel, err := openSite(vol, p)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	dir, err := root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_DIRECTORY, 0)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	names, err := dir.Readdirnames(-1)
	if err != nil {
		return nil, err
	}
	out := []fileEntry{}
	for _, n := range names {
		fi, err := root.Lstat(path.Join(rel, n))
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

func fsRead(vol, p string, max int64) ([]byte, error) {
	root, rel, err := openSite(vol, p)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	f, fi, err := openSiteFile(root, rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if fi.Size() > max {
		return nil, fmt.Errorf("file larger than %d MB", max>>20)
	}
	return io.ReadAll(io.LimitReader(f, max+1))
}

// fsWrite writes atomically (temporary file + rename) and gives the file to the site user.
func fsWrite(vol, p string, data []byte, uid int) error {
	return fsWriteFrom(vol, p, bytes.NewReader(data), uid)
}

func fsWriteFrom(vol, p string, r io.Reader, uid int) error {
	return fsWriteWith(vol, p, uid, func(w io.Writer) error { _, err := io.Copy(w, r); return err })
}

// fsWriteWith does the same with content produced as it is written. The file in place is only replaced once fill succeeds.
func fsWriteWith(vol, p string, uid int, fill func(w io.Writer) error) error {
	root, rel, err := openSite(vol, p)
	if err != nil {
		return err
	}
	defer root.Close()
	if fi, err := root.Lstat(rel); err == nil && !fi.Mode().IsRegular() {
		return errors.New("not a regular file")
	}
	id := make([]byte, 8)
	if _, err := rand.Read(id); err != nil {
		return err
	}
	name := path.Join(path.Dir(rel), ".navirack-write-"+hex.EncodeToString(id))
	tmp, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	err = fill(tmp)
	if err == nil {
		_ = tmp.Chmod(0o644)
		_ = tmp.Chown(uid, uid)
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = root.Rename(name, rel)
	}
	if err != nil {
		_ = root.Remove(name)
	}
	return err
}

func fsMkdir(vol, p string, uid int) error {
	root, rel, err := openSite(vol, p)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := root.MkdirAll(rel, 0o755); err != nil {
		return err
	}
	_ = root.Lchown(rel, uid, uid)
	return nil
}

func fsRename(vol, from, to string) error {
	root, f, err := openSite(vol, from)
	if err != nil {
		return err
	}
	defer root.Close()
	if strings.ContainsRune(to, 0) {
		return errors.New("invalid path")
	}
	t := strings.TrimPrefix(path.Clean("/"+to), "/")
	if t == "" {
		return errors.New("destination already exists")
	}
	if _, err := root.Lstat(t); err == nil {
		return errors.New("destination already exists")
	}
	return root.Rename(f, t)
}

func fsDelete(vol, p string) error {
	root, rel, err := openSite(vol, p)
	if err != nil {
		return err
	}
	defer root.Close()
	if rel == "." {
		return errors.New("the site root cannot be deleted")
	}
	return root.RemoveAll(rel)
}

func fsStat(vol, p string) (*fileEntry, error) {
	root, rel, err := openSite(vol, p)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	fi, err := root.Lstat(rel)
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
// Either side can be the volume of a site whose own code is running: folders may turn into links while this goes on.
// Both are opened as roots, out of which no path leads, whatever becomes of the folders on the way.
func copyTree(src, dst string, exclude map[string]bool) error {
	from, err := os.OpenRoot(src)
	if err != nil {
		return err
	}
	defer from.Close()
	to, err := os.OpenRoot(dst)
	if err != nil {
		return err
	}
	defer to.Close()
	return copyRoots(from, to, exclude)
}

func copyRoots(from, to *os.Root, exclude map[string]bool) error {
	return copyFolder(from, to, ".", exclude)
}

// copyFolder copies what a folder holds. Names are taken as they are: sites from old hosts have some that are not UTF-8,
// which the fs package refuses. A folder is read a few names at a time.
func copyFolder(from, to *os.Root, dir string, exclude map[string]bool) error {
	f, err := from.OpenFile(dir, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_DIRECTORY, 0) // no wait on a named pipe put in its place
	if err != nil {
		return err
	}
	defer f.Close()
	var folders []string
	for {
		des, err := f.ReadDir(1024)
		for _, d := range des {
			p := path.Join(dir, d.Name())
			if exclude[p] {
				continue
			}
			isDir, err := copyEntry(from, to, p)
			if err != nil {
				return err
			}
			if isDir {
				folders = append(folders, p)
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	f.Close()
	for _, p := range folders {
		if err := copyFolder(from, to, p, exclude); err != nil {
			return err
		}
	}
	return nil
}

// copyEntry copies a file or a link, or makes a folder, still empty.
func copyEntry(from, to *os.Root, p string) (isDir bool, err error) {
	fi, err := from.Lstat(p)
	if err != nil {
		return false, err
	}
	uid, gid := ownerOf(fi)
	switch {
	case fi.Mode()&os.ModeSymlink != 0:
		link, err := from.Readlink(p)
		if err != nil {
			return false, err
		}
		_ = to.RemoveAll(p)
		if err := to.Symlink(link, p); err != nil {
			return false, err
		}
		_ = to.Lchown(p, uid, gid)
	case fi.IsDir():
		if there, err := to.Lstat(p); err == nil && !there.IsDir() {
			_ = to.RemoveAll(p)
		}
		if err := to.MkdirAll(p, fi.Mode().Perm()); err != nil {
			return false, err
		}
		_ = to.Lchown(p, uid, gid)
		return true, to.Chmod(p, fi.Mode()&(os.ModePerm|os.ModeSetgid|os.ModeSticky))
	case fi.Mode().IsRegular():
		return false, copyInRoots(from, p, to, p)
	}
	return false, nil
}

// copyInRoots copies one regular file from a root into another, with its mode, owner and time.
func copyInRoots(from *os.Root, src string, to *os.Root, dst string) error {
	in, err := from.OpenFile(src, os.O_RDONLY|syscall.O_NONBLOCK, 0) // a named pipe put there meanwhile does not hold the agent
	if err != nil {
		return err
	}
	defer in.Close()
	fi, err := in.Stat()
	if err != nil {
		return err
	}
	if !fi.Mode().IsRegular() {
		return nil
	}
	uid, gid := ownerOf(fi)
	_ = to.RemoveAll(dst)
	out, err := to.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, fi.Mode().Perm())
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	if cerr := out.Chmod(fi.Mode().Perm()); err == nil { // the process's mask took the group's write right away
		err = cerr
	}
	_ = out.Chown(uid, gid)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	_ = to.Chtimes(dst, fi.ModTime(), fi.ModTime())
	return nil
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
