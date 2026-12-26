package main

import (
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
)

// Congestion control: how fast TCP dares to send. Linux's default (cubic) takes every lost packet for a full line and
// slows down; mobile networks lose packets all the time. Measured through a simulated line of 80 ms losing 1 % of its
// packets, a download went from 2.3 to 42 Mbit/s with BBR, and it changed nothing on a line without loss.
//
// It is set on the server, not on the proxy's container: Docker refuses to start a container whose setting the kernel
// does not accept (after a restart of the server, before the module is loaded), and every site would be down with it.
// A container takes the server's value when it starts; without BBR in the kernel, nothing changes.

var procSys = "/proc/sys" // overridden in tests

func congestionFiles() (sysctl, module string) {
	return filepath.Join(etcRoot, "sysctl.d/90-navirack-network.conf"), filepath.Join(etcRoot, "modules-load.d/navirack-network.conf")
}

// congestionChosen: someone wrote the choice in the system's settings, even if it is Linux's default.
func congestionChosen() bool {
	conf, _ := congestionFiles()
	files, _ := filepath.Glob(filepath.Join(etcRoot, "sysctl.d/*.conf"))
	for _, f := range append(files, filepath.Join(etcRoot, "sysctl.conf")) {
		b, _ := os.ReadFile(f)
		for _, l := range strings.Split(string(b), "\n") {
			key, _, set := strings.Cut(l, "=")
			key = strings.ReplaceAll(strings.TrimPrefix(strings.TrimSpace(key), "-"), "/", ".")
			if set && f != conf && strings.TrimSpace(key) == "net.ipv4.tcp_congestion_control" {
				return true
			}
		}
	}
	return false
}

// applyCongestion turns BBR on, or gives the system's default back. True when the value in force changed. Another choice
// than Linux's defaults is the administrator's: left alone.
func applyCongestion(on bool) bool {
	file := filepath.Join(procSys, "net/ipv4/tcp_congestion_control")
	read := func(p string) string { b, _ := os.ReadFile(p); return strings.TrimSpace(string(b)) }
	conf, module := congestionFiles()
	now, ours := read(file), read(conf) != ""
	if !on {
		if !ours {
			return false
		}
		_, _ = os.Remove(conf), os.Remove(module)
		if now != "bbr" {
			return false
		}
		return os.WriteFile(file, []byte("cubic"), 0o644) == nil
	}
	if ours && now == "bbr" || now != "cubic" && now != "reno" {
		return false
	}
	if congestionChosen() {
		return false
	}
	available := func() bool {
		return slices.Contains(strings.Fields(read(filepath.Join(procSys, "net/ipv4/tcp_available_congestion_control"))), "bbr")
	}
	if !available() {
		_ = exec.Command("modprobe", "tcp_bbr").Run()
		if !available() {
			return false
		}
	}
	if err := os.WriteFile(file, []byte("bbr"), 0o644); err != nil {
		log.Printf("network: BBR refused by the kernel: %v", err)
		return false
	}
	for p, s := range map[string]string{conf: "# Managed by Navirack (page Capacity): better speed on networks that lose packets.\nnet.ipv4.tcp_congestion_control = bbr\n", module: "tcp_bbr\n"} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err == nil {
			err = os.WriteFile(p, []byte(s), 0o644)
			if err != nil {
				log.Printf("network: %v", err)
			}
		}
	}
	return true
}
