package main

// NFS front end. macOS has no FUSE without a third-party kernel extension, so on a Mac the mount
// program serves the same file system as a local NFSv3 server on 127.0.0.1 and the system's own
// NFS client mounts it. Every call goes through go-fuse's node bridge with no kernel attached, so
// the node code (journal, write-back, caches, change feed) is the same as on Linux.
//
// Writes: the server answers WRITE as UNSTABLE and keeps the file open between WRITE calls. The
// client sends COMMIT on close() and fsync(), and COMMIT puts the file in the journal. If this
// program dies before a COMMIT, the restarted server has a new write verifier, so the client sends
// the uncommitted data again: a close() that returned is never lost.
//
// Access: any local user can connect to a port on 127.0.0.1, so the server only answers
//   - connections whose other end is a socket owned by the user who started the mount or by root,
//     looked up in the kernel's table of TCP connections (see peerUID). The client can't use a
//     reserved port instead: macOS lets only root mount with resvport;
//   - NFS calls with AUTH_UNIX credentials of that user (or root): the kernel client sends the
//     credentials of the process making each file system call, so another user's program that
//     reaches the folder is refused too;
//   - MOUNT of a random export path, made for each mount session;
//   - file handles carrying an HMAC under a per-session secret, so none can be forged.
// The mount point is 0700 and the server reports owner permission bits only (-nfs-other-perms
// reports them all), so other users' programs are refused by the client as well.

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	billy "github.com/go-git/go-billy/v5"
	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	nfs "github.com/willscott/go-nfs"
	"github.com/willscott/go-nfs-client/nfs/rpc"
	nfsfile "github.com/willscott/go-nfs/file"
)

// nfsPermMask is applied to the permission bits the server reports (see -nfs-other-perms).
var nfsPermMask uint32 = 0o700

// A file opened for writing stays open this long after its last WRITE or COMMIT.
const nfsIdleClose = 3 * time.Second

type nfsFS struct {
	f    *FS
	raw  fuse.RawFileSystem
	mu   sync.Mutex
	open map[string]*nfsOpen // files open for writing, by path
	rd   map[string]*nfsOpen // files open for reading, by path: one handle across READ calls, so
	// the node sees sequential reads as such
	trace func(p string, off int64, n int) // with REMOTESSD_NFS_TRACE: what clients read, per file
	ids   *nfsIDs
}

type nfsOpen struct {
	id, fh uint64
	used   time.Time
	ver    [3]uint64 // size and mtime when a read handle was opened: a newer version needs a new handle
}

func newNFSFS(f *FS, ttl time.Duration) *nfsFS {
	raw := fs.NewNodeFS(f.root, &fs.Options{EntryTimeout: &ttl, AttrTimeout: &ttl, NullPermissions: true, UID: f.uid, GID: f.gid})
	x := &nfsFS{f: f, raw: raw, open: map[string]*nfsOpen{}, rd: map[string]*nfsOpen{}, ids: newNFSIDs()}
	go x.reap()
	return x
}

func clean(p string) string { return path.Clean("/" + p) }

func errOf(st fuse.Status) error {
	if st.Ok() {
		return nil
	}
	return syscall.Errno(st)
}

func (x *nfsFS) hdr(id uint64) fuse.InHeader {
	return fuse.InHeader{NodeId: id, Caller: fuse.Caller{Owner: fuse.Owner{Uid: x.f.uid, Gid: x.f.gid}}}
}

// walk looks up each part of p from the root and returns the node id and attributes of the last.
func (x *nfsFS) walk(p string) (uint64, fuse.Attr, error) {
	p = clean(p)
	if p == "/" {
		var out fuse.AttrOut
		st := x.raw.GetAttr(nil, &fuse.GetAttrIn{InHeader: x.hdr(1)}, &out)
		return 1, out.Attr, errOf(st)
	}
	id, attr, dir := uint64(1), fuse.Attr{}, uint64(nfsRootID)
	for _, name := range strings.Split(p[1:], "/") {
		var out fuse.EntryOut
		h := x.hdr(id)
		if st := x.raw.Lookup(nil, &h, name, &out); !st.Ok() {
			return 0, attr, errOf(st)
		}
		if out.NodeId == 0 {
			return 0, attr, syscall.ENOENT
		}
		id, attr = out.NodeId, out.Attr
		x.ids.note(attr.Ino, dir, name)
		dir = attr.Ino
	}
	return id, attr, nil
}

// parent returns the node id and file id of p's folder, and p's last name.
func (x *nfsFS) parent(p string) (uint64, uint64, string, error) {
	p = clean(p)
	id, a, err := x.walk(path.Dir(p))
	if err == nil && a.Mode&syscall.S_IFMT != syscall.S_IFDIR {
		err = syscall.ENOTDIR
	}
	ino := a.Ino
	if id == 1 {
		ino = nfsRootID
	}
	return id, ino, path.Base(p), err
}

// release closes the files open for writing at p or below it, so a rename or delete acts on what
// was written.
func (x *nfsFS) release(p string) {
	p = clean(p)
	x.mu.Lock()
	var hs []*nfsOpen
	for k, h := range x.open {
		if k == p || strings.HasPrefix(k, p+"/") || p == "/" {
			hs = append(hs, h)
			delete(x.open, k)
		}
	}
	for k, h := range x.rd {
		if k == p || strings.HasPrefix(k, p+"/") || p == "/" {
			hs = append(hs, h)
			delete(x.rd, k)
		}
	}
	x.mu.Unlock()
	for _, h := range hs {
		x.raw.Release(nil, &fuse.ReleaseIn{InHeader: x.hdr(h.id), Fh: h.fh})
	}
}

func (x *nfsFS) reap() {
	for range time.Tick(time.Second) {
		x.mu.Lock()
		var idle []string
		for k, h := range x.open {
			if time.Since(h.used) > nfsIdleClose {
				idle = append(idle, k)
			}
		}
		for k, h := range x.rd {
			if time.Since(h.used) > nfsIdleClose {
				idle = append(idle, k)
			}
		}
		x.mu.Unlock()
		for _, k := range idle {
			x.release(k)
		}
	}
}

// writer returns the open write handle for p, opening the file if needed.
func (x *nfsFS) writer(p string) (*nfsOpen, error) {
	p = clean(p)
	x.mu.Lock()
	h := x.open[p]
	if h != nil {
		h.used = time.Now()
	}
	x.mu.Unlock()
	if h != nil {
		return h, nil
	}
	id, _, err := x.walk(p)
	if err != nil {
		return nil, err
	}
	var out fuse.OpenOut
	if st := x.raw.Open(nil, &fuse.OpenIn{InHeader: x.hdr(id), Flags: syscall.O_RDWR}, &out); !st.Ok() {
		return nil, errOf(st)
	}
	return x.keep(p, id, out.Fh), nil
}

func (x *nfsFS) keep(p string, id, fh uint64) *nfsOpen {
	h := &nfsOpen{id: id, fh: fh, used: time.Now()}
	x.mu.Lock()
	old := x.open[p]
	x.open[p] = h
	x.mu.Unlock()
	if old != nil {
		x.raw.Release(nil, &fuse.ReleaseIn{InHeader: x.hdr(old.id), Fh: old.fh})
	}
	return h
}

// WriteAt and Commit are the go-nfs hooks for UNSTABLE writes (see the comment at the top).
func (x *nfsFS) WriteAt(p string, data []byte, off int64) (int, error) {
	h, err := x.writer(p)
	if err != nil {
		return 0, err
	}
	n, st := x.raw.Write(nil, &fuse.WriteIn{InHeader: x.hdr(h.id), Fh: h.fh, Offset: uint64(off), Size: uint32(len(data))}, data)
	return int(n), errOf(st)
}

func (x *nfsFS) Commit(p string) error {
	p = clean(p)
	x.mu.Lock()
	h := x.open[p]
	if h != nil {
		h.used = time.Now()
	}
	x.mu.Unlock()
	if h == nil {
		return nil
	}
	return errOf(x.raw.Fsync(nil, &fuse.FsyncIn{InHeader: x.hdr(h.id), Fh: h.fh}))
}

// billy.Filesystem

func (x *nfsFS) Create(p string) (billy.File, error) {
	return x.OpenFile(p, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0o644)
}

func (x *nfsFS) Open(p string) (billy.File, error) { return x.OpenFile(p, os.O_RDONLY, 0) }

func (x *nfsFS) OpenFile(p string, flag int, perm os.FileMode) (billy.File, error) {
	p = clean(p)
	id, attr, err := x.walk(p)
	if err == nil && flag&os.O_CREATE != 0 && flag&os.O_EXCL != 0 {
		return nil, os.ErrExist
	}
	if err == syscall.ENOENT && flag&os.O_CREATE != 0 {
		pid, _, name, err := x.parent(p)
		if err != nil {
			return nil, err
		}
		var out fuse.CreateOut
		in := &fuse.CreateIn{InHeader: x.hdr(pid), Flags: uint32(flag & (os.O_RDWR | os.O_WRONLY | os.O_EXCL | os.O_TRUNC)), Mode: syscall.S_IFREG | uint32(perm.Perm())}
		if st := x.raw.Create(nil, in, name, &out); !st.Ok() {
			if st == fuse.Status(syscall.EEXIST) {
				return nil, os.ErrExist
			}
			return nil, errOf(st)
		}
		x.keep(p, out.NodeId, out.Fh)
		return &nfsFile{x: x, name: p, id: out.NodeId, fh: out.Fh, kept: true}, nil
	}
	if err != nil {
		return nil, err
	}
	if flag&(os.O_WRONLY|os.O_RDWR) != 0 {
		if flag&os.O_TRUNC != 0 {
			x.release(p)
			var out fuse.OpenOut
			if st := x.raw.Open(nil, &fuse.OpenIn{InHeader: x.hdr(id), Flags: syscall.O_RDWR | syscall.O_TRUNC}, &out); !st.Ok() {
				return nil, errOf(st)
			}
			x.keep(p, id, out.Fh)
			return &nfsFile{x: x, name: p, id: id, fh: out.Fh, kept: true}, nil
		}
		h, err := x.writer(p)
		if err != nil {
			return nil, err
		}
		return &nfsFile{x: x, name: p, id: h.id, fh: h.fh, kept: true}, nil
	}
	// A read of a file still open for writing reads what was written.
	x.mu.Lock()
	h := x.open[p]
	x.mu.Unlock()
	if h != nil {
		return &nfsFile{x: x, name: p, id: h.id, fh: h.fh, kept: true}, nil
	}
	ver := [3]uint64{attr.Size, attr.Mtime, uint64(attr.Mtimensec)}
	x.mu.Lock()
	if r := x.rd[p]; r != nil && r.id == id && r.ver == ver {
		r.used = time.Now()
		x.mu.Unlock()
		return &nfsFile{x: x, name: p, id: id, fh: r.fh, kept: true}, nil
	}
	x.mu.Unlock()
	var out fuse.OpenOut
	if st := x.raw.Open(nil, &fuse.OpenIn{InHeader: x.hdr(id), Flags: syscall.O_RDONLY}, &out); !st.Ok() {
		return nil, errOf(st)
	}
	x.mu.Lock()
	old := x.rd[p]
	x.rd[p] = &nfsOpen{id: id, fh: out.Fh, used: time.Now(), ver: ver}
	x.mu.Unlock()
	if old != nil {
		x.raw.Release(nil, &fuse.ReleaseIn{InHeader: x.hdr(old.id), Fh: old.fh})
	}
	return &nfsFile{x: x, name: p, id: id, fh: out.Fh, kept: true}, nil
}

func (x *nfsFS) Stat(p string) (os.FileInfo, error) { return x.Lstat(p) }

func (x *nfsFS) Lstat(p string) (os.FileInfo, error) {
	_, a, err := x.walk(p)
	if err != nil {
		return nil, err
	}
	return &nfsInfo{name: path.Base(clean(p)), a: a}, nil
}

func (x *nfsFS) Rename(from, to string) error {
	x.release(from)
	x.release(to)
	fp, _, fname, err := x.parent(from)
	if err != nil {
		return err
	}
	tp, tdir, tname, err := x.parent(to)
	if err != nil {
		return err
	}
	_, moved, merr := x.walk(from)
	_, over, oerr := x.walk(to)
	if err := errOf(x.raw.Rename(nil, &fuse.RenameIn{InHeader: x.hdr(fp), Newdir: tp}, fname, tname)); err != nil {
		return err
	}
	// The client keeps using the handles it has for the moved entry and everything under it.
	if oerr == nil && (merr != nil || over.Ino != moved.Ino) {
		x.ids.forget(over.Ino)
	}
	if merr == nil {
		x.ids.note(moved.Ino, tdir, tname)
	}
	return nil
}

func (x *nfsFS) Remove(p string) error {
	x.release(p)
	_, a, err := x.walk(p)
	if err != nil {
		return err
	}
	pid, _, name, err := x.parent(p)
	if err != nil {
		return err
	}
	h := x.hdr(pid)
	if a.Mode&syscall.S_IFMT == syscall.S_IFDIR {
		err = errOf(x.raw.Rmdir(nil, &h, name))
	} else {
		err = errOf(x.raw.Unlink(nil, &h, name))
	}
	if err == nil {
		x.ids.forget(a.Ino)
	}
	return err
}

func (x *nfsFS) Join(elem ...string) string { return path.Join(elem...) }

func (x *nfsFS) TempFile(dir, prefix string) (billy.File, error) {
	return x.OpenFile(path.Join(dir, prefix+randHex(6)), os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
}

func (x *nfsFS) ReadDir(p string) ([]os.FileInfo, error) {
	p = clean(p)
	id, _, err := x.walk(p)
	if err != nil {
		return nil, err
	}
	// The walk put every part of the path in the inode tree; the listing comes from the node itself.
	in := x.f.root.EmbeddedInode()
	if p != "/" {
		for _, name := range strings.Split(p[1:], "/") {
			if in = in.GetChild(name); in == nil {
				return nil, syscall.ENOENT
			}
		}
	}
	nd, ok := in.Operations().(*node)
	if !ok {
		return nil, syscall.ENOTDIR
	}
	ds, e := nd.Readdir(context.Background())
	if e != 0 {
		return nil, e
	}
	defer ds.Close()
	var out []os.FileInfo
	for ds.HasNext() {
		de, e := ds.Next()
		if e != 0 {
			return nil, e
		}
		var eo fuse.EntryOut
		h := x.hdr(id)
		if st := x.raw.Lookup(nil, &h, de.Name, &eo); !st.Ok() || eo.NodeId == 0 {
			continue // removed since the listing
		}
		out = append(out, &nfsInfo{name: de.Name, a: eo.Attr})
	}
	return out, nil
}

func (x *nfsFS) MkdirAll(p string, perm os.FileMode) error {
	if _, a, err := x.walk(p); err == nil {
		if a.Mode&syscall.S_IFMT == syscall.S_IFDIR {
			return nil
		}
		return os.ErrExist
	}
	pid, _, name, err := x.parent(p)
	if err != nil {
		return err
	}
	var out fuse.EntryOut
	return errOf(x.raw.Mkdir(nil, &fuse.MkdirIn{InHeader: x.hdr(pid), Mode: uint32(perm.Perm())}, name, &out))
}

func (x *nfsFS) Symlink(target, link string) error {
	pid, _, name, err := x.parent(link)
	if err != nil {
		return err
	}
	var out fuse.EntryOut
	h := x.hdr(pid)
	return errOf(x.raw.Symlink(nil, &h, target, name, &out))
}

func (x *nfsFS) Readlink(p string) (string, error) {
	id, _, err := x.walk(p)
	if err != nil {
		return "", err
	}
	h := x.hdr(id)
	b, st := x.raw.Readlink(nil, &h)
	return string(b), errOf(st)
}

func (x *nfsFS) Chroot(string) (billy.Filesystem, error) { return nil, billy.ErrNotSupported }
func (x *nfsFS) Root() string                            { return "/" }

func (x *nfsFS) setattr(p string, in *fuse.SetAttrIn) error {
	id, _, err := x.walk(p)
	if err != nil {
		return err
	}
	x.mu.Lock()
	if h := x.open[clean(p)]; h != nil && in.Valid&fuse.FATTR_SIZE != 0 {
		in.Valid |= fuse.FATTR_FH
		in.Fh = h.fh
	}
	x.mu.Unlock()
	in.InHeader = x.hdr(id)
	var out fuse.AttrOut
	return errOf(x.raw.SetAttr(nil, in, &out))
}

// billy.Change

func (x *nfsFS) Chmod(p string, mode os.FileMode) error {
	in := &fuse.SetAttrIn{}
	in.Valid, in.Mode = fuse.FATTR_MODE, uint32(mode.Perm())|uint32(mode&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky)>>12)
	return x.setattr(p, in)
}

// Files belong to the user who mounted the drive; ownership changes are accepted and ignored.
func (x *nfsFS) Lchown(string, int, int) error { return nil }
func (x *nfsFS) Chown(string, int, int) error  { return nil }

func (x *nfsFS) Chtimes(p string, atime, mtime time.Time) error {
	in := &fuse.SetAttrIn{}
	in.Valid = fuse.FATTR_ATIME | fuse.FATTR_MTIME
	in.Atime, in.Atimensec = uint64(atime.Unix()), uint32(atime.Nanosecond())
	in.Mtime, in.Mtimensec = uint64(mtime.Unix()), uint32(mtime.Nanosecond())
	return x.setattr(p, in)
}

type nfsFile struct {
	x      *nfsFS
	name   string
	id, fh uint64
	kept   bool // the handle belongs to x.open and stays open after Close
	off    int64
}

func (f *nfsFile) Name() string { return f.name }

func (f *nfsFile) ReadAt(p []byte, off int64) (int, error) {
	res, st := f.x.raw.Read(nil, &fuse.ReadIn{InHeader: f.x.hdr(f.id), Fh: f.fh, Offset: uint64(off), Size: uint32(len(p))}, p)
	if !st.Ok() {
		return 0, errOf(st)
	}
	b, st := res.Bytes(p)
	n := copy(p, b)
	res.Done()
	f.x.f.cnt.misc("nfsReadBytes", int64(n))
	if f.x.trace != nil {
		f.x.trace(f.name, off, n)
	}
	if !st.Ok() {
		return n, errOf(st)
	}
	if n < len(p) {
		return n, io.EOF
	}
	return n, nil
}

func (f *nfsFile) Read(p []byte) (int, error) {
	n, err := f.ReadAt(p, f.off)
	f.off += int64(n)
	return n, err
}

func (f *nfsFile) Write(p []byte) (int, error) {
	n, st := f.x.raw.Write(nil, &fuse.WriteIn{InHeader: f.x.hdr(f.id), Fh: f.fh, Offset: uint64(f.off), Size: uint32(len(p))}, p)
	f.off += int64(n)
	return int(n), errOf(st)
}

func (f *nfsFile) Seek(off int64, whence int) (int64, error) {
	switch whence {
	case io.SeekStart:
		f.off = off
	case io.SeekCurrent:
		f.off += off
	default:
		return 0, billy.ErrNotSupported
	}
	return f.off, nil
}

func (f *nfsFile) Close() error {
	if !f.kept {
		f.x.raw.Release(nil, &fuse.ReleaseIn{InHeader: f.x.hdr(f.id), Fh: f.fh})
	}
	return nil
}

func (f *nfsFile) Lock() error   { return nil }
func (f *nfsFile) Unlock() error { return nil }

func (f *nfsFile) Truncate(size int64) error {
	in := &fuse.SetAttrIn{}
	in.Valid, in.Size = fuse.FATTR_SIZE, uint64(size)
	return f.x.setattr(f.name, in)
}

type nfsInfo struct {
	name string
	a    fuse.Attr
}

func (i *nfsInfo) Name() string { return i.name }
func (i *nfsInfo) Size() int64  { return int64(i.a.Size) }
func (i *nfsInfo) Mode() os.FileMode {
	m := os.FileMode(i.a.Mode & 0o777 & nfsPermMask)
	switch i.a.Mode & syscall.S_IFMT {
	case syscall.S_IFDIR:
		m |= os.ModeDir
	case syscall.S_IFLNK:
		m |= os.ModeSymlink
	case syscall.S_IFIFO:
		m |= os.ModeNamedPipe
	case syscall.S_IFSOCK:
		m |= os.ModeSocket
	case syscall.S_IFCHR:
		m |= os.ModeDevice | os.ModeCharDevice
	case syscall.S_IFBLK:
		m |= os.ModeDevice
	}
	return m
}
func (i *nfsInfo) ModTime() time.Time { return time.Unix(int64(i.a.Mtime), int64(i.a.Mtimensec)) }
func (i *nfsInfo) IsDir() bool        { return i.a.Mode&syscall.S_IFMT == syscall.S_IFDIR }
func (i *nfsInfo) Sys() any {
	id := i.a.Ino
	if id == 0 {
		id = 1 // the root's attributes carry no inode number
	}
	return &nfsfile.FileInfo{Nlink: i.a.Nlink, UID: i.a.Uid, GID: i.a.Gid, Fileid: id,
		Atime: time.Unix(int64(i.a.Atime), int64(i.a.Atimensec)), Ctime: time.Unix(int64(i.a.Ctime), int64(i.a.Ctimensec))}
}

// nfsHandler maps NFS file handles to files. A handle names a file by its file id (the inode number
// the server reports), never by its path, and every handle has the same small size:
//   - a handle stays valid while the file is renamed, moved with its folder, or uploaded, as NFS
//     clients expect; the file's current path comes from the id table (nfsIDs);
//   - a handle of a file that was deleted, or replaced by another file under its name, is stale.
//
// Ids come from the inode numbers the node code keeps for a file through its upload (see newIno).
type nfsHandler struct {
	fs   *nfsFS
	ids  *nfsIDs
	sess nfsSession
	gate *mountGate
	// lookup returns the file id at a path (see nfsFS.walk); a test sets its own.
	lookup func(p string) (uint64, error)
}

// nfsSession is what a mount session's handles and export path are made from. It is kept in the
// cache directory (0600) only so that a server restarted under a still-mounted folder takes over
// its handles; each new mount makes a new one.
type nfsSession struct {
	secret []byte
	export string // "/" + random hex + "/" + display name
	owner  uint32
}

// nfsExportName returns the final path component appended to the random NFS export path.
// macOS Finder displays the basename of the NFS export path as the mounted volume's name, so
// ending the export path with the mount folder's name (e.g. "remoteSSD") keeps the random secret
// prefix while showing "remoteSSD" instead of a 24-character hex string in Finder.
func nfsExportName(mnt string) string {
	if mnt != "" {
		base := strings.TrimSpace(filepath.Base(filepath.Clean(mnt)))
		if base != "" && base != "." && base != ".." && base != "/" && !strings.ContainsAny(base, "/\r\n\x00") {
			return base
		}
	}
	return "remoteSSD"
}

func newNFSSession(owner uint32, label string) nfsSession {
	return nfsSession{
		secret: randToken(32),
		export: "/" + hex.EncodeToString(randToken(12)) + "/" + nfsExportName(label),
		owner:  owner,
	}
}

func loadNFSSession(file string, owner uint32) (nfsSession, bool) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nfsSession{}, false
	}
	k, e, ok := strings.Cut(strings.TrimSpace(string(b)), " ")
	sec, err := hex.DecodeString(k)
	if !ok || err != nil || len(sec) != 32 || !strings.HasPrefix(e, "/") {
		return nfsSession{}, false
	}
	return nfsSession{secret: sec, export: e, owner: owner}, true
}

func (s nfsSession) save(file string) error {
	os.Remove(file)
	return os.WriteFile(file, []byte(hex.EncodeToString(s.secret)+" "+s.export+"\n"), 0o600)
}

const (
	nfsProg   = 100003
	mountProg = 100005
)

// authorize decides whether to answer a call (see the comment at the top).
func (s nfsSession) authorize(c net.Conn, h *rpc.Header) bool {
	if h.Proc == 0 { // NULL: a ping, it reveals nothing
		return true
	}
	if h.Prog == mountProg {
		return true // checked in Mount: the export path is the secret
	}
	uid, ok := authUnixUID(h.Cred)
	return ok && (uid == s.owner || uid == 0)
}

// ownerListener accepts only connections from sockets of the owner or root (see the top).
type ownerListener struct {
	net.Listener
	owner uint32
}

func (l ownerListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		r, _ := c.RemoteAddr().(*net.TCPAddr)
		me, _ := c.LocalAddr().(*net.TCPAddr)
		if r != nil && me != nil && r.IP.IsLoopback() {
			scan := peerLookup(r.Port, me.Port)
			accept, unlisted := peerVerdict(scan, l.owner)
			if accept {
				if unlisted {
					log.Printf("mount-diag: accepted unlisted peer client=%d server=%d (%s)", r.Port, me.Port, scan)
					return &peerConn{Conn: c, unlisted: true}, nil
				}
				return c, nil
			}
			log.Printf("mount-diag: refused peer client=%d server=%d (%s)", r.Port, me.Port, scan)
			log.Printf("nfs: refused a connection from port %d (uid %d, known %v)", r.Port, scan.uid, scan.state == peerListed)
		}
		c.Close()
	}
}

// authUnixUID returns the uid of AUTH_UNIX credentials: stamp, machine name, uid, gid, gids.
func authUnixUID(a rpc.Auth) (uint32, bool) {
	const authUnix = 1
	b := a.Body
	if a.Flavor != authUnix || len(b) < 8 {
		return 0, false
	}
	n := int(binary.BigEndian.Uint32(b[4:8]))
	off := 8 + (n+3)&^3
	if n > 255 || len(b) < off+8 {
		return 0, false
	}
	return binary.BigEndian.Uint32(b[off : off+4]), true
}

// sign appends the HMAC of a handle's payload; check returns the payload of a genuine handle.
func (s nfsSession) sign(p []byte) []byte {
	m := hmac.New(sha256.New, s.secret)
	m.Write(p)
	return m.Sum(p)[:len(p)+nfsMACLen]
}

func (s nfsSession) check(fh []byte) ([]byte, bool) {
	if len(fh) <= nfsMACLen {
		return nil, false
	}
	p := fh[:len(fh)-nfsMACLen]
	return p, hmac.Equal(s.sign(bytes.Clone(p)), fh)
}

const nfsMACLen = 16

func newNFSHandler(x *nfsFS, sess nfsSession, gate *mountGate) *nfsHandler {
	return &nfsHandler{fs: x, ids: x.ids, sess: sess, gate: gate, lookup: func(p string) (uint64, error) {
		id, a, err := x.walk(p)
		if id == 1 {
			return nfsRootID, err
		}
		return a.Ino, err
	}}
}

func (h *nfsHandler) Mount(_ context.Context, c net.Conn, r nfs.MountRequest) (nfs.MountStatus, billy.Filesystem, []nfs.AuthFlavor) {
	if !hmac.Equal(r.Dirpath, []byte(h.sess.export)) {
		log.Printf("nfs: refused a mount of %q", r.Dirpath)
		return nfs.MountStatusErrAcces, nil, nil
	}
	if isUnlisted(c) {
		ok, why := h.gate.admit(c)
		if !ok {
			log.Printf("mount-diag: refused unlisted mount (%s)", why)
			return nfs.MountStatusErrAcces, nil, nil
		}
		log.Printf("mount-diag: admitted unlisted mount (%s)", why)
	}
	return nfs.MountStatusOk, h.fs, []nfs.AuthFlavor{nfs.AuthFlavorUnix}
}

func (h *nfsHandler) Change(billy.Filesystem) billy.Change { return h.fs }

func (h *nfsHandler) FSStat(_ context.Context, _ billy.Filesystem, s *nfs.FSStat) error {
	var out fuse.StatfsOut
	hd := h.fs.hdr(1)
	h.fs.raw.StatFs(nil, &hd, &out)
	bs := uint64(out.Bsize)
	if bs == 0 {
		bs = 4096
	}
	s.TotalSize, s.FreeSize, s.AvailableSize = out.Blocks*bs, out.Bfree*bs, out.Bavail*bs
	s.TotalFiles, s.FreeFiles, s.AvailableFiles = out.Files, out.Ffree, out.Ffree
	return nil
}

// A handle is 'i', three zero bytes and the file id (12 bytes), then its HMAC (nfsMACLen bytes):
// 28 bytes, a multiple of 4 (the XDR decoder in go-nfs does not skip opaque padding).
const nfsHandleLen = 12 + nfsMACLen

func (h *nfsHandler) handle(id uint64) []byte {
	b := make([]byte, 12, nfsHandleLen)
	b[0] = 'i'
	binary.BigEndian.PutUint64(b[4:], id)
	return h.sess.sign(b)
}

func (h *nfsHandler) ToHandle(_ billy.Filesystem, parts []string) []byte {
	id, err := h.lookup(clean(strings.Join(parts, "/")))
	if err != nil {
		id = 0 // gone already: a handle that never resolves
	}
	return h.handle(id)
}

func (h *nfsHandler) FromHandle(fh []byte) (billy.Filesystem, []string, error) {
	stale := &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
	b, ok := h.sess.check(fh)
	if !ok || len(fh) != nfsHandleLen || b[0] != 'i' || h.gate.isBurned() {
		return nil, nil, stale
	}
	id := binary.BigEndian.Uint64(b[4:])
	if id == nfsRootID {
		return h.fs, []string{}, nil
	}
	p, ok := h.ids.path(id)
	if !ok {
		return nil, nil, stale
	}
	// The table may be behind a change made on another computer (seen through the change feed):
	// the name may be gone or name another file now. Other errors (the drive unreachable) are left
	// to the operation itself.
	got, err := h.lookup(p)
	if (err == nil && got != id) || errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ENOTDIR) {
		return nil, nil, stale
	}
	return h.fs, strings.Split(p[1:], "/"), nil
}

func (h *nfsHandler) InvalidateHandle(billy.Filesystem, []byte) error { return nil }
func (h *nfsHandler) HandleLimit() int                                { return 1 << 30 }

// serveNFS serves the drive on 127.0.0.1 and mounts it at mnt with the system's NFS client. The
// port is kept in the cache directory: after a crash, a restarted server takes the same port and
// the still-mounted folder carries on where it stopped.
func serveNFS(f *FS, mnt, cacheDir, name string, ttl time.Duration) (unmount func() error, wait func(), err error) {
	portFile := filepath.Join(cacheDir, "nfs-port")
	var ln net.Listener
	if b, e := os.ReadFile(portFile); e == nil {
		ln, _ = net.Listen("tcp", "127.0.0.1:"+strings.TrimSpace(string(b)))
	}
	if ln == nil {
		if ln, err = net.Listen("tcp", "127.0.0.1:0"); err != nil {
			return nil, nil, err
		}
	}
	port := ln.Addr().(*net.TCPAddr).Port
	os.WriteFile(portFile, []byte(strconv.Itoa(port)+"\n"), 0o600)
	sessFile := filepath.Join(cacheDir, "nfs-session")
	sess, ok := loadNFSSession(sessFile, f.uid)
	mounted := nfsMounted(mnt)
	if !mounted || !ok {
		sess = newNFSSession(f.uid, mnt)
		if err := sess.save(sessFile); err != nil {
			ln.Close()
			return nil, nil, err
		}
	}
	x := newNFSFS(f, ttl)
	switch os.Getenv("REMOTESSD_NFS_TRACE") {
	case "":
	case "reads":
		x.traceReads()
	default:
		nfs.Log.SetLevel(nfs.TraceLevel)
	}
	idFile := filepath.Join(cacheDir, "nfs-ids")
	os.Remove(filepath.Join(cacheDir, "nfs-handles")) // path-based handles of older versions
	if mounted && ok {
		x.ids.load(idFile)
	}
	if err := x.ids.open(idFile); err != nil {
		ln.Close()
		return nil, nil, err
	}
	gate := newMountGate()
	srv := &nfs.Server{Handler: newNFSHandler(x, sess, gate), Authorize: sess.authorize}
	done := make(chan struct{})
	go func() { log.Printf("nfs server: %v", srv.Serve(ownerListener{ln, f.uid})); close(done) }()

	if !mounted {
		os.MkdirAll(mnt, 0o700)
		os.Chmod(mnt, 0o700)
		ac := strconv.Itoa(max(1, int(ttl/time.Second)))
		// locallocks: locks work between programs on this computer only, as on Linux. noresvport:
		// only root may mount with resvport (see the top for how callers are checked). nodev,
		// nosuid: nothing on the drive acts as a device or setuid program here. Small
		// reads and little client read-ahead: Finder previews read the start of every file shown,
		// and each byte the client reads ahead is downloaded; the server reads ahead itself once a
		// read is sequential.
		opts := "vers=3,tcp,port=" + strconv.Itoa(port) + ",mountport=" + strconv.Itoa(port) +
			",noresvport,nodev,nosuid,locallocks,hard,intr,rsize=262144,wsize=1048576,readahead=2,dsize=65536" +
			",acregmin=" + ac + ",acregmax=" + ac + ",acdirmin=" + ac + ",acdirmax=" + ac
		gate.begin()
		out, e := exec.Command("/sbin/mount_nfs", "-o", opts, "127.0.0.1:"+sess.export, mnt).CombinedOutput()
		gate.end()
		if e != nil {
			ln.Close()
			return nil, nil, fmt.Errorf("mount_nfs: %v: %s", e, strings.TrimSpace(string(out)))
		}
		if gate.isBurned() {
			exec.Command("/sbin/umount", mnt).CombinedOutput()
			ln.Close()
			return nil, nil, errors.New("nfs mount aborted: " + raceMsg)
		}
	}
	var stop sync.Once
	unmount = func() error {
		x.release("/")
		// Already unmounted (by the app or the user) is fine.
		if out, e := exec.Command("/sbin/umount", mnt).CombinedOutput(); e != nil && nfsMounted(mnt) {
			return fmt.Errorf("umount: %v: %s", e, strings.TrimSpace(string(out)))
		}
		stop.Do(func() { ln.Close() })
		return nil
	}
	// An unmount from outside (umount, Finder's eject) tells this server nothing: watch the mount
	// table, and end as after a signal, so the journal is drained and the program exits.
	go func() {
		dir := resolvedMount(mnt)
		for {
			select {
			case <-done:
				return
			case <-time.After(2 * time.Second):
			}
			if !mountedAt(dir) {
				log.Printf("%s was unmounted", mnt)
				x.release("/")
				stop.Do(func() { ln.Close() })
				return
			}
		}
	}()
	return unmount, func() { <-done; x.release("/") }, nil
}

// resolvedMount returns the path of mnt as the mount table names it (/var is /private/var on a
// Mac); only the parent is resolved, not the mount itself.
func resolvedMount(mnt string) string {
	abs, _ := filepath.Abs(mnt)
	if dir, err := filepath.EvalSymlinks(filepath.Dir(abs)); err == nil {
		abs = filepath.Join(dir, filepath.Base(abs))
	}
	return abs
}

// traceReads logs, every 10 seconds, how many bytes clients read from each file and the furthest
// offset read, to see what Finder, Quick Look and other programs read.
func (x *nfsFS) traceReads() {
	type rs struct{ bytes, end int64 }
	var mu sync.Mutex
	m := map[string]*rs{}
	x.trace = func(p string, off int64, n int) {
		mu.Lock()
		r := m[p]
		if r == nil {
			r = &rs{}
			m[p] = r
		}
		r.bytes += int64(n)
		r.end = max(r.end, off+int64(n))
		mu.Unlock()
	}
	go func() {
		for range time.Tick(10 * time.Second) {
			mu.Lock()
			for p, r := range m {
				log.Printf("read %s: %d bytes, up to offset %d", p, r.bytes, r.end)
			}
			m = map[string]*rs{}
			mu.Unlock()
		}
	}()
}

// nfsMounted reports whether mnt is already an NFS mount (left by a server that crashed).
func nfsMounted(mnt string) bool {
	out, err := exec.Command("/sbin/mount", "-t", "nfs").Output()
	if err != nil {
		return false
	}
	abs := resolvedMount(mnt)
	for _, l := range strings.Split(string(out), "\n") {
		if strings.Contains(l, " on "+abs+" (") {
			return true
		}
	}
	return false
}

// Who is on the other end of a connection to the NFS server (see the comment at the top).
//
// The server asks the kernel's table of TCP connections who owns the client end of each connection.
// On most Macs any user can read the whole table, and the kernel NFS client's socket is listed with
// uid 0 (pid 0). Some Macs give a program only its own sockets: the table lists the server's side of
// the connection but not the kernel's client side, so the owner can't be read. Such a connection is
// accepted as "unlisted", and an unlisted connection gets nothing it could use without a secret:
//   - every NFS call needs a file handle, and handles carry an HMAC under the session secret;
//   - the only call that hands out a handle without one, MOUNT, is answered for unlisted
//     connections only while this program's own mount_nfs is running, and for only one
//     connection: if a second unlisted connection asks to mount in the same attempt, someone else
//     raced the kernel (the export path is visible in mount_nfs's arguments), and the whole
//     session is burned: no handle it issued is honoured again and the mount fails (see mountGate).
// A connection whose client end is listed with another user's uid is refused as before, and so is
// one when the table can't be read or doesn't list the server's side either (nothing to trust).

// peerState is what the table says about the client end of a connection.
type peerState int

const (
	peerUnknown  peerState = iota // table unreadable, malformed, or not even the server's side listed
	peerListed                    // the client end is listed; uid is its owner
	peerUnlisted                  // the server's side is listed, the client end is not
)

func (s peerState) String() string {
	switch s {
	case peerListed:
		return "listed"
	case peerUnlisted:
		return "unlisted"
	}
	return "unknown"
}

// pcbScan is the result of looking one connection up in the table, with counts for mount-diag logs.
type pcbScan struct {
	state      peerState
	uid        uint32
	bytes      int
	endpoints  int // TCP endpoint (inpcb) records
	owners     int // socket (owner) records
	serverSide int // records of the server's side of this connection
	badFrame   bool
	err        error
}

func (s pcbScan) String() string {
	if s.err != nil {
		return fmt.Sprintf("state=%v list_error=%q", s.state, s.err.Error())
	}
	return fmt.Sprintf("state=%v bytes=%d endpoint_records=%d owner_records=%d server_side_pairs=%d framing_anomaly=%t",
		s.state, s.bytes, s.endpoints, s.owners, s.serverSide, s.badFrame)
}

// Record kinds and offsets of the Darwin net.inet.tcp.pcblist_n format: a struct xinpgen header,
// then for each connection a struct xinpcb_n followed by its struct xsocket_n (and buffer, stats and
// tcpcb records), each record starting with its length and kind, aligned to 8 bytes.
const (
	xsoSocket  = 0x01
	xsoInpcb   = 0x10
	inpFport   = 16 // inp_fport in struct xinpcb_n, network order
	inpLport   = 18 // inp_lport
	xsoUIDOff  = 64 // so_uid in struct xsocket_n, which is packed to 4 bytes
	minInpcbN  = inpLport + 2
	minSocketN = xsoUIDOff + 4
)

// scanPCBList looks up the connection from local port lport (the client end) to fport (the server)
// in a pcblist_n buffer.
func scanPCBList(b []byte, lport, fport int) pcbScan {
	s := pcbScan{bytes: len(b)}
	if len(b) < 4 {
		s.badFrame = true
		return s
	}
	first := int(binary.LittleEndian.Uint32(b))
	if first < 8 || first > len(b) {
		s.badFrame = true
		return s
	}
	match := false
	for off := first; off+8 <= len(b); {
		n := int(binary.LittleEndian.Uint32(b[off:]))
		if n < 8 || off+n > len(b) {
			s.badFrame = true
			break
		}
		r := b[off : off+n]
		switch binary.LittleEndian.Uint32(r[4:]) {
		case xsoInpcb:
			s.endpoints++
			match = false
			if n >= minInpcbN {
				lp, fp := int(binary.BigEndian.Uint16(r[inpLport:])), int(binary.BigEndian.Uint16(r[inpFport:]))
				match = lp == lport && fp == fport
				if lp == fport && fp == lport {
					s.serverSide++
				}
			}
		case xsoSocket:
			s.owners++
			if match && n >= minSocketN {
				s.state, s.uid = peerListed, binary.LittleEndian.Uint32(r[xsoUIDOff:])
				return s
			}
			match = false
		}
		off += (n + 7) &^ 7
	}
	if s.serverSide > 0 && !s.badFrame {
		s.state = peerUnlisted
	}
	return s
}

// peerVerdict decides what to do with a connection from the table's answer: accept it as the owner's
// or root's, accept it as unlisted (MOUNT gated, see mountGate), or refuse it.
func peerVerdict(s pcbScan, owner uint32) (accept, unlisted bool) {
	switch s.state {
	case peerListed:
		return s.uid == owner || s.uid == 0, false
	case peerUnlisted:
		return true, true
	}
	return false, false
}

// peerConn marks a connection accepted as unlisted.
type peerConn struct {
	net.Conn
	unlisted bool
}

func isUnlisted(c net.Conn) bool {
	pc, ok := c.(*peerConn)
	return ok && pc.unlisted
}

// mountGate decides MOUNT requests (of the right export path) from unlisted connections. It is open
// only while this program's own mount_nfs runs. The first such request is held for a moment before
// it is answered; if a request from another connection arrives in the same attempt, held or later,
// the session is burned: every handle of this session is refused from then on and the mount fails,
// so a program that raced the kernel for the export path gets nothing it can use (the next attempt
// is a new process with a new secret and export path). Repeats on the first connection are the
// same client and are answered.
type mountGate struct {
	mu     sync.Mutex
	open   bool
	first  net.Conn
	burned bool
	hold   time.Duration
}

func newMountGate() *mountGate { return &mountGate{hold: 500 * time.Millisecond} }

func (g *mountGate) begin() {
	g.mu.Lock()
	g.open, g.first = true, nil
	g.mu.Unlock()
}

func (g *mountGate) end() {
	g.mu.Lock()
	g.open = false
	g.mu.Unlock()
}

// isBurned reports whether the session must no longer be honoured. A nil gate is never burned.
func (g *mountGate) isBurned() bool {
	if g == nil {
		return false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.burned
}

const raceMsg = "a second unlisted connection asked to mount in one attempt: session burned"

// admit answers whether to grant a MOUNT from unlisted connection c, and why (for the log). A nil
// gate grants nothing.
func (g *mountGate) admit(c net.Conn) (bool, string) {
	if g == nil {
		return false, "no mount gate"
	}
	g.mu.Lock()
	switch {
	case g.burned:
		g.mu.Unlock()
		return false, "session burned"
	case !g.open:
		g.mu.Unlock()
		return false, "no mount_nfs of ours is running"
	case g.first == nil:
		g.first = c
	case g.first != c:
		g.burned = true
		g.mu.Unlock()
		return false, raceMsg
	}
	g.mu.Unlock()
	time.Sleep(g.hold)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.burned {
		return false, raceMsg
	}
	return true, "first unlisted mount request of this attempt"
}
