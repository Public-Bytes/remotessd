package main

// Live check of an end-to-end encrypted drive against a real remoteSSD server (a test deployment with
// TEST_KEY). It drives the mount's own request code (API.callOn, Batcher, uploadChunked) and then reads the
// same drive without the key, to show the server holds only ciphertext.
//
//   E2EE_TEST_URL=https://... E2EE_TEST_KEY=... go test -run TestE2EELive -v .

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func liveJSON(t *testing.T, method, u, auth string, hdr map[string]string, body any) map[string]any {
	t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, u, rd)
	req.Header.Set("content-type", "application/json")
	if auth != "" {
		req.Header.Set("authorization", "Bearer "+auth)
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var m map[string]any
	b, _ := io.ReadAll(res.Body)
	json.Unmarshal(b, &m)
	if m == nil {
		m = map[string]any{}
	}
	m["_status"] = float64(res.StatusCode)
	return m
}

func TestE2EELive(t *testing.T) {
	base, tk := os.Getenv("E2EE_TEST_URL"), os.Getenv("E2EE_TEST_KEY")
	if base == "" || tk == "" {
		t.Skip("E2EE_TEST_URL and E2EE_TEST_KEY not set")
	}
	th := map[string]string{"x-test-key": tk}
	// Sign in a fresh test account and make a whole-drive key for this "device".
	email := "e2ee-live-" + randHex(4) + "@example.com"
	r := liveJSON(t, "POST", base+"/api/auth/request", "", th, map[string]any{"email": email, "captcha": "XXXX.DUMMY.TOKEN.XXXX"})
	link, _ := r["testLink"].(string)
	lu, err := url.Parse(link)
	if err != nil || link == "" {
		t.Fatalf("sign-in request: %v", r)
	}
	r = liveJSON(t, "POST", base+"/api/auth/verify", "", th, map[string]any{"token": lu.Query().Get("token")})
	session, _ := r["session"].(string)
	drive, _ := r["drive"].(string)
	if session == "" {
		t.Fatalf("verify: %v", r)
	}
	r = liveJSON(t, "POST", base+"/api/keys", session, nil, map[string]any{"name": "Desktop: e2ee test"})
	key, _ := r["key"].(string)

	// Turn encryption on: this device's envelope and a recovery kit's.
	seed, rseed, dk := make([]byte, 32), make([]byte, 32), make([]byte, 32)
	rand.Read(seed)
	rand.Read(rseed)
	rand.Read(dk)
	dev, _ := xwingFromSeed(seed)
	rec, _ := xwingFromSeed(rseed)
	e1, _ := sealEnvelope(dk, dev.pk, drive)
	e2, _ := sealEnvelope(dk, rec.pk, drive)
	r = liveJSON(t, "POST", base+"/api/e2ee/enable", key, nil, map[string]any{"envelopes": []any{
		map[string]any{"fp": fingerprint(dev.pk), "pk": b64.EncodeToString(dev.pk), "label": "this device", "self": true, "envelope": e1},
		map[string]any{"fp": fingerprint(rec.pk), "pk": b64.EncodeToString(rec.pk), "label": "recovery kit", "envelope": e2}}})
	if r["_status"].(float64) == 409 {
		// A new drive starts encrypted, with remoteSSD holding the key: this device and the recovery kit get
		// copies from it, and removing remoteSSD's copy puts the drive in end-to-end mode.
		st := liveJSON(t, "GET", base+"/api/e2ee", key, nil, nil)
		srv, _ := st["server"].(map[string]any)
		sfp, _ := srv["fp"].(string)
		r = liveJSON(t, "POST", base+"/api/e2ee/grant", key, nil, map[string]any{"recipients": []any{
			map[string]any{"fp": fingerprint(dev.pk), "pk": b64.EncodeToString(dev.pk), "label": "this device", "self": true},
			map[string]any{"fp": fingerprint(rec.pk), "pk": b64.EncodeToString(rec.pk), "label": "recovery kit"}}})
		if r["_status"].(float64) != 200 {
			t.Fatalf("grant: %v", r)
		}
		st = liveJSON(t, "GET", base+"/api/e2ee?fp="+fingerprint(dev.pk), key, nil, nil)
		raw, _ := json.Marshal(st["envelope"])
		var env Envelope
		if err := json.Unmarshal(raw, &env); err != nil {
			t.Fatalf("envelope: %v", err)
		}
		if dk, err = dev.openEnvelope(&env, drive); err != nil {
			t.Fatalf("open the granted envelope: %v", err)
		}
		if r = liveJSON(t, "DELETE", base+"/api/e2ee/envelopes/"+sfp, key, nil, nil); r["_status"].(float64) != 200 {
			t.Fatalf("remove remoteSSD's copy: %v", r)
		}
	} else if r["_status"].(float64) != 200 {
		t.Fatalf("enable: %v", r)
	}

	cnt := &Counters{Net: map[string]int64{}, Hit: map[string]int64{}, Misc: map[string]int64{}, Lat: map[string]*latStat{}}
	newAPI := func() *API {
		return &API{base: strings.TrimRight(base, "/"), key: key, drive: "-", cid: randHex(8),
			hc: &http.Client{Timeout: 60 * time.Second}, sem: make(chan struct{}, 16), cnt: cnt}
	}
	kf, _ := json.Marshal(e2eeKeyFile{V: 1, Seed: b64.EncodeToString(seed)})
	if err := newAPI().loadE2EE(nil); err == nil || !strings.Contains(err.Error(), "end-to-end mode") {
		t.Fatalf("mounting an encrypted drive without a key file must fail: %v", err)
	}
	api := newAPI()
	if err := api.loadE2EE(kf); err != nil || api.crypt.Load() == nil {
		t.Fatalf("load: %v", err)
	}
	f := &FS{api: api, cnt: cnt, cache: newDiskCache(t.TempDir(), 1<<30), batch: newBatcher(api, cnt, 4)}

	// Writes through the mount's own code.
	secret := []byte("launch codes 4815162342, do not share")
	if _, err := f.batch.do(map[string]any{"op": "mkdir", "path": "/Secret Plans"}, nil); err != nil {
		t.Fatal("mkdir", err)
	}
	m, err := f.batch.do(map[string]any{"op": "commit", "path": "/Secret Plans/notes.txt", "f": map[string]any{"len": len(secret)}}, secret)
	if err != nil || m.Path != "/Secret Plans/notes.txt" || m.Size != int64(len(secret)) || m.Hash != sha256hex(secret) {
		t.Fatalf("inline commit: %+v %v", m, err)
	}
	marker := []byte("TOP-SECRET-MARKER ")
	big := bytes.Repeat(marker, 9<<20/len(marker)) // about 9 MB: several chunks
	big = append(big, secret...)
	m, err = f.uploadChunked("/Secret Plans/model.bin", map[string]any{"op": "commit", "path": "/Secret Plans/model.bin"}, bytes.NewReader(big), int64(len(big)), true)
	if err != nil || m.Size != int64(len(big)) || len(m.Chunks) < 2 {
		t.Fatalf("chunked upload: %+v %v", m, err)
	}
	var sum int64
	for _, c := range m.Chunks {
		sum += c.Size
	}
	if sum != m.Size {
		t.Fatal("chunk sizes don't add up to the file size")
	}
	// Reads.
	ents, err := api.listDir("/Secret Plans")
	if err != nil || len(ents) != 2 {
		t.Fatalf("list: %v %d", err, len(ents))
	}
	for _, e := range ents {
		if e.Path == "/Secret Plans/notes.txt" && (!bytes.Equal(e.Data, secret) || e.Size != int64(len(secret))) {
			t.Fatalf("listing carries the small file's plaintext: %q", e.Data)
		}
	}
	st, err := api.meta("GET", "stat", url.Values{"path": {"/Secret Plans/model.bin"}}, nil)
	if err != nil || st.Size != int64(len(big)) {
		t.Fatalf("stat: %+v %v", st, err)
	}
	b, h, err := api.call("GET", "read", url.Values{"path": {"/Secret Plans/notes.txt"}, "inlineOnly": {"1"}}, nil)
	var xm Meta
	json.Unmarshal([]byte(h.Get("x-meta")), &xm)
	if err != nil || !bytes.Equal(b, secret) || xm.Hash != sha256hex(secret) {
		t.Fatalf("inline read: %q %v %s", b, err, xm.Hash)
	}
	var got []byte
	for _, c := range st.Chunks {
		cb, _, err := api.call("GET", "chunk", url.Values{"k": {c.Key}}, nil)
		if err != nil || int64(len(cb)) != c.Size {
			t.Fatalf("chunk read: %v %d/%d", err, len(cb), c.Size)
		}
		got = append(got, cb...)
	}
	if !bytes.Equal(got, big) {
		t.Fatal("the big file read back differs")
	}
	rb, _, err := api.call("GET", "chunk", url.Values{"k": {st.Chunks[1].Key}, "off": {"1000"}, "len": {"5000"}}, nil)
	if err != nil || !bytes.Equal(rb, big[st.Chunks[0].Size+1000:st.Chunks[0].Size+6000]) {
		t.Fatalf("ranged chunk read: %v", err)
	}
	mb, _, err := api.call("POST", "readmany", url.Values{}, []byte(`{"paths":["/Secret Plans/notes.txt"]}`))
	if err != nil || !bytes.Contains(mb, []byte(`"path":"/Secret Plans/notes.txt"`)) {
		t.Fatalf("readmany: %s %v", mb, err)
	}
	tb, _, err := api.call("GET", "tree", url.Values{"path": {"/"}}, nil)
	if err != nil || !bytes.Contains(tb, []byte(`"/Secret Plans/model.bin"`)) {
		t.Fatalf("tree: %v", err)
	}
	if _, err := api.meta("POST", "mv", url.Values{"path": {"/Secret Plans/notes.txt"}, "to": {"/Secret Plans/renamed notes.txt"}}, nil); err != nil {
		t.Fatal("mv", err)
	}
	if _, err := api.meta("POST", "symlink", url.Values{"path": {"/Secret Plans/link"}, "target": {"renamed notes.txt"}}, nil); err != nil {
		t.Fatal("symlink", err)
	}
	lb, _, err := api.call("GET", "read", url.Values{"path": {"/Secret Plans/link"}}, nil)
	if err != nil || string(lb) != "renamed notes.txt" {
		t.Fatalf("readlink: %q %v", lb, err)
	}
	ents, _ = api.listDir("/Secret Plans")
	names := map[string]int64{}
	for _, e := range ents {
		names[baseOf(e.Path)] = e.Size
	}
	if _, ok := names["renamed notes.txt"]; !ok || names["link"] != int64(len("renamed notes.txt")) {
		t.Fatalf("listing after rename and link: %v", names)
	}

	// The same drive without the key: only ciphertext. Plain requests (with the key number, without
	// decryption) show what the server holds.
	rawGet := func(path string, ep int) []byte {
		req, _ := http.NewRequest("GET", base+path, nil)
		req.Header.Set("authorization", "Bearer "+key)
		if ep > 0 {
			req.Header.Set("x-e2ee", strconv.Itoa(ep))
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return b
	}
	var rawList struct{ Entries []Meta }
	json.Unmarshal(rawGet("/d/-/list?path=/&data=1", 1), &rawList)
	if len(rawList.Entries) != 1 || strings.Contains(rawList.Entries[0].Path, "Secret") {
		t.Fatalf("raw root listing shows a plaintext name: %+v", rawList)
	}
	encDir := rawList.Entries[0].Path
	var rawIn struct{ Entries []Meta }
	json.Unmarshal(rawGet("/d/-/list?data=1&path="+url.QueryEscape(encDir), 1), &rawIn)
	rawEnts := rawIn.Entries
	for _, e := range rawEnts {
		if strings.Contains(e.Path, "notes") || strings.Contains(e.Path, "model") || bytes.Contains(e.Data, []byte("launch")) {
			t.Fatalf("raw entry shows plaintext: %s %q", e.Path, e.Data)
		}
	}
	var rawSt Meta
	json.Unmarshal(rawGet("/d/-/stat?path="+url.QueryEscape(api.crypt.Load().encPath("/Secret Plans/model.bin")), 1), &rawSt)
	for _, c := range rawSt.Chunks {
		cb := rawGet("/d/-/chunk?k="+url.QueryEscape(c.Key), 0)
		if bytes.Contains(cb, marker) || bytes.Contains(cb, secret) || len(cb) < 1000 {
			t.Fatalf("a stored chunk holds plaintext, or was not read (%d bytes)", len(cb))
		}
	}
	if !bytes.Contains(rawGet("/d/-/list?path=/", 0), []byte("EE2EE")) {
		t.Fatal("a read without the key number was answered")
	}

	// A second device gets the drive key only once a device that has it adds an envelope for it; the recovery
	// kit opens its own envelope.
	seed2 := make([]byte, 32)
	rand.Read(seed2)
	dev2, _ := xwingFromSeed(seed2)
	kf2, _ := json.Marshal(e2eeKeyFile{V: 1, Seed: b64.EncodeToString(seed2)})
	if err := newAPI().loadE2EE(kf2); err == nil {
		t.Fatal("a device without an envelope opened the drive")
	}
	_ = dev2
	e3, _ := sealEnvelope(api.cryptKeyForTest(dk), dev2.pk, drive)
	r = liveJSON(t, "PUT", base+"/api/e2ee/envelopes", key, nil, map[string]any{"fp": fingerprint(dev2.pk), "pk": b64.EncodeToString(dev2.pk), "label": "second laptop", "envelope": e3})
	api2 := newAPI()
	if err := api2.loadE2EE(kf2); err != nil {
		t.Fatalf("second device: %v", err)
	}
	if b, _, err := api2.call("GET", "read", url.Values{"path": {"/Secret Plans/renamed notes.txt"}, "inlineOnly": {"1"}}, nil); err != nil || !bytes.Equal(b, secret) {
		t.Fatalf("second device read: %q %v", b, err)
	}
	rkf, _ := json.Marshal(e2eeKeyFile{V: 1, Seed: b64.EncodeToString(rseed)})
	if err := newAPI().loadE2EE(rkf); err != nil {
		t.Fatalf("recovery kit: %v", err)
	}

	// A re-key (run by the CLI) while this client holds the old key: its next request is refused with
	// EE2EEKEY, it opens the new envelope by itself and the request goes through.
	if _, err := exec.LookPath("node"); err == nil {
		cfg := t.TempDir()
		os.WriteFile(filepath.Join(cfg, "e2ee-"+drive+".json"), kf, 0o600)
		cmd := exec.Command("node", filepath.Join("..", "cli", "remotessd.mjs"), "e2ee", "rekey")
		cmd.Env = append(os.Environ(), "REMOTESSD_URL="+base, "REMOTESSD_KEY="+key, "REMOTESSD_CONFIG_DIR="+cfg, "REMOTESSD_E2EE_KEY_FILE=")
		if out, err := cmd.CombinedOutput(); err != nil || !strings.Contains(string(out), "uses key 2") {
			t.Fatalf("rekey: %v %s", err, out)
		}
		old := api.crypt.Load()
		b, _, err := api.call("GET", "read", url.Values{"path": {"/Secret Plans/renamed notes.txt"}, "inlineOnly": {"1"}}, nil)
		if err != nil || !bytes.Equal(b, secret) || api.crypt.Load() == old || api.crypt.Load().epoch != 2 {
			t.Fatalf("read after the re-key: %q %v", b, err)
		}
		st2, err := api.meta("GET", "stat", url.Values{"path": {"/Secret Plans/model.bin"}}, nil)
		if err != nil || st2.Size != int64(len(big)) {
			t.Fatalf("stat after the re-key: %+v %v", st2, err)
		}
		var got2 []byte
		for _, c := range st2.Chunks {
			cb, _, err := api.call("GET", "chunk", url.Values{"k": {c.Key}}, nil)
			if err != nil {
				t.Fatal(err)
			}
			got2 = append(got2, cb...)
		}
		if !bytes.Equal(got2, big) {
			t.Fatal("the big file differs after the re-key")
		}
		if _, err := f.batch.do(map[string]any{"op": "commit", "path": "/Secret Plans/after.txt", "f": map[string]any{"len": 5}}, []byte("after")); err != nil {
			t.Fatal("write after the re-key", err)
		}
		lb, _, err := api.call("GET", "read", url.Values{"path": {"/Secret Plans/link"}}, nil)
		if err != nil || string(lb) != "renamed notes.txt" {
			t.Fatalf("link after the re-key: %q %v", lb, err)
		}
	}
	t.Logf("drive %s: %d raw entries under %s, all ciphertext", drive, len(rawEnts), encDir)
}

// cryptKeyForTest returns the drive key the test made (the API keeps only derived keys).
func (a *API) cryptKeyForTest(dk []byte) []byte { return dk }

// TestE2EECrossClient reads, with the mount's code, a file the CLI wrote (cli/test/e2ee-live.mjs writes the
// handoff file named by E2EE_CROSS).
func TestE2EECrossClient(t *testing.T) {
	hf := os.Getenv("E2EE_CROSS")
	if hf == "" {
		t.Skip("E2EE_CROSS not set")
	}
	var h struct {
		URL, Key, KeyFile, Path, Sha string
		Size                         int64
	}
	b, err := os.ReadFile(hf)
	if err != nil || json.Unmarshal(b, &h) != nil {
		t.Fatal(err)
	}
	kf, err := os.ReadFile(h.KeyFile)
	if err != nil {
		t.Fatal(err)
	}
	cnt := &Counters{Net: map[string]int64{}, Hit: map[string]int64{}, Misc: map[string]int64{}, Lat: map[string]*latStat{}}
	api := &API{base: h.URL, key: h.Key, drive: "-", cid: randHex(8), hc: &http.Client{Timeout: 60 * time.Second}, sem: make(chan struct{}, 16), cnt: cnt}
	if err := api.loadE2EE(kf); err != nil {
		t.Fatal(err)
	}
	st, err := api.meta("GET", "stat", url.Values{"path": {h.Path}}, nil)
	if err != nil || st.Size != h.Size {
		t.Fatalf("stat: %+v %v", st, err)
	}
	var all []byte
	for _, c := range st.Chunks {
		cb, _, err := api.call("GET", "chunk", url.Values{"k": {c.Key}}, nil)
		if err != nil {
			t.Fatal(err)
		}
		all = append(all, cb...)
	}
	if sha256hex(all) != h.Sha {
		t.Fatal("the mount read different bytes than the CLI wrote")
	}
}
