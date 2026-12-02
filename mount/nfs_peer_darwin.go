package main

import (
	"encoding/binary"

	"golang.org/x/sys/unix"
)

// peerUID returns the uid that owns the local TCP socket with port lport connected to fport, from
// the kernel's table of TCP connections (what netstat reads; any user may read it). The NFS
// client's socket is opened by the kernel for the user who mounts, or for root.
func peerUID(lport, fport int) (uint32, bool) {
	b, err := unix.SysctlRaw("net.inet.tcp.pcblist_n")
	if err != nil || len(b) < 4 {
		return 0, false
	}
	const (
		xsoSocket = 0x01
		xsoInpcb  = 0x10
		uidOff    = 64 // so_uid in struct xsocket_n, which is packed to 4 bytes
	)
	match := false
	for off := int(binary.LittleEndian.Uint32(b)); off+8 <= len(b); {
		n := int(binary.LittleEndian.Uint32(b[off:]))
		if n < 8 || off+n > len(b) {
			break
		}
		r := b[off : off+n]
		switch binary.LittleEndian.Uint32(r[4:]) {
		case xsoInpcb:
			match = n >= 20 && int(binary.BigEndian.Uint16(r[18:])) == lport && int(binary.BigEndian.Uint16(r[16:])) == fport
		case xsoSocket:
			if match && n >= uidOff+4 {
				return binary.LittleEndian.Uint32(r[uidOff:]), true
			}
		}
		off += (n + 7) &^ 7
	}
	return 0, false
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
