package main

import (
	"golang.org/x/sys/unix"
)

// peerLookup looks up the local TCP socket with port lport connected to fport in the kernel's
// table of TCP connections (net.inet.tcp.pcblist_n). On most Macs the whole table is visible and
// the kernel NFS client's socket is listed with uid 0; on Macs that filter the table to the
// caller's own sockets only the server's side is listed and scanPCBList reports peerUnlisted.
func peerLookup(lport, fport int) pcbScan {
	b, err := unix.SysctlRaw("net.inet.tcp.pcblist_n")
	if err != nil {
		return pcbScan{err: err}
	}
	return scanPCBList(b, lport, fport)
}

// mountedAt reports whether an NFS file system is mounted at dir (a resolved path), from the
// kernel's mount table without asking any file server.
func mountedAt(dir string) bool {
	n, err := unix.Getfsstat(nil, unix.MNT_NOWAIT)
	if err != nil || n <= 0 {
		return true // unknown: assume still mounted
	}
	buf := make([]unix.Statfs_t, n+8)
	n, err = unix.Getfsstat(buf, unix.MNT_NOWAIT)
	if err != nil {
		return true
	}
	for _, s := range buf[:n] {
		if unix.ByteSliceToString(s.Mntonname[:]) == dir && unix.ByteSliceToString(s.Fstypename[:]) == "nfs" {
			return true
		}
	}
	return false
}
