package main

// Local hardening: how remote symbolic links are shown, and the local control endpoint.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// Symbolic links come from the drive, which other people or computers can write to. A link to
// /home/me/.ssh/authorized_keys or ../../.bashrc on a mount would let anyone who can write to
// the drive make local programs read or write files outside it. So by default a link is shown as
// a link only if it stays inside the drive, or if it was made with the same key this mount uses
// (the drive records each link's creator and answers `own`): tools such as python -m venv make
// absolute links, and a key's own links are no threat to its holder. Any other link is shown as a
// small read-only file holding the link's text. -symlinks=all shows every link as it is.

// linkInside reports whether a link at p with this target resolves inside the drive: the target
// is relative, and its ".." parts all come first and climb no higher than the drive's root. Later
// parts may be links themselves; each of those is checked the same way, so a chain stays inside.
func linkInside(p, target string) bool {
	if target == "" || strings.HasPrefix(target, "/") || strings.ContainsRune(target, 0) {
		return false
	}
	depth := 0
	if dir := parentOf(p); dir != "/" {
		depth = strings.Count(dir, "/")
	}
	down := false
	for _, c := range strings.Split(target, "/") {
		switch c {
		case "", ".":
		case "..":
			// "a/../.." climbs from wherever a resolves to, which a link could make the root.
			if down || depth == 0 {
				return false
			}
			depth--
		default:
			down = true
		}
	}
	return true
}

// view returns the entry as the mount shows it: m itself, or for a link that leaves the drive and
// was made with another key, a read-only regular file whose content is the link's text.
func (f *FS) view(p string, m *Meta) (*Meta, syscall.Errno) {
	if m == nil || m.Kind != "l" || f.allLinks {
		return m, 0
	}
	t := m.Data
	if t == nil {
		b, _, err := f.api.call("GET", "read", url.Values{"path": {p}}, nil)
		if err != nil {
			return nil, toErrno(err)
		}
		f.local(parentOf(p), func(e map[string]*Meta) {
			if x := e[baseOf(p)]; x != nil && x.ID == m.ID {
				x.Data = b
			}
		})
		t = b
	}
	if m.Own || linkInside(p, string(t)) {
		return m, 0
	}
	if _, seen := f.linkLogged.LoadOrStore(p+"\x00"+string(t), true); !seen {
		log.Printf("link %s -> %q points outside the drive and was made with another key; shown as a read-only file (-symlinks=all shows it as a link)", p, t)
	}
	c := *m
	c.Kind, c.Mode, c.Size, c.Data, c.Chunks, c.linkFile = "f", 0o444, int64(len(t)), t, nil, true
	return &c, 0
}

// The control endpoint (stats, status, sync) is a unix socket in the cache directory by default,
// which only the owner can reach (the directory is 0700). A TCP address can be asked for with
// -stats; then every request must carry the token in <cache>/control-token, and a Host header
// naming the loopback address, so a web page can't reach it through DNS rebinding.

const controlSock, controlToken = "control.sock", "control-token"

// maxSockPath: a unix socket path has to fit in sun_path, 104 bytes on macOS and 108 on Linux,
// including the final NUL.
const maxSockPath = 103

// shortSockPath is where the control socket goes when the cache directory's path is too long for
// one (a long $TMPDIR or -cache): a directory of this user's in the system temp folder, named
// after the cache directory. Any existing entry there must be a 0700 directory owned by this user,
// so another user can't plant one and receive the socket.
func shortSockPath(cacheDir string) (string, error) {
	sum := sha256.Sum256([]byte(cacheDir))
	dir := filepath.Join("/tmp", fmt.Sprintf("remotessd-%d-%x", os.Getuid(), sum[:6]))
	if err := os.Mkdir(dir, 0o700); err != nil && !os.IsExist(err) {
		return "", err
	}
	st, err := os.Lstat(dir)
	if err != nil {
		return "", err
	}
	if s, ok := st.Sys().(*syscall.Stat_t); !st.IsDir() || st.Mode().Perm() != 0o700 || !ok || int(s.Uid) != os.Getuid() {
		return "", fmt.Errorf("%s is not a private directory of this user", dir)
	}
	return filepath.Join(dir, controlSock), nil
}

// listenControl starts serving h and returns the address to record in status.json: "unix:<path>"
// or "<host>:<port>".
func listenControl(addr, cacheDir string, h http.Handler) (string, error) {
	if addr == "" || strings.HasPrefix(addr, "unix:") {
		p := strings.TrimPrefix(addr, "unix:")
		if p == "" {
			p = filepath.Join(cacheDir, controlSock)
			if len(p) > maxSockPath {
				var err error
				if p, err = shortSockPath(cacheDir); err != nil {
					return "", err
				}
			}
		}
		os.Remove(p)
		ln, err := net.Listen("unix", p)
		if err != nil {
			return "", err
		}
		os.Chmod(p, 0o600)
		go func() { log.Printf("control endpoint: %v", http.Serve(ln, h)) }()
		return "unix:" + p, nil
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return "", err
	}
	tok := randHex(32)
	tf := filepath.Join(cacheDir, controlToken)
	os.Remove(tf)
	if err := os.WriteFile(tf, []byte(tok+"\n"), 0o600); err != nil {
		ln.Close()
		return "", err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	hosts := map[string]bool{}
	for _, n := range []string{"127.0.0.1", "localhost", "[::1]"} {
		hosts[fmt.Sprintf("%s:%d", n, port)] = true
	}
	want := []byte("Bearer " + tok)
	guard := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !hosts[r.Host] {
			http.Error(w, "bad host", http.StatusForbidden)
			return
		}
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), want) != 1 {
			http.Error(w, "missing or wrong token", http.StatusUnauthorized)
			return
		}
		h.ServeHTTP(w, r)
	})
	go func() { log.Printf("control endpoint: %v", http.Serve(ln, guard)) }()
	return ln.Addr().String(), nil
}

// controlGet asks the mount using cacheDir, whose status.json recorded addr, for path.
func controlGet(addr, cacheDir, path string, timeout time.Duration) (*http.Response, error) {
	tr := &http.Transport{}
	host, auth := addr, ""
	if p, ok := strings.CutPrefix(addr, "unix:"); ok {
		host = "localhost"
		tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", p)
		}
	} else {
		b, err := os.ReadFile(filepath.Join(cacheDir, controlToken))
		if err != nil {
			return nil, err
		}
		auth = "Bearer " + strings.TrimSpace(string(b))
	}
	req, err := http.NewRequest("GET", "http://"+host+path, nil)
	if err != nil {
		return nil, err
	}
	if auth != "" {
		req.Header.Set("Authorization", auth)
	}
	return (&http.Client{Transport: tr, Timeout: timeout}).Do(req)
}

// randToken is a random value for secrets kept for one mount session.
func randToken(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		log.Fatalf("random: %v", err)
	}
	return b
}
