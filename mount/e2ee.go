package main

// End-to-end encryption for an encrypted drive (docs/e2ee.md has the format).
//
// Every drive has one 32-byte drive key. It never leaves a device in the clear: the drive stores one
// envelope per device or agent, the drive key encrypted to that recipient's X-Wing public key
// (ML-KEM-768 combined with X25519, draft-connolly-cfrg-xwing-kem), so breaking the envelope needs both
// ML-KEM and X25519 broken. From the drive key, HKDF-SHA256 derives the keys below:
//
//   - content: AES-256-GCM. The 12-byte nonce is HMAC-SHA256(content-iv key, plaintext) cut to 12 bytes,
//     so the same bytes encrypt to the same ciphertext in one drive: unchanged chunks are not uploaded
//     again, as on a plain drive. Ciphertext = nonce || sealed bytes (28 bytes longer). Empty stays empty.
//   - names: each path component is encrypted on its own, so the drive can still move, list and scope
//     folders: SIV = HMAC-SHA256(name-iv key, name) cut to 16 bytes, then AES-256-CTR with the SIV as the
//     counter block. The component is base64url(SIV || ciphertext) and decrypting checks the SIV.
//   - hashes and chunk keys: a 32-byte SHA-256 is encrypted with AES-256 as two chained blocks (a keyed
//     permutation), so the drive can store and dedupe by it without learning the plaintext hash.

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/mlkem"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha3"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
)

const (
	e2eeOverhead = 12 + 16 // nonce + GCM tag per encrypted piece
	xwingPKLen   = mlkem.EncapsulationKeySize768 + 32
	xwingCTLen   = mlkem.CiphertextSize768 + 32
)

var (
	xwingLabel  = []byte(`\.//^\`)
	b64         = base64.RawURLEncoding
	errE2EEName = errors.New("e2ee: name was not encrypted with this drive's key")
	errE2EEData = errors.New("e2ee: content failed authentication")
)

// ---------- X-Wing KEM ----------

type xwingKey struct {
	dk  *mlkem.DecapsulationKey768
	skX *ecdh.PrivateKey
	pk  []byte
}

// xwingFromSeed expands a 32-byte seed into the key pair, as X-Wing's GenerateKeyPairDerand:
// SHAKE256(seed) gives 64 bytes of ML-KEM-768 seed (d || z) and the 32-byte X25519 secret.
func xwingFromSeed(seed []byte) (*xwingKey, error) {
	if len(seed) != 32 {
		return nil, errors.New("xwing: seed must be 32 bytes")
	}
	x := sha3.NewSHAKE256()
	x.Write(seed)
	exp := make([]byte, 96)
	x.Read(exp)
	dk, err := mlkem.NewDecapsulationKey768(exp[:64])
	if err != nil {
		return nil, err
	}
	skX, err := ecdh.X25519().NewPrivateKey(exp[64:96])
	if err != nil {
		return nil, err
	}
	pk := append(dk.EncapsulationKey().Bytes(), skX.PublicKey().Bytes()...)
	return &xwingKey{dk: dk, skX: skX, pk: pk}, nil
}

func xwingCombine(ssM, ssX, ctX, pkX []byte) []byte {
	h := sha3.New256()
	h.Write(ssM)
	h.Write(ssX)
	h.Write(ctX)
	h.Write(pkX)
	h.Write(xwingLabel)
	return h.Sum(nil)
}

// xwingEncaps returns (shared secret, ciphertext) for the public key pk.
func xwingEncaps(pk []byte) ([]byte, []byte, error) {
	if len(pk) != xwingPKLen {
		return nil, nil, errors.New("xwing: bad public key length")
	}
	ek, err := mlkem.NewEncapsulationKey768(pk[:mlkem.EncapsulationKeySize768])
	if err != nil {
		return nil, nil, err
	}
	pkX, err := ecdh.X25519().NewPublicKey(pk[mlkem.EncapsulationKeySize768:])
	if err != nil {
		return nil, nil, err
	}
	ssM, ctM := ek.Encapsulate()
	eph, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	ssX, err := eph.ECDH(pkX)
	if err != nil {
		return nil, nil, err
	}
	ctX := eph.PublicKey().Bytes()
	return xwingCombine(ssM, ssX, ctX, pkX.Bytes()), append(ctM, ctX...), nil
}

func (k *xwingKey) decaps(ct []byte) ([]byte, error) {
	if len(ct) != xwingCTLen {
		return nil, errors.New("xwing: bad ciphertext length")
	}
	ssM, err := k.dk.Decapsulate(ct[:mlkem.CiphertextSize768])
	if err != nil {
		return nil, err
	}
	ctX := ct[mlkem.CiphertextSize768:]
	pkX, err := ecdh.X25519().NewPublicKey(ctX)
	if err != nil {
		return nil, err
	}
	ssX, err := k.skX.ECDH(pkX)
	if err != nil {
		return nil, err
	}
	return xwingCombine(ssM, ssX, ctX, k.skX.PublicKey().Bytes()), nil
}

// fingerprint names a recipient's envelope on the drive: hex of the first 16 bytes of SHA-256(pk).
func fingerprint(pk []byte) string { s := sha256.Sum256(pk); return hex.EncodeToString(s[:16]) }

// ---------- envelopes ----------

// Envelope is the drive key encrypted to one recipient. Stored on the drive as JSON under the
// recipient's fingerprint.
type Envelope struct {
	V   int    `json:"v"`
	Alg string `json:"alg"`
	CT  string `json:"ct"` // X-Wing ciphertext
	N   string `json:"n"`  // AES-GCM nonce
	W   string `json:"w"`  // the drive key, sealed with the X-Wing shared secret
}

const envAlg = "X-Wing(ML-KEM-768,X25519)+AES-256-GCM"

func envAAD(drive, fp string) []byte { return []byte("remotessd-e2ee-v1 envelope|" + drive + "|" + fp) }

func sealEnvelope(driveKey, pk []byte, drive string) (*Envelope, error) {
	ss, ct, err := xwingEncaps(pk)
	if err != nil {
		return nil, err
	}
	g, _ := gcm(ss)
	n := make([]byte, 12)
	rand.Read(n)
	w := g.Seal(nil, n, driveKey, envAAD(drive, fingerprint(pk)))
	return &Envelope{V: 1, Alg: envAlg, CT: b64.EncodeToString(ct), N: b64.EncodeToString(n), W: b64.EncodeToString(w)}, nil
}

func (k *xwingKey) openEnvelope(e *Envelope, drive string) ([]byte, error) {
	if e.V != 1 || e.Alg != envAlg {
		return nil, errors.New("e2ee: unknown envelope format")
	}
	ct, err1 := b64.DecodeString(e.CT)
	n, err2 := b64.DecodeString(e.N)
	w, err3 := b64.DecodeString(e.W)
	if err := errors.Join(err1, err2, err3); err != nil || len(n) != 12 {
		return nil, errors.New("e2ee: malformed envelope")
	}
	ss, err := k.decaps(ct)
	if err != nil {
		return nil, err
	}
	g, _ := gcm(ss)
	dk, err := g.Open(nil, n, w, envAAD(drive, fingerprint(k.pk)))
	if err != nil || len(dk) != 32 {
		return nil, errors.New("e2ee: this device can't open the drive key (envelope for another key, or tampered)")
	}
	return dk, nil
}

func gcm(key []byte) (cipher.AEAD, error) {
	b, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(b)
}

// ---------- drive keys ----------

type driveCrypt struct {
	content   cipher.AEAD
	contentIV []byte
	name      cipher.Block
	nameIV    []byte
	hash      cipher.Block
	gear      [256]uint32 // content-defined chunking table derived from the drive key (cdc.go)
	epoch     int         // the drive key's number, sent as x-e2ee
}

func subkey(dk []byte, label string) []byte {
	k, err := hkdf.Key(sha256.New, dk, []byte("remotessd-e2ee-v1"), label, 32)
	if err != nil {
		panic(err)
	}
	return k
}

func newDriveCrypt(dk []byte) (*driveCrypt, error) {
	if len(dk) != 32 {
		return nil, errors.New("e2ee: drive key must be 32 bytes")
	}
	c, _ := gcm(subkey(dk, "content-enc"))
	nb, _ := aes.NewCipher(subkey(dk, "name-enc"))
	hb, _ := aes.NewCipher(subkey(dk, "hash-enc"))
	d := &driveCrypt{content: c, contentIV: subkey(dk, "content-iv"), name: nb, nameIV: subkey(dk, "name-iv"), hash: hb}
	g, err := hkdf.Key(sha256.New, dk, []byte("remotessd-e2ee-v1"), "cdc-gear", 1024)
	if err != nil {
		return nil, err
	}
	for i := range d.gear {
		d.gear[i] = uint32(g[4*i])<<24 | uint32(g[4*i+1])<<16 | uint32(g[4*i+2])<<8 | uint32(g[4*i+3])
	}
	return d, nil
}

func hmac256(key, msg []byte) []byte { m := hmac.New(sha256.New, key); m.Write(msg); return m.Sum(nil) }

var contentAAD = []byte("remotessd-e2ee-v1 content")

func (c *driveCrypt) sealContent(pt []byte) []byte {
	if len(pt) == 0 {
		return []byte{}
	}
	n := hmac256(c.contentIV, pt)[:12]
	return c.content.Seal(append([]byte{}, n...), n, pt, contentAAD)
}

func (c *driveCrypt) openContent(ct []byte) ([]byte, error) {
	if len(ct) == 0 {
		return []byte{}, nil
	}
	if len(ct) < e2eeOverhead {
		return nil, errE2EEData
	}
	pt, err := c.content.Open(nil, ct[:12], ct[12:], contentAAD)
	if err != nil {
		return nil, errE2EEData
	}
	return pt, nil
}

// plainSize is the plaintext length of an encrypted piece of n bytes.
func plainSize(n int64) int64 {
	if n <= e2eeOverhead {
		return 0
	}
	return n - e2eeOverhead
}

func (c *driveCrypt) ctr(iv, in []byte) []byte {
	out := make([]byte, len(in))
	cipher.NewCTR(c.name, iv).XORKeyStream(out, in)
	return out
}

func (c *driveCrypt) encName(name string) string {
	if name == "" || name == "." || name == ".." {
		return name
	}
	siv := hmac256(c.nameIV, []byte(name))[:16]
	return b64.EncodeToString(append(append([]byte{}, siv...), c.ctr(siv, []byte(name))...))
}

func (c *driveCrypt) decName(tok string) (string, error) {
	if tok == "" || tok == "." || tok == ".." {
		return tok, nil
	}
	raw, err := b64.DecodeString(tok)
	if err != nil || len(raw) <= 16 {
		return "", errE2EEName
	}
	pt := c.ctr(raw[:16], raw[16:])
	if subtle.ConstantTimeCompare(hmac256(c.nameIV, pt)[:16], raw[:16]) != 1 {
		return "", errE2EEName
	}
	return string(pt), nil
}

// encPath encrypts every component of an absolute path; "/" stays "/".
func (c *driveCrypt) encPath(p string) string {
	if p == "" || p == "/" || !strings.HasPrefix(p, "/") {
		return p
	}
	parts := strings.Split(p[1:], "/")
	for i, s := range parts {
		parts[i] = c.encName(s)
	}
	return "/" + strings.Join(parts, "/")
}

func (c *driveCrypt) decPath(p string) (string, error) {
	if p == "" || p == "/" || !strings.HasPrefix(p, "/") {
		return p, nil
	}
	parts := strings.Split(p[1:], "/")
	for i, s := range parts {
		d, err := c.decName(s)
		if err != nil {
			return "", err
		}
		parts[i] = d
	}
	return "/" + strings.Join(parts, "/"), nil
}

// encHash and decHash map a 64-hex SHA-256 to and from the form stored on the drive.
func (c *driveCrypt) encHash(h string) string {
	raw, err := hex.DecodeString(h)
	if err != nil || len(raw) != 32 {
		return h
	}
	out := make([]byte, 32)
	c.hash.Encrypt(out[:16], raw[:16])
	var x [16]byte
	subtle.XORBytes(x[:], raw[16:], out[:16])
	c.hash.Encrypt(out[16:], x[:])
	return hex.EncodeToString(out)
}

func (c *driveCrypt) decHash(h string) string {
	raw, err := hex.DecodeString(h)
	if err != nil || len(raw) != 32 {
		return h
	}
	out := make([]byte, 32)
	c.hash.Decrypt(out[:16], raw[:16])
	var x [16]byte
	c.hash.Decrypt(x[:], raw[16:])
	subtle.XORBytes(out[16:], x[:], raw[:16])
	return hex.EncodeToString(out)
}

// encChunkKey turns "<drive>/c/<sha256 of plaintext>" into the key the drive stores the chunk under.
func (c *driveCrypt) encChunkKey(k string) string {
	i := strings.LastIndex(k, "/")
	return k[:i+1] + c.encHash(k[i+1:])
}

func (c *driveCrypt) decChunkKey(k string) string {
	i := strings.LastIndex(k, "/")
	return k[:i+1] + c.decHash(k[i+1:])
}

// ---------- the device's key file ----------

// e2eeKeyFile is what a device or agent keeps locally: its X-Wing seed. The drive key is fetched as
// the envelope for this seed's fingerprint and opened on the device.
type e2eeKeyFile struct {
	V    int    `json:"v"`
	Seed string `json:"seed"` // base64url, 32 bytes
}

func parseKeyFile(b []byte) (*xwingKey, error) {
	var f e2eeKeyFile
	if err := json.Unmarshal(bytes.TrimSpace(b), &f); err != nil || f.V != 1 {
		return nil, errors.New("e2ee: not a remoteSSD key file")
	}
	seed, err := b64.DecodeString(f.Seed)
	if err != nil {
		return nil, err
	}
	return xwingFromSeed(seed)
}
