# End-to-end encrypted drives

An end-to-end encrypted drive keeps every file name, file content and content hash encrypted with a key that only the owner's devices and agents hold. The server stores and syncs ciphertext and can't read it, and neither can anyone with access to the server or its storage.

Post-quantum end-to-end encryption: AES-256 for your files, and ML-KEM with X25519 for every key exchange.

## Keys

Each drive has one random 32-byte drive key. The key never reaches the server in the clear. Instead, the drive stores one envelope per device, agent or recovery kit, which is the drive key encrypted to that recipient's public key.

An envelope uses X-Wing (draft-connolly-cfrg-xwing-kem), which combines ML-KEM-768 (FIPS 203) with X25519. An attacker has to break both to open an envelope, so the envelope stays safe if either one is broken later. The X-Wing shared secret seals the drive key with AES-256-GCM, and the additional data `remotessd-e2ee-v1 envelope|<drive>|<fingerprint>` binds the envelope to its drive and recipient. A recipient's fingerprint is the hex of the first 16 bytes of SHA-256 of its public key.

A device or agent keeps a key file that holds its 32-byte X-Wing seed as `{"v":1,"seed":"<base64url>"}`, with file mode 0600. A recovery kit is another seed, written as 52 base32 characters.

## What is encrypted

HKDF-SHA256 (salt `remotessd-e2ee-v1`) derives these keys from the drive key:

| Data | Method |
|---|---|
| File contents and chunks | AES-256-GCM. The nonce is HMAC-SHA256(content-iv key, plaintext) cut to 12 bytes, so the same bytes give the same ciphertext within one drive and unchanged chunks are not uploaded again. Each piece is 28 bytes longer than the plaintext. |
| Each path component | HMAC-SHA256(name-iv key, name) cut to 16 bytes is a synthetic IV, followed by AES-256-CTR, stored as base64url(IV and ciphertext). The drive can still list, move and limit keys to folders, without reading names. |
| Content hashes and chunk keys | The 32-byte SHA-256 is encrypted as two chained AES-256 blocks, so the drive can store and match chunks without learning the plaintext hash. |
| Link targets | Sealed like file contents, stored as base64url text. |

The server can still see these things:

- The number of files and folders, and how deep the folder tree is.
- File sizes, rounded to the chunk sizes.
- When files change, and which files share identical chunks.
- Which keys made each request.

## Using it

The commands below set up and use an encrypted drive.

```
remotessd e2ee init            # an empty drive becomes encrypted; prints the recovery kit
remotessd e2ee link            # on a new device or agent: asks for access, prints a code
remotessd e2ee approve CODE    # on a device that has the key: approves the device showing CODE
remotessd e2ee recover         # with the recovery kit on stdin, when every device is lost
remotessd e2ee status
```

To link a new device, the new device posts its public key to the drive. A device that already has the drive key checks that the public key's fingerprint starts with the code the new device shows (80 bits), seals an envelope for it, and stores the envelope. The drive can't swap in its own key, because the person approving compares the code on both screens.

The mount (`remotessd-mount`) reads the key file named by `DRIVE_E2EE_KEY_FILE`, and `remotessd mount` sets it. The mount refuses to start on an encrypted drive without a key file, and on a plain drive with one. Every request goes through one translation step (mount/e2ee_api.go), so the cache, the journal and NFS work on plaintext as before.

## Server rules for an encrypted drive

The server applies these rules to an encrypted drive:

- Every write must come from a client that encrypts, which sends the `x-e2ee: 1` header. Other writes are refused, so a plain client can't put plaintext into the drive.
- The client names its chunks and the hashes of its small files. A plain drive refuses both.
- Server search, Git clone on the server and server splitting of big files are refused, because they need plaintext.
- Saves that conflict use the last save and keep the older version in history, because the server can't merge text it can't read.
- Only a whole-drive key that can write can turn encryption on, approve devices or remove envelopes. Any key can read its own envelope or ask for access.
- Encryption can only be turned on for an empty drive.

## Tests

| Test | What it covers |
|---|---|
| mount/e2ee_test.go | Go and JavaScript produce the same keys, names, contents and hashes, and open each other's envelopes. |
| worker/test/test-e2ee.mjs | Server rules and the envelope API, offline. |
| mount/e2ee_live_test.go | The mount's request code against a deployed server, including the server holding only ciphertext. |
| cli/test/e2ee-live.mjs | CLI with three devices: init, link and approve, recover, and a raw read of the drive. |

## Libraries

- Go uses only the standard library: crypto/mlkem, crypto/ecdh, crypto/sha3 and crypto/hkdf.
- JavaScript uses @noble/post-quantum 0.7.1 (`ml_kem768_x25519` is X-Wing), @noble/ciphers and @noble/hashes. @noble/ciphers and @noble/hashes have had independent audits. @noble/post-quantum has not had an independent audit yet.
