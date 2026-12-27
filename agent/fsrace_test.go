package main

import (
	"os"
	"path/filepath"
	"testing"
)

// The code of a site can swap a folder for a link while the file manager works in it: nothing outside the volume is read,
// written or deleted.
func TestFileManagerNeverLeavesTheVolume(t *testing.T) {
	base := t.TempDir()
	vol, out := filepath.Join(base, "vol"), filepath.Join(base, "out")
	for _, d := range []string{filepath.Join(vol, "real"), out} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	secret := filepath.Join(out, "f")
	if err := os.WriteFile(secret, []byte("host"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(out, filepath.Join(vol, "link")); err != nil {
		t.Fatal(err)
	}
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		a, r, l, x := filepath.Join(vol, "a"), filepath.Join(vol, "real"), filepath.Join(vol, "link"), ""
		for {
			select {
			case <-stop:
				return
			default:
			}
			for _, x = range []string{r, l} {
				if os.Rename(x, a) == nil {
					os.Rename(a, x)
				}
			}
		}
	}()
	for i := 0; i < 4000; i++ {
		if b, err := fsRead(vol, "/a/f", 1<<20); err == nil && string(b) == "host" {
			t.Fatalf("read a file of the host after %d tries", i)
		}
		_ = fsWrite(vol, "/a/f", []byte("site"), os.Getuid())
		if i%4 == 0 {
			_ = fsDelete(vol, "/a/f")
		}
		_, _ = fsList(vol, "/a")
		if b, err := os.ReadFile(secret); err != nil || string(b) != "host" {
			t.Fatalf("the file of the host changed after %d tries: %q %v", i, b, err)
		}
	}
	close(stop)
	<-done
	if des, _ := os.ReadDir(out); len(des) != 1 {
		t.Fatalf("files left outside the volume: %v", des)
	}
}
