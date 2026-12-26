package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCongestionControl(t *testing.T) {
	oldEtc, oldProc := etcRoot, procSys
	defer func() { etcRoot, procSys = oldEtc, oldProc }()
	setup := func(now, available string) func() string {
		etcRoot, procSys = t.TempDir(), t.TempDir()
		dir := filepath.Join(procSys, "net/ipv4")
		os.MkdirAll(dir, 0o755)
		os.WriteFile(filepath.Join(dir, "tcp_congestion_control"), []byte(now+"\n"), 0o644)
		os.WriteFile(filepath.Join(dir, "tcp_available_congestion_control"), []byte(available+"\n"), 0o644)
		return func() string {
			b, _ := os.ReadFile(filepath.Join(dir, "tcp_congestion_control"))
			return strings.TrimSpace(string(b))
		}
	}
	now := setup("cubic", "reno cubic bbr")
	conf, module := congestionFiles()
	if !applyCongestion(true) || now() != "bbr" || !onDisk(conf) || !onDisk(module) {
		t.Error("BBR is not in force, or would be lost when the server restarts")
	}
	if applyCongestion(true) {
		t.Error("the second time must change nothing: the proxy would restart")
	}
	if !applyCongestion(false) || now() != "cubic" || onDisk(conf) || onDisk(module) {
		t.Error("the system's default is not back")
	}
	now = setup("cubic", "reno cubic")
	if conf, _ := congestionFiles(); applyCongestion(true) || now() != "cubic" || onDisk(conf) {
		t.Error("a kernel without BBR must be left as it is")
	}
	now = setup("cubic", "reno cubic bbr")
	os.MkdirAll(filepath.Join(etcRoot, "sysctl.d"), 0o755)
	mine := filepath.Join(etcRoot, "sysctl.d/99-mine.conf")
	os.WriteFile(mine, []byte("# net.ipv4.tcp_congestion_control = bbr\nnet/ipv4/tcp_congestion_control=cubic\n"), 0o644)
	if applyCongestion(true) || now() != "cubic" {
		t.Error("cubic chosen by the administrator was changed")
	}
	os.WriteFile(mine, []byte("# net.ipv4.tcp_congestion_control = cubic\nvm.swappiness = 10\n"), 0o644)
	if !applyCongestion(true) {
		t.Error("other settings are not a choice")
	}
	for _, own := range []string{"bbr", "htcp"} {
		now = setup(own, "reno cubic bbr htcp")
		if applyCongestion(true) || applyCongestion(false) || now() != own {
			t.Errorf("the administrator's choice (%s) was changed", own)
		}
	}
}

func onDisk(p string) bool { _, err := os.Stat(p); return err == nil }
