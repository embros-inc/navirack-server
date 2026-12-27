package main

import (
	"errors"
	"os"
	"syscall"
)

const oPath = 0x200000 // O_PATH, not in the standard library

// chownTreeNoFollow gives a folder and everything in it to uid:gid. The files belong to a customer who can swap them while
// this runs: every step starts from an open folder, never from a path, and a symbolic link is changed itself, never
// followed, so nothing outside the tree can be reached. The folder itself comes last: an interrupted run starts again.
func chownTreeNoFollow(root string, uid, gid int) error {
	fd, err := syscall.Open(root, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		syscall.Close(fd)
		return err
	}
	return chownDir(fd, st.Dev, uid, gid, 0)
}

const chownMaxDepth = 256

// chownDir takes over fd, an open folder.
func chownDir(fd int, dev uint64, uid, gid, depth int) error {
	d := os.NewFile(uintptr(fd), "folder")
	defer d.Close()
	if depth > chownMaxDepth {
		return errors.New("too many nested folders")
	}
	var first error
	keep := func(err error) {
		// Removed meanwhile by the site: nothing to change any more.
		if err != nil && !errors.Is(err, syscall.ENOENT) && first == nil {
			first = err
		}
	}
	for {
		names, err := d.Readdirnames(512)
		for _, name := range names {
			keep(chownEntry(fd, name, dev, uid, gid, depth))
		}
		if err != nil || len(names) == 0 {
			break
		}
	}
	keep(syscall.Fchown(fd, uid, gid))
	return first
}

func chownEntry(dir int, name string, dev uint64, uid, gid, depth int) error {
	// O_PATH opens nothing really: neither a pipe nor a device can block or react.
	fd, err := syscall.Openat(dir, name, oPath|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	var st syscall.Stat_t
	err = syscall.Fstat(fd, &st)
	syscall.Close(fd)
	if err != nil {
		return err
	}
	if st.Dev != dev {
		return nil // something mounted there: not the site's files
	}
	if st.Mode&syscall.S_IFMT == syscall.S_IFDIR {
		sub, err := syscall.Openat(dir, name, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
		if err != nil {
			return err
		}
		if err := syscall.Fstat(sub, &st); err != nil || st.Dev != dev {
			syscall.Close(sub)
			return err
		}
		return chownDir(sub, dev, uid, gid, depth+1)
	}
	return syscall.Fchownat(dir, name, uid, gid, atSymlinkNoFollow)
}

const atSymlinkNoFollow = 0x100
