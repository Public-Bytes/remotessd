package main

import (
	"bytes"
	"encoding/hex"
	"context"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	nfs "github.com/willscott/go-nfs"
	"github.com/willscott/go-nfs-client/nfs/rpc"
)

func TestLinkInside(t *testing.T) {
	cases := []struct {
		p, target string
		ok        bool
	}{
		{"/a/l", "b", true},
		{"/a/l", "./b/c", true},
		{"/a/l", "../x", true},
		{"/a/b/l", "../../x", true},
		{"/a/l", "../../x", false},
		{"/l", "../x", false},
		{"/l", "..", false},
		{"/a/l", "/etc/passwd", false},
		{"/a/l", "", false},
		{"/a/b/l", "x/../..", false},
		{"/a/b/l", "x/../y", false},
		{"/l", "x", true},
	}
	for _, c := range cases {
		if got := linkInside(c.p, c.target); got != c.ok {
			t.Errorf("linkInside(%q, %q) = %v, want %v", c.p, c.target, got, c.ok)
		}
	}
}

func TestViewLinkFile(t *testing.T) {
	f := &FS{}
	m := &Meta{ID: 7, Kind: "l", Mode: 0o777, Data: []byte("/home/u/.bashrc")}
	v, e := f.view("/x/l", m)
	if e != 0 || v.Kind != "f" || !v.linkFile || v.Mode != 0o444 || v.Size != int64(len(m.Data)) {
		t.Fatalf("outside link: %+v %v", v, e)
	}
	if m.Kind != "l" {
		t.Fatal("view changed the cached entry")
	}
	in := &Meta{ID: 8, Kind: "l", Data: []byte("../y")}
	if v, _ := f.view("/x/l", in); v != in {
		t.Fatal("inside link was changed")
	}
	f.allLinks = true
	if v, _ := f.view("/x/l", m); v != m {
		t.Fatal("-symlinks=all changed a link")
	}
}

func authUnix(uid uint32) rpc.Auth {
	var b bytes.Buffer
	w := func(v uint32) { binary.Write(&b, binary.BigEndian, v) }
	w(1) // stamp
	w(5) // machine name length, padded to 8 below
	b.WriteString("host1\x00\x00\x00")
	w(uid)
	w(20)
	w(0)
	return rpc.Auth{Flavor: 1, Body: b.Bytes()}
}

type fakeConn struct {
	net.Conn
	addr net.Addr
}

func (c fakeConn) RemoteAddr() net.Addr { return c.addr }

func TestNFSAuthorize(t *testing.T) {
	s := newNFSSession(501, "/Users/alice/remoteSSD")
	conn := func(port int) net.Conn { return fakeConn{addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: port}} }
	call := func(prog, proc uint32, cred rpc.Auth) *rpc.Header {
		return &rpc.Header{Rpcvers: 2, Prog: prog, Vers: 3, Proc: proc, Cred: cred}
	}
	if uid, ok := authUnixUID(authUnix(501)); !ok || uid != 501 {
		t.Fatalf("authUnixUID = %d %v", uid, ok)
	}
	checks := []struct {
		name string
		c    net.Conn
		h    *rpc.Header
		want bool
	}{
		{"owner", conn(900), call(nfsProg, 1, authUnix(501)), true},
		{"root", conn(900), call(nfsProg, 1, authUnix(0)), true},
		{"other user", conn(900), call(nfsProg, 1, authUnix(502)), false},
		{"AUTH_NULL", conn(900), call(nfsProg, 1, rpc.AuthNull), false},
		{"NULL ping", conn(50000), call(nfsProg, 0, rpc.AuthNull), true},
		{"MOUNT from user port", conn(50000), call(mountProg, 1, authUnix(502)), true},
	}
	for _, c := range checks {
		if got := s.authorize(c.c, c.h); got != c.want {
			t.Errorf("%s: authorize = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestNFSHandles(t *testing.T) {
	// A fake tree: path -> file id.
	tree := map[string]uint64{"/": nfsRootID, "/a": 10, "/a/b": 11, "/a/b/" + strings.Repeat("long", 60): 12}
	newHandler := func(ids *nfsIDs) *nfsHandler {
		return &nfsHandler{ids: ids, sess: newNFSSession(501, "/Users/alice/remoteSSD"), lookup: func(p string) (uint64, error) {
			id, ok := tree[p]
			if !ok {
				return 0, syscall.ENOENT
			}
			// As nfsFS.walk does: each part of the path is noted.
			dir, cur := uint64(nfsRootID), ""
			for _, name := range strings.Split(p, "/")[1:] {
				if name == "" {
					break
				}
				cur += "/" + name
				ids.note(tree[cur], dir, name)
				dir = tree[cur]
			}
			return id, nil
		}}
	}
	ids := newNFSIDs()
	h := newHandler(ids)
	split := func(p string) []string {
		if p == "/" {
			return nil
		}
		return strings.Split(p[1:], "/")
	}
	from := func(fh []byte) (string, error) {
		_, got, err := h.FromHandle(fh)
		return "/" + strings.Join(got, "/"), err
	}
	hs := map[string][]byte{}
	for p := range tree {
		fh := h.ToHandle(nil, split(p))
		if len(fh) != nfsHandleLen || len(fh) > 32 || len(fh)%4 != 0 {
			t.Fatalf("%s: handle length %d", p, len(fh))
		}
		if got, err := from(fh); err != nil || got != p {
			t.Fatalf("%s: FromHandle = %v %v", p, got, err)
		}
		bad := bytes.Clone(fh)
		bad[len(bad)-1] ^= 1
		if _, err := from(bad); err == nil {
			t.Fatalf("%s: a changed handle was accepted", p)
		}
		hs[p] = fh
	}
	// A rename of a folder: the old handles name the files at their new paths.
	delete(tree, "/a")
	delete(tree, "/a/b")
	delete(tree, "/a/b/"+strings.Repeat("long", 60))
	tree["/c"], tree["/c/b"], tree["/c/b/"+strings.Repeat("long", 60)] = 10, 11, 12
	ids.note(10, nfsRootID, "c")
	if got, err := from(hs["/a/b"]); err != nil || got != "/c/b" {
		t.Fatalf("after rename: %v %v", got, err)
	}
	if got, err := from(hs["/a/b/"+strings.Repeat("long", 60)]); err != nil || got != "/c/b/"+strings.Repeat("long", 60) {
		t.Fatalf("after rename: %v %v", got, err)
	}
	// Another file under the same name (a save that renamed a new file over it): the old handle is
	// stale, the new file gets its own.
	tree["/c/b"] = 13
	if _, err := from(hs["/a/b"]); err == nil {
		t.Fatal("handle of a replaced file accepted")
	}
	if got, err := from(h.ToHandle(nil, split("/c/b"))); err != nil || got != "/c/b" {
		t.Fatalf("new file: %v %v", got, err)
	}
	// Gone.
	delete(tree, "/c/b/"+strings.Repeat("long", 60))
	if _, err := from(hs["/a/b/"+strings.Repeat("long", 60)]); err == nil {
		t.Fatal("handle of a deleted file accepted")
	}
	// The old forms (path handles), unsigned handles and another session's handles are refused.
	forged := append([]byte{'i', 0, 0, 0}, 0, 0, 0, 0, 0, 0, 0, 10)
	if _, err := from(append(forged, make([]byte, nfsMACLen)...)); err == nil {
		t.Fatal("unsigned handle accepted")
	}
	if _, err := from(h.sess.sign(append([]byte{'p'}, "/c\x00"...))); err == nil {
		t.Fatal("path handle accepted")
	}
	other := newHandler(newNFSIDs())
	if _, err := from(other.ToHandle(nil, []string{"c"})); err == nil {
		t.Fatal("another session's handle accepted")
	}
}

func TestNFSIDsFile(t *testing.T) {
	f := filepath.Join(t.TempDir(), "nfs-ids")
	a := newNFSIDs()
	if err := a.open(f); err != nil {
		t.Fatal(err)
	}
	a.note(10, nfsRootID, "dir")
	a.note(11, 10, "odd name\n with \"quotes\"")
	a.note(12, 10, "gone")
	a.note(10, nfsRootID, "moved")
	a.forget(12)
	b := newNFSIDs()
	b.load(f)
	if p, ok := b.path(11); !ok || p != "/moved/odd name\n with \"quotes\"" {
		t.Fatalf("reloaded path %q %v", p, ok)
	}
	if _, ok := b.path(12); ok {
		t.Fatal("forgotten id came back")
	}
	if err := b.open(f); err != nil {
		t.Fatal(err)
	}
	c := newNFSIDs()
	c.load(f)
	if len(c.loc) != 2 {
		t.Fatalf("compacted table has %d entries", len(c.loc))
	}
	if st, _ := os.Stat(f); st.Mode().Perm() != 0o600 {
		t.Fatalf("id file mode %v", st.Mode())
	}
}

func TestNFSSessionFile(t *testing.T) {
	f := filepath.Join(t.TempDir(), "nfs-session")
	s := newNFSSession(501, "/Users/alice/remoteSSD")
	if err := s.save(f); err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(f); st.Mode().Perm() != 0o600 {
		t.Fatalf("session file mode %v", st.Mode())
	}
	l, ok := loadNFSSession(f, 501)
	if !ok || !bytes.Equal(l.secret, s.secret) || l.export != s.export {
		t.Fatal("session did not survive a reload")
	}
}

func TestControlEndpoint(t *testing.T) {
	dir := t.TempDir()
	mux := http.NewServeMux()
	mux.HandleFunc("/stats", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, `{"ok":true}`) })

	// Default: a unix socket only the owner can open.
	a, err := listenControl("", dir, mux)
	if err != nil || a != "unix:"+filepath.Join(dir, controlSock) {
		t.Fatalf("unix listen: %q %v", a, err)
	}
	if st, _ := os.Stat(filepath.Join(dir, controlSock)); st.Mode().Perm() != 0o600 {
		t.Fatalf("socket mode %v", st.Mode())
	}
	res, err := controlGet(a, dir, "/stats", 2*time.Second)
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("unix get: %v", err)
	}
	res.Body.Close()

	// A cache directory too long for a socket path gets its socket in a private folder in /tmp.
	long := filepath.Join(dir, strings.Repeat("x", 100))
	if err := os.Mkdir(long, 0o700); err != nil {
		t.Fatal(err)
	}
	la, err := listenControl("", long, mux)
	if err != nil || !strings.HasPrefix(la, "unix:/tmp/remotessd-") || len(la) > maxSockPath+5 {
		t.Fatalf("long cache dir: %q %v", la, err)
	}
	defer os.RemoveAll(filepath.Dir(strings.TrimPrefix(la, "unix:")))
	if st, _ := os.Stat(filepath.Dir(strings.TrimPrefix(la, "unix:"))); st.Mode().Perm() != 0o700 {
		t.Fatalf("socket dir mode %v", st.Mode())
	}
	if res, err = controlGet(la, long, "/stats", 2*time.Second); err != nil || res.StatusCode != 200 {
		t.Fatalf("long unix get: %v", err)
	}
	res.Body.Close()

	// TCP: a token is required, and the Host header must name the loopback address.
	a, err = listenControl("127.0.0.1:0", dir, mux)
	if err != nil {
		t.Fatal(err)
	}
	res, err = controlGet(a, dir, "/stats", 2*time.Second)
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("tcp get with token: %v %v", res, err)
	}
	res.Body.Close()
	if st, _ := os.Stat(filepath.Join(dir, controlToken)); st.Mode().Perm() != 0o600 {
		t.Fatalf("token mode %v", st.Mode())
	}
	tok, _ := os.ReadFile(filepath.Join(dir, controlToken))
	get := func(host, auth string) int {
		req, _ := http.NewRequest("GET", "http://"+a+"/stats", nil)
		req.Host = host
		if auth != "" {
			req.Header.Set("Authorization", auth)
		}
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		return r.StatusCode
	}
	if c := get(a, ""); c != 401 {
		t.Fatalf("no token: %d", c)
	}
	if c := get(a, "Bearer wrong"); c != 401 {
		t.Fatalf("wrong token: %d", c)
	}
	if c := get("evil.example.com:"+strings.Split(a, ":")[1], "Bearer "+strings.TrimSpace(string(tok))); c != 403 {
		t.Fatalf("rebound host: %d", c)
	}
}

func TestOwnerListener(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	me := uint32(os.Getuid())
	for _, c := range []struct {
		owner uint32
		ok    bool
	}{{me, true}, {me + 12345, me == 0}} {
		ol := ownerListener{ln, c.owner}
		got := make(chan bool, 1)
		go func() {
			conn, err := ol.Accept()
			if err == nil {
				conn.Close()
			}
			got <- err == nil
		}()
		d, err := net.Dial("tcp", ln.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		select {
		case ok := <-got:
			if ok != c.ok {
				t.Fatalf("owner %d: accepted = %v", c.owner, ok)
			}
		case <-time.After(time.Second):
			if c.ok {
				t.Fatalf("owner %d: not accepted", c.owner)
			}
			d.Close()
			ln.Close() // ends the Accept loop
			<-got
			return
		}
		d.Close()
	}
}

func buildPCBList(recs []struct {
	lport, fport int
	uid          uint32
}) []byte {
	// 24-byte xinpgen header, followed by aligned xinpcb_n + xsocket_n pairs, followed by 24-byte trailer.
	var buf bytes.Buffer
	hdr := make([]byte, 24)
	binary.LittleEndian.PutUint32(hdr[0:], 24)
	buf.Write(hdr)
	for _, r := range recs {
		inpcb := make([]byte, 24)
		binary.LittleEndian.PutUint32(inpcb[0:], uint32(len(inpcb)))
		binary.LittleEndian.PutUint32(inpcb[4:], xsoInpcb)
		binary.BigEndian.PutUint16(inpcb[inpFport:], uint16(r.fport))
		binary.BigEndian.PutUint16(inpcb[inpLport:], uint16(r.lport))
		buf.Write(inpcb)

		sock := make([]byte, 72)
		binary.LittleEndian.PutUint32(sock[0:], uint32(len(sock)))
		binary.LittleEndian.PutUint32(sock[4:], xsoSocket)
		binary.LittleEndian.PutUint32(sock[xsoUIDOff:], r.uid)
		buf.Write(sock)
	}
	buf.Write(hdr)
	return buf.Bytes()
}

func TestScanPCBListAndVerdict(t *testing.T) {
	const (
		clientPort = 49556
		serverPort = 64531
		ownerUID   = uint32(501)
	)
	type rec = struct {
		lport, fport int
		uid          uint32
	}

	// 1. Client listed as owner -> accepted, not unlisted.
	b := buildPCBList([]rec{
		{serverPort, clientPort, ownerUID},
		{clientPort, serverPort, ownerUID},
	})
	s := scanPCBList(b, clientPort, serverPort)
	if s.state != peerListed || s.uid != ownerUID {
		t.Fatalf("owner listed: got %+v", s)
	}
	if ok, unlisted := peerVerdict(s, ownerUID); !ok || unlisted {
		t.Fatalf("owner verdict: ok=%v unlisted=%v", ok, unlisted)
	}

	// 2. Client listed as root (kernel NFS client on unfiltered Mac) -> accepted, not unlisted.
	b = buildPCBList([]rec{
		{serverPort, clientPort, ownerUID},
		{clientPort, serverPort, 0},
	})
	s = scanPCBList(b, clientPort, serverPort)
	if s.state != peerListed || s.uid != 0 {
		t.Fatalf("root listed: got %+v", s)
	}
	if ok, unlisted := peerVerdict(s, ownerUID); !ok || unlisted {
		t.Fatalf("root verdict: ok=%v unlisted=%v", ok, unlisted)
	}

	// 3. Client listed as another local user -> refused.
	b = buildPCBList([]rec{
		{serverPort, clientPort, ownerUID},
		{clientPort, serverPort, 502},
	})
	s = scanPCBList(b, clientPort, serverPort)
	if s.state != peerListed || s.uid != 502 {
		t.Fatalf("other user listed: got %+v", s)
	}
	if ok, unlisted := peerVerdict(s, ownerUID); ok || unlisted {
		t.Fatalf("other user verdict: ok=%v unlisted=%v", ok, unlisted)
	}

	// 4. Filtered table: only server's own sockets visible (like Joseph's Mac) -> peerUnlisted.
	b = buildPCBList([]rec{
		{serverPort, 0, ownerUID},
		{serverPort, clientPort, ownerUID},
	})
	s = scanPCBList(b, clientPort, serverPort)
	if s.state != peerUnlisted || s.serverSide != 1 || s.badFrame {
		t.Fatalf("filtered table: got %+v", s)
	}
	if ok, unlisted := peerVerdict(s, ownerUID); !ok || !unlisted {
		t.Fatalf("filtered verdict: ok=%v unlisted=%v", ok, unlisted)
	}

	// 5. Neither side present -> peerUnknown, refused.
	b = buildPCBList([]rec{{serverPort, 0, ownerUID}})
	s = scanPCBList(b, clientPort, serverPort)
	if s.state != peerUnknown {
		t.Fatalf("missing both: got %+v", s)
	}
	if ok, _ := peerVerdict(s, ownerUID); ok {
		t.Fatalf("missing both should be refused")
	}

	// 6. Malformed/truncated buffer after server-side record -> peerUnknown, refused.
	b = buildPCBList([]rec{{serverPort, clientPort, ownerUID}})
	b = append(b[:len(b)-10], 0xff, 0xff, 0, 0, 1, 0, 0, 0) // bogus length > remaining bytes
	s = scanPCBList(b, clientPort, serverPort)
	if s.state != peerUnknown || !s.badFrame {
		t.Fatalf("truncated: got %+v", s)
	}
	if ok, _ := peerVerdict(s, ownerUID); ok {
		t.Fatalf("truncated should be refused")
	}

	// 7. Short header -> peerUnknown, refused.
	s = scanPCBList([]byte{1, 2}, clientPort, serverPort)
	if s.state != peerUnknown || !s.badFrame {
		t.Fatalf("short header: got %+v", s)
	}
	if ok, _ := peerVerdict(s, ownerUID); ok {
		t.Fatalf("short header should be refused")
	}
}

func TestMountGateAndUnlistedMount(t *testing.T) {
	sess := newNFSSession(501, "/Users/alice/remoteSSD")
	gate := &mountGate{hold: 40 * time.Millisecond}
	ids := newNFSIDs()
	ids.note(nfsRootID, nfsRootID, "")
	h := &nfsHandler{ids: ids, sess: sess, gate: gate, lookup: func(string) (uint64, error) { return nfsRootID, nil }}

	c1, s1 := net.Pipe()
	defer c1.Close()
	defer s1.Close()
	c2, s2 := net.Pipe()
	defer c2.Close()
	defer s2.Close()

	u1 := &peerConn{Conn: s1, unlisted: true}
	u2 := &peerConn{Conn: s2, unlisted: true}
	req := nfs.MountRequest{Dirpath: []byte(sess.export)}

	// Closed gate refuses unlisted MOUNT.
	if st, _, _ := h.Mount(context.Background(), u1, req); st != nfs.MountStatusErrAcces {
		t.Fatalf("closed gate: status = %v, want ErrAcces", st)
	}

	// Open gate admits first unlisted connection and repeats on the same connection.
	gate.begin()
	if st, _, _ := h.Mount(context.Background(), u1, req); st != nfs.MountStatusOk {
		t.Fatalf("first unlisted mount: status = %v, want Ok", st)
	}
	if st, _, _ := h.Mount(context.Background(), u1, req); st != nfs.MountStatusOk {
		t.Fatalf("repeat on same unlisted conn: status = %v, want Ok", st)
	}
	// Valid handle works before any race.
	fh := h.handle(nfsRootID)
	if _, _, err := h.FromHandle(fh); err != nil {
		t.Fatalf("handle before burn: %v", err)
	}
	gate.end()

	// Closed again: another unlisted connection is refused without burning the session.
	if st, _, _ := h.Mount(context.Background(), u2, req); st != nfs.MountStatusErrAcces {
		t.Fatalf("post-close unlisted mount: status = %v, want ErrAcces", st)
	}
	if gate.isBurned() {
		t.Fatalf("post-close refusal should not burn session")
	}

	// Race: two different unlisted connections ask to mount during the same attempt -> burned!
	gate.begin()
	res1 := make(chan nfs.MountStatus, 1)
	go func() {
		st, _, _ := h.Mount(context.Background(), u1, req)
		res1 <- st
	}()
	time.Sleep(10 * time.Millisecond)
	st2, _, _ := h.Mount(context.Background(), u2, req)
	st1 := <-res1
	gate.end()
	if st1 != nfs.MountStatusErrAcces || st2 != nfs.MountStatusErrAcces {
		t.Fatalf("raced mounts must both fail: st1=%v st2=%v", st1, st2)
	}
	if !gate.isBurned() {
		t.Fatalf("gate must be burned after race")
	}
	// Previously valid handle is now rejected.
	if _, _, err := h.FromHandle(fh); err == nil {
		t.Fatalf("FromHandle must reject handles once session is burned")
	}
}

func TestNFSExportName(t *testing.T) {
	cases := []struct {
		mnt  string
		want string
	}{
		{"/Users/jayaksich/remoteSSD", "remoteSSD"},
		{"/Users/jayaksich/remoteSSD/", "remoteSSD"},
		{"/tmp/My Drive", "My Drive"},
		{"", "remoteSSD"},
		{"/", "remoteSSD"},
		{".", "remoteSSD"},
		{"..", "remoteSSD"},
		{"/tmp/bad\nname", "remoteSSD"},
	}
	for _, tc := range cases {
		if got := nfsExportName(tc.mnt); got != tc.want {
			t.Errorf("nfsExportName(%q) = %q, want %q", tc.mnt, got, tc.want)
		}
	}

	s := newNFSSession(501, "/Users/jayaksich/remoteSSD")
	if path.Base(s.export) != "remoteSSD" {
		t.Fatalf("export basename = %q, want remoteSSD (full=%q)", path.Base(s.export), s.export)
	}
	parts := strings.Split(strings.TrimPrefix(s.export, "/"), "/")
	if len(parts) != 2 || len(parts[0]) != 24 || parts[1] != "remoteSSD" {
		t.Fatalf("export = %q, want /<24-hex>/remoteSSD", s.export)
	}
	if _, err := hex.DecodeString(parts[0]); err != nil {
		t.Fatalf("export prefix %q is not hex: %v", parts[0], err)
	}

	// Save and reload round-trips multi-segment export paths, including spaces.
	for _, mnt := range []string{"/Users/jayaksich/remoteSSD", "/tmp/My Drive"} {
		sess := newNFSSession(501, mnt)
		f := filepath.Join(t.TempDir(), "nfs-session")
		if err := sess.save(f); err != nil {
			t.Fatalf("save(%q): %v", mnt, err)
		}
		got, ok := loadNFSSession(f, 501)
		if !ok || !bytes.Equal(got.secret, sess.secret) || got.export != sess.export {
			t.Fatalf("loadNFSSession(%q) = (%+v, %v), want export %q", mnt, got, ok, sess.export)
		}
	}

	// Mount must still require the full random-prefix + display-name export path.
	ids := newNFSIDs()
	ids.note(nfsRootID, nfsRootID, "")
	h := &nfsHandler{ids: ids, sess: s, lookup: func(string) (uint64, error) { return nfsRootID, nil }}
	c1, s1 := net.Pipe()
	defer c1.Close()
	defer s1.Close()
	for _, bad := range []string{"/", "/remoteSSD", "/" + parts[0], s.export + "/extra"} {
		if st, _, _ := h.Mount(context.Background(), s1, nfs.MountRequest{Dirpath: []byte(bad)}); st != nfs.MountStatusErrAcces {
			t.Fatalf("Mount(%q) = %v, want ErrAcces", bad, st)
		}
	}
	if st, _, _ := h.Mount(context.Background(), s1, nfs.MountRequest{Dirpath: []byte(s.export)}); st != nfs.MountStatusOk {
		t.Fatalf("Mount(%q) = %v, want Ok", s.export, st)
	}
}
