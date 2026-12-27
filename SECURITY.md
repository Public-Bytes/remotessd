# Security policy

## Reporting a vulnerability

Please don't open a public issue for a security problem. Report it privately in one of these ways:

- Email **support@remotessd.com** with "security" in the subject.
- Use [GitHub private vulnerability reporting](https://github.com/Public-Bytes/remotessd/security/advisories/new)
  on this repository.

Include what you found, how to reproduce it, and what an attacker could do with it. Leave out real keys
(`rssd_...`), sign-in links and other people's data; a description or a redacted sample is enough.

## Scope

- The hosted service at `app.remotessd.com` (web app and HTTP API) and `mcp.remotessd.com` (MCP).
- The CLI (`cli/`), the Python SDK (`python/`), the desktop app (`desktop/`) and the mount (`mount/`),
  in their latest release.

Please test only against your own account and drive, and don't run denial-of-service, spam or social
engineering tests.

## What to expect

We acknowledge a report within a few business days, keep you updated while we work on a fix, and credit
you in the release notes if you'd like. There is no bug bounty.

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
