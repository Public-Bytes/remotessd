//go:build !darwin

package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// peerLookup looks up the local TCP socket with port lport connected to fport (IPv4 loopback)
// from /proc/net/tcp.
func peerLookup(lport, fport int) pcbScan {
	b, err := os.ReadFile("/proc/net/tcp")
	if err != nil {
		return pcbScan{err: err}
	}
	l, f := fmt.Sprintf(":%04X", lport), fmt.Sprintf(":%04X", fport)
	for _, line := range strings.Split(string(b), "\n")[1:] {
		x := strings.Fields(line)
		if len(x) > 7 && strings.HasSuffix(x[1], l) && strings.HasSuffix(x[2], f) {
			u, err := strconv.ParseUint(x[7], 10, 32)
			if err == nil {
				return pcbScan{state: peerListed, uid: uint32(u), bytes: len(b)}
			}
			return pcbScan{err: err, bytes: len(b)}
		}
	}
	return pcbScan{bytes: len(b)}
}

// mountedAt reports whether an NFS file system is mounted at dir (a resolved path).
func mountedAt(dir string) bool {
	b, err := os.ReadFile("/proc/self/mounts")
	if err != nil {
		return true // unknown: assume still mounted
	}
	for _, l := range strings.Split(string(b), "\n") {
		if x := strings.Fields(l); len(x) > 2 && x[1] == dir && strings.HasPrefix(x[2], "nfs") {
			return true
		}
	}
	return false
}
