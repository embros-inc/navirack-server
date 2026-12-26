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

// openRegularNoFollow opens a regular file for reading, never through a symbolic link. The checks are
// made on the open descriptor, so the file cannot be swapped between the check and the read.
func openRegularNoFollow(path string) (*os.File, os.FileInfo, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, nil, err
	}
	if !st.Mode().IsRegular() {
		f.Close()
		return nil, nil, &os.PathError{Op: "open", Path: path, Err: syscall.EINVAL}
	}
	return f, st, nil
}

// maxSettingsFile bounds the settings files read whole (wp-config.php): the customer decides what they hold, and one of
// several gigabytes would take all of the agent's memory.
const maxSettingsFile = 4 << 20

func readFileNoFollow(path string) ([]byte, error) {
	f, _, err := openRegularNoFollow(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxSettingsFile+1))
	if err == nil && len(b) > maxSettingsFile {
		return nil, &os.PathError{Op: "read", Path: path, Err: syscall.EFBIG}
	}
	return b, err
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
