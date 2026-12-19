package main

import (
	"io"
	"os"
	"syscall"
)

// Files inside a site volume belong to the customer, who can replace any of them with a symbolic
// link. The agent runs as root on the host, so it must never follow such a link: it would read or
// overwrite a host file. These helpers refuse a final path component that is a symbolic link,
// and anything that is not a regular file (O_NONBLOCK keeps a named pipe from blocking the agent).

func readFileNoFollow(path string) ([]byte, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, &os.PathError{Op: "read", Path: path, Err: syscall.EINVAL}
	}
	return io.ReadAll(f)
}

func writeFileNoFollow(path string, data []byte, perm os.FileMode) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, perm)
	if err != nil {
		return err
	}
	st, err := f.Stat()
	if err == nil && !st.Mode().IsRegular() {
		f.Close()
		return &os.PathError{Op: "write", Path: path, Err: syscall.EINVAL}
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}
