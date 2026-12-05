# Releases and the desktop app

This page covers how the native clients are built, published and installed on Linux and macOS: the
`remotessd-mount` binary, `install.sh`, `remotessd mount` in the CLI, and the Electron desktop app.

## The release host

Everything the clients download lives under one base URL, the **release base**. It defaults to
`https://app.remotessd.com/releases` and can be changed in one place per client:

| Client | Setting |
| --- | --- |
| `install.sh` | `REMOTESSD_RELEASES` |
| `remotessd mount` (CLI) | `REMOTESSD_RELEASES` |
| Desktop app (updates) | `REMOTESSD_RELEASES`, or `"releases"` in its `settings.json` |

Layout under the release base:

```
install.sh
mount/latest                                   newest version, e.g. "0.1.0"
mount/latest.sig                               its signature
mount/<version>/remotessd-mount-linux-amd64
mount/<version>/remotessd-mount-linux-arm64
mount/<version>/SHA256SUMS
mount/<version>/SHA256SUMS.sig                 its signature (see "Release signing" below)
desktop/linux/latest-linux.yml                 electron-updater feed (generic provider)
desktop/linux/latest-linux.yml.sig             its signature
desktop/linux/remoteSSD-<version>-x86_64.AppImage
desktop/linux/remoteSSD-<version>-amd64.deb    (and the arm64 builds)
desktop/mac/latest-mac.yml                     electron-updater feed for macOS
desktop/mac/latest-mac.yml.sig                 its signature
desktop/mac/remoteSSD-<version>-universal.zip  what the updater downloads
desktop/mac/remoteSSD-<version>-universal.dmg  what people download and open
```

Any static file host works, and every client requires `https://` (plain `http://` is accepted only for
`127.0.0.1` and `localhost`, for local tests). The drive Worker can serve it from R2: requests to
`/releases/<path>` and `/install.sh` are answered from objects named `<RELEASES_PREFIX><path>` in the
bucket bound as `RELEASES` (`worker/src/releases.js`).

- **Production setup:** `RELEASES` is a bucket of its own (`remotessd-releases` in `wrangler.jsonc`),
  holding nothing but release files. The development config binds it to the test chunk bucket.
- `RELEASES_PREFIX` defaults to `releases/`. It must be non-empty and end in `/`; otherwise the route
  serves nothing. Nothing outside the prefix is ever served, and paths with `.`, `..`, empty segments,
  backslashes or control characters are refused, so even a bucket shared with chunks exposes only the
  release files.
- Versioned files are served with a one-year immutable cache; `latest` pointers, `install.sh`, the update
  feeds and their signatures with a one-minute cache.
- Range requests are supported, including up to 512 ranges and 64 MB in one request
  (`multipart/byteranges`), which is how the desktop app's updater downloads only the blocks that
  changed between versions. Ranges in ascending order less than 64 KB apart are read from R2 as one
  range and sliced, so such a request costs a few R2 reads. A request over either limit is refused with
  400, and the updater then downloads the whole file.

To serve `install.sh` at `https://remotessd.com/install.sh`, have the website return the same file as
`<release base>/install.sh` (copy it at deploy time or proxy that one path).

## Building a release

```sh
release/build.sh 0.1.0                        # into dist/releases
(cd desktop && npm ci && sh scripts/prepare-mount.sh && npm run dist:x64 && npm run dist:arm64)
mkdir -p dist/releases/desktop/linux && cp desktop/dist/*.AppImage desktop/dist/*.deb desktop/dist/latest-linux*.yml dist/releases/desktop/linux/
node release/sign.mjs sign dist/releases     # RELEASE_SIGNING_KEY from the environment, see below
(cd worker && ../release/publish.sh ../dist/releases <bucket>)
```

- `release/build.sh` builds `remotessd-mount` for linux amd64 and arm64 with `CGO_ENABLED=0`,
  `-trimpath`, `-buildvcs=false` and an empty build id, and stamps the version
  (`remotessd-mount -version`). The same source and Go version produce byte-identical binaries, so anyone
  can rebuild a release and compare it with `SHA256SUMS`.
- `release/sign.mjs sign` signs `mount/latest`, every `mount/<version>/SHA256SUMS` and every
  `desktop/*/latest*.yml` in the folder (`build.sh` does it for `mount/` when `RELEASE_SIGNING_KEY` is set).
- `release/publish.sh` uploads a release folder with wrangler, and refuses one whose sums and feeds
  aren't all signed by the key in `release/release-key.pub`. Versioned files go first and the pointers
  (`mount/latest`, the feeds, `install.sh`) last, so a client never sees a pointer to files that aren't
  there yet; each pointer's and feed's signature goes up just before it.

## Release signing

`mount/latest`, `SHA256SUMS` and the update feeds are signed with an ed25519 key. `<file>.sig` holds the base64 signature
of the text `remotessd-release <path>\n` followed by the file, where `<path>` is the file's path under the
release base (`mount/0.1.0/SHA256SUMS`, `desktop/linux/latest-linux.yml`). Naming the path binds a file
to its version and platform: an older release's signed sums can't be served as a newer version's, and
a release host can't point `mount/latest` at a version of its choosing.

The public key (base64 SPKI) is in `release/release-key.pub` and built into each client, which checks
the signature before trusting anything the file says:

| Client | Where the key is | What it checks |
| --- | --- | --- |
| `install.sh` | `RELEASE_KEY` | `mount/latest.sig` (unless `REMOTESSD_VERSION` names a version) and `SHA256SUMS.sig`, with OpenSSL 3 (`openssl pkeyutl`) or, if the system's `openssl` can't do ed25519, Node.js; with neither it stops and says what to install |
| CLI (`remotessd mount`) | `RELEASE_KEY` in `cli/remotessd.mjs` | `mount/latest.sig` and `SHA256SUMS.sig`, before installing the binary |
| Desktop app | `desktop/src/update-check.js` | the feed's `.sig`; the update electron-updater found (version and sha512 hashes, which it checks the download against) must be the one in the signed feed, or nothing is downloaded |

`release/build.sh` stops if any of the three copies differs from `release/release-key.pub`.
`REMOTESSD_RELEASE_KEY` replaces the built-in key in all three, for tests against a test release host.
macOS's own `openssl` (LibreSSL) has no ed25519, which doesn't matter: `install.sh` is for Linux, and
the Mac app checks signatures with Node's crypto.

`release/test-release.sh` checks all of it locally with a throwaway key: signing, `publish.sh`'s
refusals, and `install.sh` and the CLI against a test host on 127.0.0.1 serving a good release, a
release signed by another key, a replaced binary with matching but unsigned sums, an older release's
sums under a newer version, and a plain-http host. `worker/test/test-releases.mjs` checks the release
route (prefix, path checks, range limit) and `desktop/test/update-check.mjs` the app's feed check.

### The production signing key

The key in `release/release-key.pub` is the production key; every published release is signed with its
private half, and nothing else.

- **Where it lives.** The private key is kept outside the repository, as `RELEASE_SIGNING_KEY` in the
  operator's `.env` (or the CI secret store): the one-line base64 body of the PEM file that
  `node release/sign.mjs keygen <file>` writes, i.e. the PEM without its `-----BEGIN/END-----` lines.
  `RELEASE_SIGNING_KEY` may also be the path of the PEM file. Never commit it; `*.key` and `.env` are in
  `.gitignore`.
- **How it is read.** `release/sign.mjs`, and through it `release/build.sh` and `scripts/deploy.sh`,
  read `RELEASE_SIGNING_KEY` from the environment (`set -a; . ./.env; set +a`). `sign.mjs` refuses a key
  whose public half isn't `release/release-key.pub`, so a release that the clients would refuse can't be
  signed. `scripts/deploy.sh production` also refuses `RELEASE_PUBLIC_KEY` (the test-key override) and
  sets `RELEASE_PRODUCTION=1`, under which `sign.mjs` and `publish.sh`'s check use only
  `release/release-key.pub`.
- **Backup.** Keep an offline copy of the key (an encrypted USB stick or a password manager entry), apart
  from the machine that deploys. A lost key can't be recovered: clients would refuse every later release
  until they are reinstalled with a new key.
- **Replacing it.** Ship a client release that carries both keys (accepting either), signed with the old
  one; wait until clients have updated; then sign with the new key only. Create a new key with
  `node release/sign.mjs keygen new.key`, which prints the public key for `release/release-key.pub`,
  `RELEASE_KEY` in `release/install.sh` and `cli/remotessd.mjs`, and `RELEASE_KEY` in
  `desktop/src/update-check.js`.
- **Tests** never use the production key: `release/test-release.sh` and `desktop/test/update-check.mjs`
  create a throwaway key each run.

## install.sh

The complete Linux install: the `remotessd-mount` program and the `remotessd` command-line tool.

```sh
curl -fsSL https://remotessd.com/install.sh | sh
remotessd login            # paste a key from Agent keys in the web app
remotessd mount            # the drive appears at ~/remoteSSD
remotessd mount --enable   # optional: mount it again at every login
```

1. It detects the architecture (x86_64 or aarch64), downloads the newest `remotessd-mount` (or
   `REMOTESSD_VERSION`) over https, checks the signature of `SHA256SUMS` and the binary against it, and
   installs it in `REMOTESSD_INSTALL_DIR` (default `/usr/local/bin` as root, `~/.local/bin` otherwise). A
   bad signature or a checksum mismatch installs nothing.
2. It checks for `fusermount3` and `/dev/fuse` and, if either is missing, says how to install FUSE 3 with
   the system's package manager.
3. If Node.js 20 or later and npm are present, it runs `npm install -g remotessd`. When npm's global
   folder needs root and the script isn't running as root, it installs into `~/.local` instead (the
   command lands in `~/.local/bin`) and says how to add that folder to `PATH` if it isn't there. It never
   installs Node.js or calls `sudo`: without Node.js 20+, it says how to get it and what to run after.
   If npm fails, `remotessd-mount` stays installed and the script exits with status 1.
4. It ends with the next steps: create a key under Agent keys, `remotessd login` (with `--url` when the
   script was served by a deployment other than `app.remotessd.com`), `remotessd mount` and
   `remotessd mount --enable`.

On a server that only needs the mount program, skip the npm step with `--no-cli` or `REMOTESSD_NO_CLI=1`:

```sh
curl -fsSL https://remotessd.com/install.sh | sh -s -- --no-cli
```

## remotessd mount

The CLI starts the mount with its saved login; see [cli/README.md](../cli/README.md#mount-the-drive-as-a-folder-linux).
`remotessd mount --enable` installs a systemd user service so the drive is mounted again after a
restart.

## Desktop app (`desktop/`)

The window shows the hosted web app; the app adds the native mount, a tray icon and updates. Phone
apps can wrap the same web app with Capacitor (see "Web app and native shells" in [api.md](api.md)).

### Security

- The window is sandboxed, with context isolation and no Node integration. Its preload exposes one
  function, `window.remoteSSDShell.openExternal(url)`, and the main process accepts it only from a page
  on the app's origin and only for `https:`, `http:` and `mailto:` URLs.
- The window shows exactly one origin (default `https://app.remotessd.com`; set `REMOTESSD_APP_ORIGIN`
  or `"origin"` in `settings.json`). Navigation to any other origin, new windows and downloads go to
  the system browser; a redirect to any other origin is stopped, and one to a `file:` URL is dropped. Web views are blocked, and permission requests are denied.
- The user agent ends in `remoteSSD-Desktop/<version>`, which the web app uses to detect the shell.
- Before loading the origin, the app calls `GET /api/mobile/compatibility`; if the service can't be
  reached it shows an offline page and tries again.
- If a script or stylesheet of the page fails or comes back as an HTML page, the app clears its cache
  and reloads (up to four times). The drive Worker also answers a missing `/assets/*` file with a 404
  that isn't cached, instead of the web app's HTML page with the year-long asset cache header: right
  after a deploy, new hashed files can be missing at some locations for a short while, and a browser
  that kept the HTML copy would show the app without styles until its cache was cleared.

### Sign-in and the drive key

People sign in on the web app's normal sign-in page. When the app sees a session, it creates an agent
key named `Desktop: <hostname>` with `POST /api/keys` and gives that key to the mount, so the mount
never uses the session. The key shows in the web app's key list and can be revoked there. It is stored
encrypted in `~/.config/remoteSSD/drive-key.json`: with the system keyring through Electron's
`safeStorage` (libsecret or KWallet) when one is available, otherwise with AES-256-GCM under a key
derived from a separate random secret and the machine id.

"Sign out" in the tray unmounts the drive, revokes the key, ends the session and clears the web app's
storage. Signing out inside the web app also unmounts and forgets the key (the key itself can then be
revoked from any other session).

### Mount and tray

The app runs the `remotessd-mount` binary it ships with (`resources/bin/remotessd-mount`; override with
`REMOTESSD_MOUNT_BIN`) on `~/remoteSSD` (`REMOTESSD_MOUNT_DIR` or `"mountDir"`). It uses the same cache
folder as the CLI (`~/.cache/remotessd/mount-<drive>`), so a mount started by either is seen by the
other, and the cache lock prevents mounting the same drive twice.

The tray reads the mount's `status.json` and its `/status` endpoint (the unix socket `control.sock` in
the cache folder, see the control endpoint in mount.md) every second:

| Tray state | When |
| --- | --- |
| Mounted, up to date | mounted, nothing waiting |
| Uploading N files | N changes in the journal not yet on the drive |
| Offline | the change feed is down or uploads are waiting to retry |
| Error | the mount failed or stopped, or the drive refused a save |
| Not mounted / Not signed in | |

The tray menu has: Open remoteSSD, Open folder, Mount or Unmount drive, Start at login (XDG autostart),
Check for updates, Sign out and Quit. Pausing uploads is not offered because the mount has no pause.
Quitting with uploads pending asks whether to finish them first or quit now; either way they are safe in
the journal and resume at the next start.

While an update downloads, the menu shows "Downloading update <version>… N%", and once it is ready
"Restart to install <version>". After "Check for updates" the app says whether it is up to date or that
a new version is downloading, and asks whether to restart now or later when the download is done.
Restarting to install handles pending uploads the same way quitting does.

The app logs to `main.log` (one older copy kept as `main.old.log`) in `~/Library/Logs/remoteSSD` on
macOS and `~/.config/remoteSSD/logs` on Linux. Drive keys and bearer tokens are blanked out of it.

### Packaging and updates

`npm run dist:x64` / `dist:arm64` build an AppImage and a `.deb` with electron-builder (the `.deb`
depends on `fuse3`). Run `scripts/prepare-mount.sh` first to copy the mount binaries into `bin/`.
The AppImage updates itself with electron-updater from `<release base>/desktop/linux/latest-linux.yml`,
after checking the feed's signature (see "Release signing").
Linux builds are not code-signed.

### macOS

The Mac app is one universal (Apple silicon and Intel) `remoteSSD.app` with `remotessd-mount` in
`Contents/Resources/bin`. It mounts the drive through a local NFS server (see the macOS section of
[mount.md](mount.md)), so it needs no system extension and no administrator password.

- The tray icon is a menu-bar item with the same states and menu as on Linux; its icons are template
  images that follow the light or dark menu bar. The app has no Dock icon while its window is closed.
- The drive key is encrypted with `safeStorage`, which on macOS keeps its key in the login Keychain.
- "Start at login" adds the app to Login Items (System Settings, General, Login Items); started at
  login, it opens with its window hidden.
- The cache folder is `~/Library/Caches/remotessd/mount-<drive>`, the mount folder `~/remoteSSD`.
- Updates: electron-updater reads `<release base>/desktop/mac/latest-mac.yml`, checked against its
  signature, and installs the zip.

Build on a Mac with Go, Node and Xcode's command line tools:

```sh
cd desktop && npm ci
sh scripts/prepare-mount-mac.sh 0.2.4      # universal remotessd-mount <mount version> into bin/darwin-universal
npm run dist:mac                           # dist/remoteSSD-<version>-universal.dmg and .zip, latest-mac.yml
mkdir -p ../dist/releases/desktop/mac && cp dist/*.dmg dist/*.zip dist/latest-mac.yml ../dist/releases/desktop/mac/
```

#### Signing

`dist:mac` signs the app, every binary inside it (Electron's frameworks and helper apps, and
`Contents/Resources/bin/remotessd-mount`) and the DMG with a Developer ID Application certificate,
with the hardened runtime, a secure timestamp and `resources/mac/entitlements.plist` (JIT for V8; the
helper inherits the same entitlements). Nothing about the identity is in `package.json`; it comes
from the environment:

| Variable | Meaning |
| --- | --- |
| `CSC_NAME` | The certificate's name without the `Developer ID Application:` prefix, e.g. `Example Inc (ABCDE12345)` |
| `CSC_KEYCHAIN` | Keychain that holds it, if not the login keychain, e.g. `~/Library/Keychains/build.keychain-db` |
| `CSC_LINK`, `CSC_KEY_PASSWORD` | Alternatively, a `.p12` file (path or base64) and its password, for CI |

A separate build keychain has to be unlocked for the build, and its key needs a partition list that
lets `codesign` use it without a prompt (needed once after a key is imported):

```sh
security unlock-keychain "$CSC_KEYCHAIN"
security set-key-partition-list -S apple-tool:,apple:,codesign: -s "$CSC_KEYCHAIN"
CSC_KEYCHAIN="$CSC_KEYCHAIN" CSC_NAME="Example Inc (ABCDE12345)" npm run dist:mac
security lock-keychain "$CSC_KEYCHAIN"
```

#### Notarization

With an App Store Connect API key in the environment, electron-builder submits the app to Apple's
notary service, waits for the result and staples the ticket to the app before it builds the zip and
the DMG:

| Variable | Meaning |
| --- | --- |
| `APPLE_API_KEY` | Path of the `AuthKey_<key id>.p8` file |
| `APPLE_API_KEY_ID` | The key's ID |
| `APPLE_API_ISSUER` | The issuer ID shown above the key list in App Store Connect (Users and Access, Integrations) |

(`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` work instead of the API key.) Without
them the build is signed but not notarized, and Gatekeeper refuses it on other Macs.

The DMG is notarized and stapled on its own afterwards. Stapling changes the file, so
`scripts/restamp-mac-dmg.mjs` then rewrites the DMG's sha512 and size in `latest-mac.yml` and its
`.blockmap` (the updater itself only downloads the zip, whose entry stays as built):

```sh
export APPLE_API_KEY=/path/to/AuthKey_<key id>.p8 APPLE_API_KEY_ID=<key id> APPLE_API_ISSUER=<issuer id>
xcrun notarytool submit dist/remoteSSD-<version>-universal.dmg \
  --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" --wait
xcrun stapler staple dist/remoteSSD-<version>-universal.dmg
node scripts/restamp-mac-dmg.mjs
```

`xcrun notarytool history` with the same three options lists past submissions and is a quick check
that the key works. Sign `latest-mac.yml` (see "Release signing") only after this step.

Check a release before publishing it:

```sh
codesign --verify --deep --strict --verbose=2 dist/mac-universal/remoteSSD.app
spctl -a -vvv -t execute dist/mac-universal/remoteSSD.app       # accepted, source=Notarized Developer ID
spctl -a -t open --context context:primary-signature -v dist/remoteSSD-<version>-universal.dmg
xcrun stapler validate dist/mac-universal/remoteSSD.app
xcrun stapler validate dist/remoteSSD-<version>-universal.dmg
```

Updates on macOS only install over an app signed by the same team.

### Tests

`desktop/test/e2e.mjs` drives the app with Playwright against a dev deployment (`APP`, `TEST_KEY`) on
a Linux machine with FUSE, under `xvfb-run`, or on a Mac (`APP_PATH=<path>/remoteSSD.app` tests a
packaged build). It checks the window settings, the user agent, the bridge,
sign-in creating the key, mounting, tray states while files upload, the tray menu, and the quit warning.

`desktop/test/mac-smoke.mjs` is the same check of a packaged Mac app without its window, for a Mac whose
screen is locked (`APP_PATH`, `APP`, `DRIVE_KEY`, `PLAYWRIGHT`, `NO_KEYRING=1`): the app's own helper,
the control socket, the NFS server refusing another user's credentials, writes, renames and links,
uploads, the menu, Login Items and quitting with an upload pending. `desktop/test/mac-update-feed.mjs`
runs the packaged app against a local release host (`APP_PATH`, `FEED`: a `latest-mac.yml` with a
newer version, signed with the release key) and checks that it downloads the update only when the
feed's signature is good.

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
