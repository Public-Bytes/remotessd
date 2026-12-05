package main

// The mount's side of an end-to-end encrypted drive (docs/e2ee.md). Every request to the drive goes through
// API.callOn, which hands it to request() below: paths and names are encrypted, file contents are sealed,
// and chunk keys and hashes are replaced by their encrypted forms. The answer is translated back, so the
// rest of the mount (cache, journal, NFS) sees plaintext names, sizes, hashes and bytes, as on a plain drive.

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

type respFn func(b []byte, h http.Header) ([]byte, error)

func cloneQuery(q url.Values) url.Values {
	c := url.Values{}
	for k, v := range q {
		c[k] = append([]string(nil), v...)
	}
	return c
}

func sha256hex(b []byte) string { s := sha256.Sum256(b); return hex.EncodeToString(s[:]) }

// sealLink and openLink: a link's target is stored as base64url text of its sealed bytes, since the drive
// keeps targets as text.
func (c *driveCrypt) sealLink(t string) string { return b64.EncodeToString(c.sealContent([]byte(t))) }
func (c *driveCrypt) openLink(s []byte) ([]byte, error) {
	raw, err := b64.DecodeString(string(s))
	if err != nil {
		return nil, errE2EEData
	}
	return c.openContent(raw)
}

// request translates one request and returns the function that translates its answer.
func (c *driveCrypt) request(prefix func() string, method, op string, q url.Values, body []byte) (url.Values, []byte, respFn, error) {
	q = cloneQuery(q)
	for _, k := range []string{"path", "to"} {
		if v := q.Get(k); v != "" {
			q.Set(k, c.encPath(v))
		}
	}
	if t := q.Get("target"); t != "" {
		q.Set("target", c.sealLink(t))
	}
	post := c.response
	switch op {
	case "chunk":
		if method == "PUT" {
			pt := body
			k := prefix() + "/c/" + sha256hex(pt)
			q.Set("k", c.encChunkKey(k))
			body = c.sealContent(pt)
			post = func(b []byte, _ http.Header) ([]byte, error) {
				var r map[string]any
				if err := json.Unmarshal(b, &r); err != nil {
					return nil, err
				}
				if s, ok := r["key"].(string); ok {
					r["key"] = c.decChunkKey(s)
				}
				r["size"] = len(pt)
				return json.Marshal(r)
			}
			break
		}
		if k := q.Get("k"); k != "" {
			q.Set("k", c.encChunkKey(k))
		}
		// A GCM-sealed chunk can only be checked whole, so a ranged read fetches the chunk and cuts it here.
		off, hasOff := q.Get("off"), q.Has("off")
		ln := q.Get("len")
		q.Del("off")
		q.Del("len")
		post = func(b []byte, _ http.Header) ([]byte, error) {
			pt, err := c.openContent(b)
			if err != nil || !hasOff {
				return pt, err
			}
			o, _ := strconv.ParseInt(off, 10, 64)
			n, _ := strconv.ParseInt(ln, 10, 64)
			if o < 0 || o > int64(len(pt)) {
				return nil, errors.New("e2ee: range outside the chunk")
			}
			return pt[o:min(o+n, int64(len(pt)))], nil
		}
	case "write":
		q.Set("hash", c.encHash(sha256hex(body)))
		body = c.sealContent(body)
	case "readmany":
		var r struct {
			Paths []string `json:"paths"`
		}
		if err := json.Unmarshal(body, &r); err != nil {
			return nil, nil, nil, err
		}
		for i, p := range r.Paths {
			r.Paths[i] = c.encPath(p)
		}
		body, _ = json.Marshal(r)
	case "batch":
		b, err := c.batchBody(body)
		if err != nil {
			return nil, nil, nil, err
		}
		body = b
	case "commit":
		if len(body) > 0 {
			var f map[string]any
			if err := json.Unmarshal(body, &f); err != nil {
				return nil, nil, nil, err
			}
			c.encChunks(f)
			body, _ = json.Marshal(f)
		}
	case "read":
		post = func(b []byte, h http.Header) ([]byte, error) {
			kind := ""
			if xm := h.Get("x-meta"); xm != "" {
				var m map[string]any
				if json.Unmarshal([]byte(xm), &m) == nil {
					kind, _ = m["kind"].(string)
					c.walk(m)
					if nb, err := json.Marshal(m); err == nil {
						h.Set("x-meta", string(nb))
					}
				}
			}
			if kind == "l" {
				return c.openLink(b)
			}
			return c.openContent(b)
		}
	}
	return q, body, post, nil
}

// encChunks encrypts the chunk list of a commit body ({size, chunks}) in place: keys and sizes.
func (c *driveCrypt) encChunks(f map[string]any) {
	list, ok := f["chunks"].([]any)
	if !ok {
		return
	}
	var total int64
	for _, x := range list {
		p, ok := x.([]any)
		if !ok || len(p) < 2 {
			continue
		}
		if k, ok := p[0].(string); ok {
			p[0] = c.encChunkKey(k)
		}
		n := toInt(p[1])
		if n > 0 {
			n += e2eeOverhead
		}
		p[1] = n
		total += n
	}
	f["size"] = total
}

func toInt(v any) int64 {
	switch x := v.(type) {
	case float64:
		return int64(x)
	case json.Number:
		n, _ := x.Int64()
		return n
	case int64:
		return x
	case int:
		return int64(x)
	}
	return 0
}

// batchBody re-encodes a batch: 4-byte header length, JSON header {items}, then inline files' bytes.
func (c *driveCrypt) batchBody(body []byte) ([]byte, error) {
	if len(body) < 4 {
		return nil, errors.New("e2ee: short batch")
	}
	hl := int(body[0])<<24 | int(body[1])<<16 | int(body[2])<<8 | int(body[3])
	if 4+hl > len(body) {
		return nil, errors.New("e2ee: bad batch header")
	}
	dec := json.NewDecoder(bytes.NewReader(body[4 : 4+hl]))
	dec.UseNumber()
	var hdr struct {
		Items []map[string]any `json:"items"`
	}
	if err := dec.Decode(&hdr); err != nil {
		return nil, err
	}
	data := body[4+hl:]
	var out bytes.Buffer
	for _, it := range hdr.Items {
		for _, k := range []string{"path", "to", "from"} {
			if s, ok := it[k].(string); ok {
				it[k] = c.encPath(s)
			}
		}
		f, ok := it["f"].(map[string]any)
		if !ok {
			continue
		}
		if l, ok := f["len"]; ok {
			n := toInt(l)
			if n < 0 || n > int64(len(data)) {
				return nil, errors.New("e2ee: batch data shorter than its items")
			}
			pt := data[:n]
			data = data[n:]
			ct := c.sealContent(pt)
			f["len"] = len(ct)
			f["hash"] = c.encHash(sha256hex(pt))
			out.Write(ct)
		} else {
			c.encChunks(f)
		}
	}
	hj, err := json.Marshal(hdr)
	if err != nil {
		return nil, err
	}
	res := []byte{byte(len(hj) >> 24), byte(len(hj) >> 16), byte(len(hj) >> 8), byte(len(hj))}
	res = append(append(res, hj...), out.Bytes()...)
	return res, nil
}

// response translates a JSON answer: every entry in it (anything with a path) gets its plaintext path,
// sizes, hash, chunk keys and bytes back.
func (c *driveCrypt) response(b []byte, _ http.Header) ([]byte, error) {
	if len(b) == 0 || (b[0] != '{' && b[0] != '[') {
		return b, nil
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return b, nil
	}
	v, err := c.walkAny(v)
	if err != nil {
		return nil, err
	}
	return json.Marshal(v)
}

// rekeyDir is where a re-key writes its re-encrypted copy (docs/e2ee.md); clients don't show it.
const rekeyDir = "/.rssd-rekey"

// errSkip marks an entry whose name this key can't decrypt: a re-key's copy, or a file already
// re-encrypted with a newer key. Such entries are left out of lists.
var errSkip = errors.New("e2ee: entry encrypted with another key")

// walkAny translates v and returns it; a list loses the entries walk can't decrypt.
func (c *driveCrypt) walkAny(v any) (any, error) {
	switch x := v.(type) {
	case map[string]any:
		return x, c.walk(x)
	case []any:
		out := x[:0]
		for _, e := range x {
			nv, err := c.walkAny(e)
			if errors.Is(err, errSkip) {
				continue
			}
			if err != nil {
				return nil, err
			}
			out = append(out, nv)
		}
		return out, nil
	}
	return v, nil
}

func (c *driveCrypt) walk(m map[string]any) error {
	_, entry := m["path"]
	if entry {
		if err := c.entry(m); err != nil {
			return err
		}
	}
	if ms, ok := m["missing"].([]any); ok {
		for i, k := range ms {
			if s, ok := k.(string); ok {
				ms[i] = c.decChunkKey(s)
			}
		}
	}
	for k, v := range m {
		if entry && (k == "chunks" || k == "data") {
			continue
		}
		if k == "next" || k == "cursor" || k == "after" || k == "missing" {
			continue // opaque position markers, sent back as they came
		}
		nv, err := c.walkAny(v)
		if err != nil {
			return err
		}
		m[k] = nv
	}
	return nil
}

func (c *driveCrypt) entry(m map[string]any) error {
	for _, k := range []string{"path", "parent", "to"} {
		if s, ok := m[k].(string); ok && s != "" {
			d, err := c.decPath(s)
			if err != nil {
				return fmt.Errorf("%w: %s %s", errSkip, k, s)
			}
			m[k] = d
		}
	}
	if h, ok := m["hash"].(string); ok {
		m["hash"] = c.decHash(h)
	}
	kind, _ := m["kind"].(string)
	var chunked bool
	if list, ok := m["chunks"].([]any); ok && len(list) > 0 {
		chunked = true
		var total int64
		for _, x := range list {
			p, ok := x.([]any)
			if !ok || len(p) < 2 {
				continue
			}
			if s, ok := p[0].(string); ok {
				p[0] = c.decChunkKey(s)
			}
			n := plainSize(toInt(p[1]))
			p[1] = n
			total += n
		}
		if kind == "f" || kind == "" {
			m["size"] = total
		}
	}
	if s, ok := m["data"].(string); ok && s != "" {
		raw, err := base64.StdEncoding.DecodeString(s)
		if err != nil {
			return err
		}
		var pt []byte
		if kind == "l" {
			pt, err = c.openLink(raw)
		} else {
			pt, err = c.openContent(raw)
		}
		if err != nil {
			return err
		}
		m["data"] = base64.StdEncoding.EncodeToString(pt)
		if _, ok := m["size"]; ok {
			m["size"] = len(pt)
		}
		return nil
	}
	if sz, ok := m["size"]; ok && !chunked {
		switch kind {
		case "f":
			m["size"] = plainSize(toInt(sz))
		case "l": // base64url text of nonce + sealed target
			m["size"] = plainSize(toInt(sz) * 3 / 4)
		}
	}
	return nil
}

// linkCode is the code `remotessd e2ee link` shows for a key (cli/e2ee.mjs linkCode).
func linkCode(fp string) string {
	c := strings.ToUpper(fp[:min(20, len(fp))])
	var parts []string
	for i := 0; i < len(c); i += 4 {
		parts = append(parts, c[i:min(i+4, len(c))])
	}
	return strings.Join(parts, "-")
}

// decEvent turns a change feed event's paths back into plaintext. It returns false for an event the mount
// should not act on: a re-key's copy, or names this key can't decrypt.
func (c *driveCrypt) decEvent(ev *event) bool {
	if ev.Type == "rekey" || ev.Path == rekeyDir || strings.HasPrefix(ev.Path, rekeyDir+"/") {
		return false
	}
	p, err := c.decPath(ev.Path)
	if err != nil {
		return false
	}
	ev.Path = p
	if ev.To != "" {
		if p, err = c.decPath(ev.To); err != nil {
			return false
		}
		ev.To = p
	}
	return true
}

// reloadE2EE opens the drive key again after a re-key (the drive answered EE2EEKEY, or sent a rekey
// event). Paths and plaintext in the cache and journal stay valid, since they never held ciphertext.
func (a *API) reloadE2EE(old *driveCrypt) error {
	a.reload.Lock()
	defer a.reload.Unlock()
	if a.crypt.Load() != old {
		return nil // another request already did it
	}
	err := a.loadE2EE(a.keyFile)
	if err != nil {
		log.Printf("e2ee: opening the new drive key: %v", err)
	} else {
		log.Printf("e2ee: the drive was re-keyed; now using key %d", a.crypt.Load().epoch)
	}
	return err
}

// loadE2EE opens the drive key with this device's key file: it asks the drive for the envelope stored under
// the key file's fingerprint. It also checks that the drive is encrypted exactly when a key file is given,
// so a plain client never writes plaintext into an encrypted drive and the other way round.
func (a *API) loadE2EE(keyFile []byte) error {
	var dev *xwingKey
	fp := ""
	if keyFile != nil {
		k, err := parseKeyFile(keyFile)
		if err != nil {
			return err
		}
		dev, fp = k, fingerprint(k.pk)
	}
	req, _ := http.NewRequest("GET", a.base+"/api/e2ee?fp="+fp, nil)
	setAuth(req.Header, a.key)
	res, err := a.hc.Do(req)
	if err != nil {
		return err
	}
	b, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if res.StatusCode == 404 && dev == nil {
		return nil // a server without end-to-end encryption
	}
	if res.StatusCode != 200 {
		return fmt.Errorf("e2ee: drive answered %d: %s", res.StatusCode, strings.TrimSpace(string(b[:min(len(b), 200)])))
	}
	var r struct {
		Enabled  bool      `json:"enabled"`
		Epoch    int       `json:"epoch"`
		Envelope *Envelope `json:"envelope"`
		Server   *struct {
			Holds bool `json:"holds"`
		} `json:"server"`
	}
	if err := json.Unmarshal(b, &r); err != nil {
		return err
	}
	switch {
	case !r.Enabled && dev == nil:
		return nil
	case dev == nil && r.Server != nil && r.Server.Holds:
		// The server holds a copy of the drive key and translates this mount's requests.
		log.Printf("encrypted drive: the server holds a copy of its key; without a key file this mount sends plain requests")
		return nil
	case !r.Enabled:
		return errors.New("e2ee: a key file was given, but this drive isn't encrypted")
	case dev == nil:
		return errors.New("this drive is in end-to-end mode: give this device's key file (DRIVE_E2EE_KEY_FILE); get one with `remotessd e2ee link`")
	case r.Envelope == nil:
		return fmt.Errorf("e2ee: this device isn't approved for the drive yet; on a device that has the key, run `remotessd e2ee approve %s`", linkCode(fp))
	}
	dk, err := dev.openEnvelope(r.Envelope, a.chunkPrefix())
	if err != nil {
		return err
	}
	c, err := newDriveCrypt(dk)
	if err != nil {
		return err
	}
	c.epoch = max(r.Epoch, 1)
	a.keyFile = keyFile
	a.crypt.Store(c)
	return nil
}
