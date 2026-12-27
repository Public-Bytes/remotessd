package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestE2EERoundTrip(t *testing.T) {
	dk := make([]byte, 32)
	rand.Read(dk)
	c, err := newDriveCrypt(dk)
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range []string{"a", "README.md", "naïve résumé.txt", "日本語", strings.Repeat("x", 175)} {
		e := c.encName(n)
		if strings.ContainsAny(e, "/") || len(e) > nameMax {
			t.Fatalf("name %q encrypted to bad component %q (%d)", n, e, len(e))
		}
		if d, err := c.decName(e); err != nil || d != n {
			t.Fatalf("name %q round trip: %q %v", n, d, err)
		}
		if c.encName(n) != e {
			t.Fatal("name encryption is not deterministic")
		}
	}
	p := "/src/app/main.go"
	if d, err := c.decPath(c.encPath(p)); err != nil || d != p || c.encPath("/") != "/" {
		t.Fatalf("path round trip %q %v", d, err)
	}
	if !strings.HasPrefix(c.encPath("/src/x"), c.encPath("/src")+"/") {
		t.Fatal("a child's encrypted path must start with its folder's encrypted path (moves and folder scopes)")
	}
	for _, pt := range [][]byte{{}, []byte("hello"), bytes.Repeat([]byte{7}, 1<<20)} {
		ct := c.sealContent(pt)
		if len(pt) > 0 && (int64(len(ct)) != int64(len(pt))+e2eeOverhead || plainSize(int64(len(ct))) != int64(len(pt))) {
			t.Fatal("ciphertext size")
		}
		if len(pt) > 0 && bytes.Contains(ct, pt[:min(len(pt), 5)]) && len(pt) < 100 {
			t.Fatal("plaintext visible in ciphertext")
		}
		got, err := c.openContent(ct)
		if err != nil || !bytes.Equal(got, pt) {
			t.Fatal("content round trip")
		}
		if len(ct) > 0 {
			ct[len(ct)-1] ^= 1
			if _, err := c.openContent(ct); err == nil {
				t.Fatal("tampered content was accepted")
			}
		}
	}
	h := sha256.Sum256([]byte("x"))
	hs := hex.EncodeToString(h[:])
	if eh := c.encHash(hs); eh == hs || c.decHash(eh) != hs || len(eh) != 64 {
		t.Fatal("hash permutation")
	}
	if k := "d1/c/" + hs; c.decChunkKey(c.encChunkKey(k)) != k || !strings.HasPrefix(c.encChunkKey(k), "d1/c/") {
		t.Fatal("chunk key")
	}
	other := make([]byte, 32)
	rand.Read(other)
	c2, _ := newDriveCrypt(other)
	if _, err := c2.decName(c.encName("secret")); err == nil {
		t.Fatal("another drive key decrypted a name")
	}
	if _, err := c2.openContent(c.sealContent([]byte("secret"))); err == nil {
		t.Fatal("another drive key decrypted content")
	}
}

func TestE2EEEnvelope(t *testing.T) {
	seed := make([]byte, 32)
	rand.Read(seed)
	k, err := xwingFromSeed(seed)
	if err != nil {
		t.Fatal(err)
	}
	if len(k.pk) != 1216 {
		t.Fatalf("X-Wing public key is %d bytes", len(k.pk))
	}
	dk := make([]byte, 32)
	rand.Read(dk)
	env, err := sealEnvelope(dk, k.pk, "drive1")
	if err != nil {
		t.Fatal(err)
	}
	got, err := k.openEnvelope(env, "drive1")
	if err != nil || !bytes.Equal(got, dk) {
		t.Fatal("envelope round trip", err)
	}
	if _, err := k.openEnvelope(env, "drive2"); err == nil {
		t.Fatal("envelope opened for another drive")
	}
	seed2 := make([]byte, 32)
	rand.Read(seed2)
	k2, _ := xwingFromSeed(seed2)
	if _, err := k2.openEnvelope(env, "drive1"); err == nil {
		t.Fatal("another key opened the envelope")
	}
}

// The JavaScript implementation (cli/e2ee.mjs) must produce the same bytes and open the same envelopes.
func TestE2EEInteropWithJS(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not installed")
	}
	seed, dk := make([]byte, 32), make([]byte, 32)
	rand.Read(seed)
	rand.Read(dk)
	k, _ := xwingFromSeed(seed)
	c, _ := newDriveCrypt(dk)
	goEnv, _ := sealEnvelope(dk, k.pk, "drv")
	names := []string{"a", "README.md", "naïve résumé.txt", "日本語"}
	content := [][]byte{[]byte("hello"), bytes.Repeat([]byte("abc"), 50000)}
	big := make([]byte, 12<<20)
	rand.Read(big)
	h := sha256.Sum256([]byte("x"))
	req := map[string]any{"seed": b64.EncodeToString(seed), "dk": b64.EncodeToString(dk), "drive": "drv", "names": names,
		"content": []string{b64.EncodeToString(content[0]), b64.EncodeToString(content[1])}, "hashes": []string{hex.EncodeToString(h[:])}, "env": goEnv,
		"big": base64.StdEncoding.EncodeToString(big)}
	in, _ := json.Marshal(req)
	cmd := exec.Command("node", filepath.Join("..", "cli", "test", "e2ee-interop.mjs"))
	cmd.Stdin = bytes.NewReader(in)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	outb, err := cmd.Output()
	if err != nil {
		t.Fatalf("node: %v %s", err, stderr.String())
	}
	var out struct {
		PK, FP, Opened        string
		Names, Paths, Content []string
		Hashes                []string
		Env                   Envelope
		CutsCli, CutsWeb      []int64
	}
	if err := json.Unmarshal(outb, &out); err != nil {
		t.Fatal(err)
	}
	if out.PK != b64.EncodeToString(k.pk) || out.FP != fingerprint(k.pk) {
		t.Fatal("JavaScript derived a different X-Wing public key from the same seed")
	}
	for i, n := range names {
		if out.Names[i] != c.encName(n) || out.Paths[i] != c.encPath("/"+n+"/x") {
			t.Fatalf("name %q differs between Go and JavaScript", n)
		}
	}
	for i, pt := range content {
		if out.Content[i] != b64.EncodeToString(c.sealContent(pt)) {
			t.Fatalf("content %d differs between Go and JavaScript", i)
		}
	}
	if out.Hashes[0] != c.encHash(hex.EncodeToString(h[:])) {
		t.Fatal("hash differs between Go and JavaScript")
	}
	if out.Opened != b64.EncodeToString(dk) {
		t.Fatal("JavaScript could not open the Go envelope")
	}
	got, err := k.openEnvelope(&out.Env, "drv")
	if err != nil || !bytes.Equal(got, dk) {
		t.Fatal("Go could not open the JavaScript envelope", err)
	}
	keyed, _ := cdcSplitG(bytes.NewReader(big), int64(len(big)), &c.gear)
	plain, _ := cdcSplit(bytes.NewReader(big), int64(len(big)))
	var lens, plens []int64
	for _, p := range keyed {
		lens = append(lens, p.Len)
	}
	for _, p := range plain {
		plens = append(plens, p.Len)
	}
	if fmt.Sprint(lens) != fmt.Sprint(out.CutsCli) || fmt.Sprint(lens) != fmt.Sprint(out.CutsWeb) {
		t.Fatalf("keyed chunk lengths differ: go %v cli %v web %v", lens, out.CutsCli, out.CutsWeb)
	}
	if fmt.Sprint(lens) == fmt.Sprint(plens) {
		t.Fatal("the drive's gear table cuts like the public one")
	}
}

// TestXWingVectors checks key generation and decapsulation against the official X-Wing test vectors
// (draft-connolly-cfrg-xwing-kem-11, Appendix C; testdata/xwing-vectors.json from the draft's repository).
func TestXWingVectors(t *testing.T) {
	b, err := os.ReadFile("testdata/xwing-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vs []struct{ Seed, Pk, Ct, Ss string }
	if err := json.Unmarshal(b, &vs); err != nil || len(vs) == 0 {
		t.Fatal("no vectors", err)
	}
	for i, v := range vs {
		seed, _ := hex.DecodeString(v.Seed)
		ct, _ := hex.DecodeString(v.Ct)
		k, err := xwingFromSeed(seed)
		if err != nil {
			t.Fatal(err)
		}
		if hex.EncodeToString(k.pk) != v.Pk {
			t.Fatalf("vector %d: public key differs", i)
		}
		ss, err := k.decaps(ct)
		if err != nil || hex.EncodeToString(ss) != v.Ss {
			t.Fatalf("vector %d: shared secret differs (%v)", i, err)
		}
	}
}

// TestE2EESkipsOtherKeys: a list answer drops entries this key can't decrypt (a re-key's copy, or files
// already re-encrypted with a newer key), and change feed events for them are ignored.
func TestE2EESkipsOtherKeys(t *testing.T) {
	k1, k2 := make([]byte, 32), make([]byte, 32)
	rand.Read(k1)
	rand.Read(k2)
	c1, _ := newDriveCrypt(k1)
	c2, _ := newDriveCrypt(k2)
	body, _ := json.Marshal(map[string]any{"entries": []any{
		map[string]any{"path": c1.encPath("/mine.txt"), "kind": "f", "size": 40},
		map[string]any{"path": c2.encPath("/theirs.txt"), "kind": "f", "size": 40},
		map[string]any{"path": rekeyDir, "kind": "d", "size": 0},
	}, "next": "abc"})
	out, err := c1.response(body, nil)
	if err != nil {
		t.Fatal(err)
	}
	var r struct {
		Entries []Meta
		Next    string
	}
	json.Unmarshal(out, &r)
	if len(r.Entries) != 1 || r.Entries[0].Path != "/mine.txt" || r.Next != "abc" {
		t.Fatalf("got %+v", r)
	}
	for _, ev := range []event{{Type: "commit", Path: rekeyDir + "/x"}, {Type: "commit", Path: c2.encPath("/a")}, {Type: "rekey", Path: "/"}} {
		if c1.decEvent(&ev) {
			t.Fatalf("event %+v should be ignored", ev)
		}
	}
	ev := event{Type: "rename", Path: c1.encPath("/a"), To: c1.encPath("/b")}
	if !c1.decEvent(&ev) || ev.Path != "/a" || ev.To != "/b" {
		t.Fatalf("event %+v", ev)
	}
}
