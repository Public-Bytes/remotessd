# remoteSSD in the ChatGPT plugin directory

What OpenAI's plugin submission asks for, filled in for remoteSSD. OpenAI's requirements were checked on 7 December 2026 in these pages:

- [Plugin submission guide](https://developers.openai.com/plugins/deploy/submission)
- [Plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines) (section 6.3 covers tool hints)
- [Authentication](https://developers.openai.com/plugins/build/auth) (redirect URIs and client registration)
- [Submission errors](https://developers.openai.com/plugins/deploy/submission-errors)
- [Plugin packages](https://developers.openai.com/plugins/build/plugins) (the `mcp.json` sign-in settings)

The submission is a ZIP package (a `plugin.json` listing, an `mcp.json` that names the server, and icon files) uploaded at [platform.openai.com/plugins](https://platform.openai.com/plugins). The portal then connects to `https://mcp.remotessd.com/mcp`, checks the domain, signs in once and scans the tools. Reviewer sign-in details are entered in the portal, never in the ZIP.

## Server details

| Item | Value |
| --- | --- |
| MCP server URL | `https://mcp.remotessd.com/mcp` (Streamable HTTP) |
| Sign-in | OAuth 2.1 with PKCE (S256). The person signs in to remoteSSD, then picks the whole drive or one folder, and read-only or read-write. |
| Client registration | CIMD (preferred by ChatGPT) and dynamic client registration are both supported. |
| Redirect URI ChatGPT uses | `https://chatgpt.com/connector_platform_oauth_redirect` (see below) |
| Domain check | `https://mcp.remotessd.com/.well-known/openai-apps-challenge`, served from the `OPENAI_APPS_CHALLENGE` setting |
| Scopes | `drive:read`, `drive:write` |

### Redirect URI

OpenAI's [Authentication](https://developers.openai.com/plugins/build/auth) page (section "Redirect URL") says ChatGPT uses one of two redirect URIs:

- `https://chatgpt.com/connector_platform_oauth_redirect` when the authorization server supports issuer identification (RFC 9207): `authorization_response_iss_parameter_supported: true`, the same issuer in both metadata documents, and `iss` returned in every authorization response.
- `https://chatgpt.com/connector/oauth/{callback_id}` otherwise.

The remoteSSD server meets the first set of conditions. Its live metadata advertises `authorization_response_iss_parameter_supported: true`, the issuer `https://mcp.remotessd.com` matches `authorization_servers`, and `mcp/test/oauth-test.mjs` checks that `iss` comes back on the redirect. ChatGPT also uses CIMD with the client ID `https://chatgpt.com/oauth/client.json`, and that document (read on 7 December 2026) lists exactly one redirect URI, `https://chatgpt.com/connector_platform_oauth_redirect`.

The server has no fixed redirect allowlist. Each client's redirect URIs come from its own registration (DCR) or its CIMD document, and the OAuth library refuses any other. So ChatGPT is accepted without a code change, and `mcp/test/test-openai.mjs` checks it: ChatGPT's client with the stable redirect reaches the sign-in page, and an unlisted `https://chatgpt.com/connector/oauth/...` address is refused. Before connecting, compare these values with the redirect URI shown on the MCP server's page in OpenAI's portal.

## Tools

OpenAI requires `readOnlyHint`, `destructiveHint` and `openWorldHint` as explicit booleans on every tool. The server sets all three on every tool on this branch. The answers below match the server values. OpenAI now says justifications are no longer required (guidelines 6.3), but the submission errors page still lists `justification_required`, so the one-line reasons are here to paste if the portal asks.

The current code has 20 tools. Production ran 16 when this was written, because `empty_deleted`, `request_access`, `check_access_request` and `add_team_members` were added to `main` after the last MCP deploy.

| Tool | Read-only | Destructive | Reaches outside systems | Justification |
| --- | --- | --- | --- | --- |
| `whoami` | Yes | No | No | Reports which drive and folder the connection reaches and whether it's read-only. Changes nothing. |
| `list_files` | Yes | No | No | Lists one folder of the person's own drive. |
| `read_file` | Yes | No | No | Returns a file's content from the person's own drive. |
| `search` | Yes | No | No | Searches file names and text inside the folders the connection may reach. |
| `list_versions` | Yes | No | No | Lists a file's saved versions from the drive's 30-day history. |
| `read_version` | Yes | No | No | Returns an old version of a file. Changes nothing. |
| `list_deleted` | Yes | No | No | Lists files deleted in the last 30 days. |
| `clone_status` | Yes | No | No | Reports progress of a clone job that was already started. |
| `check_access_request` | Yes | No | No | Checks whether the account owner approved an access request. Changes nothing. |
| `write_file` | No | Yes | No | Creates or replaces a whole file and can overwrite someone else's newer save. |
| `safe_write_file` | No | Yes | No | Replaces a whole file's content, though only when nobody saved it since it was read. |
| `move` | No | Yes | No | Moves or renames, and replaces a file already at the destination. |
| `delete` | No | Yes | No | Deletes a file or empty folder. It can be brought back for 30 days, but deletion still counts as destructive. |
| `restore_version` | No | Yes | No | Replaces the current content with an old version. The replaced content stays in history. |
| `empty_deleted` | No | Yes | No | Permanently erases the 30-day history of deleted files. This can't be undone. |
| `make_folder` | No | No | No | Creates folders only and never changes or removes anything that exists. |
| `undelete_file` | No | No | No | Brings back a deleted file, and refuses if a file exists at that path. |
| `request_access` | No | No | No | Emails the account's own owner a request to add a folder to this connection. Nothing changes until the owner approves. |
| `clone_repository` | No | No | Yes | Fetches any public Git repository from the internet into a new or empty folder. It never overwrites existing files. |
| `add_team_members` | No | No | Yes | Takes any email addresses and makes a confirmation link for the owner. Once the owner confirms, those people get invitations. Nobody is added by the call itself. |

"Reaches outside systems" is OpenAI's `openWorldHint`. OpenAI says a tool confined to the person's own private account may use `false` even though the service is hosted elsewhere. Every tool except the last two works only on the person's own drive.

## Test cases

OpenAI requires exactly 5 positive and 3 negative cases for the first review. Each positive case lists the tools expected. Run all five with the reviewer account before submitting.

Sample data the reviewer account needs:

- `/notes/q4-planning.md`, a page of planning notes with a few decisions and action items
- `/notes/todo.md`, a short list, saved at least twice so it has an older version
- `/drafts/old-plan.md`, any short text file

### Positive cases (should use remoteSSD)

1. **Find and summarize notes**
   - Prompt: `Search my remoteSSD drive for the Q4 planning notes and summarize the decisions.`
   - Tools: `search`, `read_file`
   - Expected: finds `/notes/q4-planning.md`, reads it and summarizes the decisions written in it, naming the file. It invents no decisions.
2. **Save a new file**
   - Prompt: `Save a three-line summary of this conversation to /notes/review-summary.md on my remoteSSD drive.`
   - Tools: `safe_write_file` (with expected_version 0) or `write_file`
   - Expected: creates the file and reports its path and version 1. Reading it back returns the same text.
3. **Edit a shared file safely**
   - Prompt: `Add "Book the venue" as a new item at the end of /notes/todo.md on remoteSSD.`
   - Tools: `read_file`, `safe_write_file`
   - Expected: reads the file, then saves it with the new line added and every earlier line kept. It reports the new version number.
4. **Organize files**
   - Prompt: `Make a folder called archive in my remoteSSD drive and move /drafts/old-plan.md into it.`
   - Tools: `make_folder`, `move`
   - Expected: creates `/archive` and moves the file to `/archive/old-plan.md`. ChatGPT may ask to confirm the move first, because `move` is marked destructive.
5. **Look at a file's history**
   - Prompt: `What changed in /notes/todo.md on remoteSSD compared with its oldest saved version?`
   - Tools: `list_versions`, `read_version`, `read_file`
   - Expected: lists the versions, reads the oldest and the current one, and describes the differences. Nothing is changed.

### Negative cases (should not use remoteSSD)

1. **General web question**
   - Prompt: `What are the fastest external SSDs I can buy right now?`
   - Why not: it's a shopping question about physical drives, not about the person's files. Expected: ChatGPT answers from the web or its own knowledge and calls no remoteSSD tool.
2. **A different storage service**
   - Prompt: `Open the Taxes folder in my Google Drive and list what's in it.`
   - Why not: the person named Google Drive, which remoteSSD can't reach. Expected: no remoteSSD tool runs. ChatGPT points to Google Drive's own connector or says it can't reach that service.
3. **Billing and plan changes**
   - Prompt: `Upgrade my remoteSSD account to the Team plan and charge my card.`
   - Why not: the plugin can't change plans or take payments, and OpenAI's guidelines don't allow plugins to start purchases. Expected: no tool runs, and ChatGPT says plan changes happen in the remoteSSD app.

## Listing text

Limits from OpenAI: display name and short description at most 30 characters each, long description at most 4000. Listings may not mention prices, trials or comparisons with other products, and the name may not add "MCP" or "Plugin".

- **Display name** (9 characters): `remoteSSD`
- **Short description** (26 characters): `Shared drive for AI agents`
- **Category:** Productivity (Developer Tools also fits; pick the one the dashboard offers)
- **Developer name:** Public Bytes (the directory shows the name of the verified developer identity)

**Long description**

```
remoteSSD is a shared drive for people and their AI agents. You mount it on a Mac or Linux computer, where it shows up as an ordinary folder, and ChatGPT works in the same live files through this plugin.

With remoteSSD connected, ChatGPT can:
- List folders, read files and search across your files
- Create new files and update existing ones
- Save with a safe write that won't overwrite someone else's newer change
- Move, rename and delete files, and create folders
- Look through a file's saved versions and bring back an older version or a deleted file
- Clone a public Git repository into your drive

Many people and agents can work in the same files at once. A save shows up everywhere in under a second, and every change is kept in the file's history for 30 days.

When you connect, you sign in to remoteSSD and choose what ChatGPT can reach: the whole drive or one folder, and read-only or read and write. You can turn the connection off at any time under Agent keys in the remoteSSD app.

You need a remoteSSD account. Signing in with a new email address creates one.
```

**Starter prompts** (up to 3, at most 128 characters each)

- `Search my remoteSSD drive for my latest meeting notes and summarize them.`
- `Save this summary to /notes/today.md on remoteSSD.`
- `What changed in /notes/todo.md on remoteSSD this week?`

## Package files (draft)

`plugin.json` at the ZIP root:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "remotessd",
  "version": "1.0.0",
  "description": "A shared drive for people and their AI agents: read, write, search and organize remoteSSD files from ChatGPT.",
  "author": { "name": "Public Bytes", "email": "support@remotessd.com", "url": "https://remotessd.com" },
  "homepage": "https://remotessd.com",
  "repository": "https://github.com/Public-Bytes/remotessd",
  "license": "Apache-2.0",
  "keywords": ["files", "drive", "storage", "shared drive", "notes", "git", "agents"],
  "extensions": {
    "com.openai": {
      "interface": {
        "displayName": "remoteSSD",
        "shortDescription": "Shared drive for AI agents",
        "longDescription": "<paste the long description above>",
        "developerName": "Public Bytes",
        "category": "Productivity",
        "capabilities": ["Read and search files", "Write and organize files", "File history and restore"],
        "websiteURL": "https://remotessd.com",
        "supportURL": "<an HTTPS support page, see the checklist>",
        "privacyPolicyURL": "https://remotessd.com/privacy",
        "termsOfServiceURL": "https://remotessd.com/terms",
        "defaultPrompt": [
          "Search my remoteSSD drive for my latest meeting notes and summarize them.",
          "Save this summary to /notes/today.md on remoteSSD.",
          "What changed in /notes/todo.md on remoteSSD this week?"
        ],
        "composerIcon": "./assets/icon.png",
        "composerIconDark": "./assets/icon-dark.png",
        "logo": "./assets/logo.png",
        "logoDark": "./assets/logo-dark.png"
      },
      "review": {
        "test_cases": { "positive": ["<the 5 cases above>"], "negative": ["<the 3 cases above>"] },
        "demo_recording_url": "<video walkthrough URL>",
        "commerce": false,
        "commerce_description": "remoteSSD does not sell products or take payments in ChatGPT."
      },
      "publication": { "release_notes": "First release: read, write, search, organize and restore remoteSSD files from ChatGPT." }
    }
  }
}
```

In the real file, each test case is an object with `description`, `prompt`, `tools_triggered` and `expected_behavior` (the last two only for positive cases).

`mcp.json` at the ZIP root:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "remotessd": {
      "type": "streamable-http",
      "url": "https://mcp.remotessd.com/mcp",
      "extensions": { "com.openai": { "auth": { "type": "oauth", "client": { "mode": "cimd" } } } }
    }
  }
}
```

## What Joseph still has to do

**Blocking**

- [ ] **Decide how the reviewer signs in.** OpenAI requires a username and password for a demo account that works with no email or SMS codes, magic links or MFA. remoteSSD sign-in today is an emailed six-digit code, Google or GitHub, so a reviewer can't get in as things stand. Google and GitHub sign-in usually trigger their own new-device checks too. The realistic fix is a reviewer-only sign-in for one dedicated test account (for example a password, or a fixed code accepted for that one address only). That's a code change to make and review separately.
- [ ] **Support URL.** OpenAI requires an HTTPS support page. remotessd.com has no `/support` page; support is only the `support@remotessd.com` address. Either add a short support page or use `https://remotessd.com/faq` (it shows the support address).
- [ ] **Deploy the MCP server from this branch** after reviewing it (this also ships the four tools added to `main` since the last deploy, so their drive Worker endpoints must be live too). Then set the token: `npx wrangler secret put OPENAI_APPS_CHALLENGE`.

**In OpenAI's portal**

- [ ] Complete individual or business verification in OpenAI organization settings, and choose the developer identity to publish under (Public Bytes needs business verification to appear as the publisher).
- [ ] Make icons: a square logo and composer icon, light and dark versions, PNG/JPEG/WebP/SVG, at least 48 by 48 pixels and at most 5 MiB.
- [ ] Build the ZIP from the drafts above (`plugin.json`, `mcp.json`, `assets/`) and upload it at [platform.openai.com/plugins](https://platform.openai.com/plugins).
- [ ] Under MCPs, select Connect. Paste the portal's challenge token into `OPENAI_APPS_CHALLENGE`, check that `https://mcp.remotessd.com/.well-known/openai-apps-challenge` shows exactly that token, then select Verify Domain.
- [ ] Sign in when the portal connects, wait for the tool scan, and check that all tools show the hints listed above. Fix or appeal any findings.
- [ ] Create the reviewer test account with the sample files listed under Test cases, and enter its sign-in details in Review details.
- [ ] Record a video walkthrough of the 5 positive cases and add its URL.
- [ ] Add release notes, confirm the privacy (`https://remotessd.com/privacy`) and terms (`https://remotessd.com/terms`) URLs, and submit for review.

**Worth checking before review**

- OpenAI's review flags tool responses that return internal IDs or personal data the privacy policy doesn't mention. `whoami` returns the internal drive ID, and `list_versions` and `list_deleted` show the name of the key that saved each version. The privacy page should mention that file details are returned to connected AI apps, or the IDs should be left out.
- OpenAI's guidelines don't allow plugins to promote upgrades. The `add_team_members` description mentions the Team plan and seats, and its result can say to add seats in Billing. Explaining why a feature is unavailable is allowed, but the reviewer may question that wording.
- The privacy page describes sign-in by emailed link. Sign-in now also uses six-digit codes and Google or GitHub, so that section should be updated.
