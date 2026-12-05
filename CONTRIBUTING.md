# Contributing to remoteSSD

remoteSSD is open source under the [Apache License 2.0](LICENSE). By contributing, you agree that your
contributions are licensed under the same license.

## Reporting a problem

[Open an issue](https://github.com/Public-Bytes/remotessd/issues/new/choose) and choose **Bug report**. These details help most:

- The client you were using (mounted folder, desktop app, web app, CLI, Python SDK, MCP or the HTTP API) and its version.
- Your operating system, and for the mount whether it runs over FUSE (Linux) or NFS (macOS).
- What you did, what you expected, and what happened instead. For the mount, the mount log helps most.

Please leave out anything private. Don't paste keys (`rssd_...`), sign-in links or file contents into an
issue, and use sample files in screenshots.

## Suggesting a feature

Choose **Feature request** when you open an issue and describe the task you are trying to do.

## Changing the code

The [source map](README.md#source-map) says where each part lives, and
[Build and test locally](README.md#build-and-test-locally) lists the checks.

1. Create a branch from `main`.
2. Run `npm run check`, `npm run test:offline` and, for web changes, `npm run build:web` from the
   repository root. [CI](.github/workflows/ci.yml) runs the same scripts: JavaScript and shell syntax,
   the Worker, desktop, CLI and release-signing tests, the web build, `go vet` and `go test` in
   `mount/`, and the Python SDK's offline tests.
3. Changes to the drive, the mount or a client should also pass the matching tests against a dev
   deployment (see the table in the README). Describe what you ran in the pull request.
4. Update the README or the page in [`docs/`](docs/) when behavior, an API or a setting changes, and
   add a line to [CHANGELOG.md](CHANGELOG.md) for anything a user would notice.

Keep pull requests focused on one change. Commit messages follow
[Conventional Commits](https://www.conventionalcommits.org/), for example `feat(web): add a Versions panel`
or `fix(mount): small NFS reads for Finder previews`.

Never commit keys, tokens, account IDs or personal data, including in tests and examples. Read them from
environment variables and list them, with dummy values, in [`.env.example`](.env.example).

## Security

If you find a problem that could expose someone's files or keys, don't open an issue. Email
support@remotessd.com with the details and the word "security" in the subject.

---

Open source under [Apache 2.0](https://github.com/Public-Bytes/remotessd). A program of [Public Bytes](https://github.com/Public-Bytes).
