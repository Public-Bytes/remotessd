# Encrypted drives

An encrypted drive stores every file name, file content and content hash encrypted. Storage and backups hold only ciphertext.

Post-quantum encryption: AES-256 for your files, and ML-KEM with X25519 for every key exchange.

Every new drive starts encrypted, in the default mode below: when the account is created, the server makes a drive key and seals it only to its own key. A device gets its own copy, with a recovery kit, from that copy (`remotessd e2ee init`, or "Get a key" on the web app's Encryption page); the server opens the drive key and seals it to the device's public key (`POST /api/e2ee/grant`). The caller can already read every file through the Worker, so this gives it nothing more; a key limited to a folder is refused. A deployment without `E2EE_SERVER_SEED` creates unencrypted drives, and an empty unencrypted drive can still be encrypted with `remotessd e2ee init`.

Every encrypted drive in the default mode depends on `E2EE_SERVER_SEED`: without it, a drive with no device or recovery kit holding the key can't be opened. Keep an offline copy of the seed.

An encrypted drive runs in one of two modes:

- By default, remoteSSD holds a copy of the drive key, sealed to a server key the same way it is sealed to each device. Clients that don't encrypt (the web app in a browser without a device key, the remote MCP server for AI connectors, the Python SDK, download links, and a CLI or mount without a key file) send plain requests, and the Worker encrypts and decrypts for them. Because the server can open the drive key, this mode is not end-to-end encryption.
- In end-to-end mode, remoteSSD holds no copy, so only the owner's devices and agents can read the files. The server, and anyone with access to it or its storage, sees only ciphertext. Plain clients are refused, so AI connectors, the Python SDK and download links don't work, and each browser needs a device key that the owner approves.

The owner can switch modes at any time: `remotessd e2ee end-to-end` removes the server's copy and re-keys the drive, so the old copy can't open anything, and `remotessd e2ee server-copy` seals the current key to the server again. The web app has the same switch on its Encryption page. Only "end-to-end" and "only you can read your files" depend on the mode, and remoteSSD uses those words only for drives in end-to-end mode.

## Keys

Each drive has one random 32-byte drive key. The key never reaches the server in the clear. Instead, the drive stores one envelope per device, agent or recovery kit, which is the drive key encrypted to that recipient's public key. When remoteSSD holds a copy, one more envelope is sealed to the server's own X-Wing key, whose seed is the Worker secret `E2EE_SERVER_SEED`. The drive's status (`GET /api/e2ee`) gives the server key's public key and fingerprint and whether the drive holds an envelope for it, and a client checks that the public key matches the fingerprint before sealing to it.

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
| Chunk boundaries | Big files are cut where a rolling hash matches, as on plain drives, but the hash's table of 256 numbers comes from the drive key (HKDF info `cdc-gear`). The server can't predict where a known file would be cut, so chunk sizes don't reveal which known file was stored. |

The server can still see these things, as it can for every end-to-end encrypted storage service that syncs files one by one:

- The number of files and folders, and how deep the folder tree is.
- File sizes (each piece is 28 bytes larger than its plaintext) and how a big file is split into chunks.
- When files change, and which files share identical chunks.
- Which keys made each request.

Hiding these would mean padding every file and sending dummy traffic, which costs storage and transfer on every save, so remoteSSD doesn't do it.

## Using it

The commands below set up and use an encrypted drive.

```
remotessd e2ee init            # an empty drive becomes encrypted, with remoteSSD's copy; prints the recovery kit
remotessd e2ee init --end-to-end   # the same in end-to-end mode (no copy for remoteSSD)
remotessd e2ee end-to-end      # removes remoteSSD's copy of the key and re-keys
remotessd e2ee server-copy     # gives remoteSSD a copy of the key again
remotessd e2ee link            # on a new device or agent: asks for access, prints a code
remotessd e2ee approve CODE    # on a device that has the key: approves the device showing CODE
remotessd e2ee recover         # with the recovery kit on stdin, when every device is lost
remotessd e2ee status          # the mode, the key number, who holds the key, a re-key in progress
remotessd e2ee remove CODE     # removes a device or agent, turns off its access key, re-keys
remotessd e2ee rekey           # makes a new drive key and encrypts every file again (resumable)
```

The web app has the same steps on its Encryption page. When remoteSSD holds a copy, Files works in any signed-in browser, and a browser with a device key encrypts on its own. In end-to-end mode, Files shows an unlock panel in a browser that hasn't opened the key. In a browser, the device key is stored in IndexedDB, encrypted with AES-256-GCM under a key from a passkey (the WebAuthn PRF extension) when the device has a built-in authenticator, or else under a browser key that can't be exported. A passkey must be used again in each new tab, and a browser key opens the drive as soon as the page loads. In the desktop app, the app keeps the device key with its key store (the system keychain where there is one) and hands it to the page through its bridge, which checks the page's origin. The mount gets the key file on stdin.

To link a new device, the new device posts its public key to the drive. A device that already has the drive key checks that the public key's fingerprint starts with the code the new device shows (80 bits), seals an envelope for it, and stores the envelope. The drive can't swap in its own key, because the person approving compares the code on both screens.

The mount (`remotessd-mount`) reads the key file named by `DRIVE_E2EE_KEY_FILE` (`-` reads it from stdin), and `remotessd mount` sets it. A CLI on a device with a key file for the drive encrypts. Without one it sends plain requests, so plain drives cost no extra request: the server translates them when it holds a copy of the key, and in end-to-end mode the drive answers with a message to run `remotessd e2ee link`. Without a key file, the mount starts on an encrypted drive only when remoteSSD holds a copy, and it refuses a plain drive with a key file. Every request goes through one translation step (mount/e2ee_api.go), so the cache, the journal and NFS work on plaintext as before.

## Server rules for an encrypted drive

The server applies these rules to an encrypted drive:

- The drive itself accepts requests only from a client that encrypts, which sends the drive key's number in the `x-e2ee` header (1 for the first key). A request with an old key number is refused with `EE2EEKEY`, and the client opens its new envelope and sends the request again.
- A request without the header goes to the Worker's translation step (worker/src/e2ee-proxy.js) when remoteSSD holds a copy of the key. The Worker opens the drive key from the server's envelope (worker/src/e2ee-server.js), does what an encrypting client does, and answers in plaintext. Big writes are cut with the drive's own chunking table, reads stream one chunk at a time and honor byte ranges, chunk uploads keep their plaintext names for the client, and search runs in the Worker over decrypted names and contents (files up to 64 KB). The drive's own checks (folder limits, read-only keys, request limits) run on every step. In end-to-end mode the drive refuses such a request with `EE2EE`, so a plain client can't put plaintext into the drive or read ciphertext as if it were a file.
- A key limited to a folder keeps the folder in plaintext, and the drive compares it in its encrypted form, which works because names are encrypted the same way every time. In end-to-end mode the server can't encrypt the folder, so a folder-limited key reaches nothing.
- The change feed sends plaintext paths to sockets that don't encrypt when remoteSSD holds a copy. A socket that encrypts says so with `x-e2ee` or `?e2ee=` (browsers can't set WebSocket headers) and gets the events as stored.
- The client names its chunks and the hashes of its small files. A plain drive refuses both.
- Git clone on the server works when remoteSSD holds a copy: the clone job builds the files as usual, encrypts names, contents and chunks before writing them, and deletes the plaintext it staged in R2. In end-to-end mode, server search, Git clone on the server and server splitting of big files are refused, because they need plaintext. Clients do these themselves: `remotessd search` and the web app's search read names and file contents on the device (`--deep` searches big files too), and `remotessd clone` runs git on the device and uploads the files encrypted, keeping file modes and links.
- Saves that conflict use the last save and keep the older version in history, because the server can't merge text it can't read.
- Only a whole-drive key that can write can turn encryption on, approve devices or remove envelopes. Any key can read its own envelope or ask for access.
- Encryption can only be turned on for an empty drive.
- An envelope stores its recipient's public key and the access key that added it. Removing an envelope turns that access key off, unless it is the caller's own.

## Removing a device and re-keying

A removed device may still have copied the drive key, so removing it starts a re-key, which makes a new drive key and encrypts every file again with it. Turning on end-to-end mode is the same step for remoteSSD's envelope. A re-key seals the new key to every remaining recipient, so remoteSSD's copy, when present, keeps working.

1. Begin. The client seals the new key for each remaining recipient, after checking that each stored public key matches its fingerprint, and the server keeps those envelopes apart. Saves are refused with 423 (the mount holds them and sends them later) until the re-key finishes.
2. Copy. The client walks the drive with the old key and writes a re-encrypted copy under `/.rssd-rekey` with the new key number. Files are cut again with the new chunking table, one chunk at a time. If the copy stops, running the re-key again skips what is already copied, and another whole-drive key can take it over.
3. Swap. The server replaces the drive's contents with the copy and empties recently deleted, so no old ciphertext stays readable.
4. Finish. The new envelopes replace the old ones, the key number goes up, and clients get a `rekey` event and open their new envelope.

A drive can't be restored to a time before its last re-key, because that history is encrypted with a key that removed devices may hold.

## Tests

| Test | What it covers |
|---|---|
| mount/e2ee_test.go | Go and JavaScript produce the same keys, names, contents and hashes, and open each other's envelopes. |
| worker/test/test-e2ee.mjs | Server rules and the envelope API, offline. |
| mount/e2ee_live_test.go | The mount's request code against a deployed server, including the server holding only ciphertext. |
| cli/test/e2ee-live.mjs | CLI with three devices: init, link and approve, recover, a raw read of the drive, search and clone on the device, and removing a device (its key stops working, the others read every file with the new key). |
| cli/test/e2ee-vectors.mjs, mount/e2ee_test.go | X-Wing key generation, encapsulation and decapsulation against the official test vectors of draft-connolly-cfrg-xwing-kem (testdata/xwing-vectors.json), in JavaScript and Go. Go's standard library has no fixed-randomness encapsulation, so Go checks key generation and decapsulation. |
| cli/test/e2ee-server-live.mjs | A drive where remoteSSD holds a copy: plain small and big writes, ranged reads, chunk uploads with a commit, stat, search, versions, mv and rm, a download link, the change feed, a folder-limited key and a server clone, all while the drive stores only ciphertext; then end-to-end mode refuses plain requests while the CLI still reads, and server-copy brings them back. |
| mcp/test/mcp-test.mjs | Run against a drive where remoteSSD holds a copy, every MCP tool works, including clone_repository. |
| web/test/e2ee-e2e.mjs | Two browsers and the CLI in end-to-end mode: turning encryption on, uploads, preview and download, approving a browser whose key is under a passkey, search, and removing that browser with a re-key in the page. Then the default mode: a browser without a key lists, uploads, previews and searches. |
| desktop/test/e2ee.mjs | The desktop app on macOS: the device key kept by the app, the mount restarting with it, and the window, the mount and the CLI reading each other's files. |

## Libraries

- Go uses only the standard library: crypto/mlkem, crypto/ecdh, crypto/sha3 and crypto/hkdf.
- JavaScript uses @noble/post-quantum 0.7.1 (`ml_kem768_x25519` is X-Wing), @noble/ciphers and @noble/hashes. @noble/ciphers and @noble/hashes have had independent audits. @noble/post-quantum has not had an independent audit yet. It passes the official X-Wing vectors here, a published study checked version 0.7.0 against NIST's ACVP vectors (arXiv 2608.13784), and it agrees with Go's standard library ML-KEM in mount/e2ee_test.go. Only an outside security firm can audit it.

## Not available in end-to-end mode

- The remote MCP server, the Python SDK and short-lived download links can't read a drive in end-to-end mode, because the drive key never reaches the server. Agents use the CLI or the mount with their own key file, and the web app opens files in the page.
- Server search and Git clone on the server. The CLI and the web app search on the device, and `remotessd clone` clones on the device.
