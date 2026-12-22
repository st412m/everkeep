# Privacy Policy

Last updated: 2026-12-22

Everkeep has no telemetry, no analytics and no account of its own, and it sends nothing
to its authors. It stores the vault and its own state on the computer that runs it.

## Network

Everkeep either listens for requests or talks over stdio:

- **HTTP:** `everkeep serve`, the Docker image and the Home Assistant app listen on a
  port. Every request that reaches the tools needs the token, or an OAuth access token
  when OAuth is on.
- **stdio:** the Claude Desktop extension and Claude Code on stdio start Everkeep
  themselves and talk to it through its standard input and output. It opens no port.

It makes two kinds of outbound request.

The first only when OAuth is on (`oauth.public_url` is set) and `oauth.cimd` is not
`false`: when an app whose client id is an `https` address
asks for a sign-in, Everkeep fetches the app's client metadata document from that
address. The request is a `GET` with the User-Agent `everkeep/<version>` and
`Accept: application/json`; it carries no cookies, no credentials and no body. Redirects
are not followed, and private, local and cloud metadata addresses are refused. A
document is kept in memory as long as its `Cache-Control` header allows, at most a day;
a failed fetch is kept for 30 seconds. See
[apps Everkeep accepts](docs/oauth.md#apps-everkeep-accepts).

The second only when `save_attachments` is on, and only when a file is saved with it:
Everkeep downloads the file from the address the client passes, such as ChatGPT's
storage for a file you attached. The request is a `GET` with the User-Agent
`everkeep/<version>`; it carries no cookies, no credentials and no body. Redirects are
not followed, and private and local addresses are refused. See
[security](docs/security.md#downloads-save_attachments).

Upload and download links are served in response to incoming requests. `pdfinfo`,
`pdftoppm` and `sqlite3` run locally.

## What it keeps

- **The vault:** your files. Everkeep changes them only through its tools, under the
  write policies you set.
- **The state directory** (`~/.local/state/everkeep` by default; `state_dir` or
  `EVERKEEP_STATE_DIR` move it; `/data` in Docker):
  - the token, in the file `token`;
  - the document cache, `doc-cache`: the text extracted from your documents, so copies
    of vault content;
  - with OAuth, `oauth-grants.json`: a SHA-256 fingerprint of the token, SHA-256 hashes
    of the refresh tokens, and for each sign-in the app's client id, the name the app
    gave, its redirect address and the times; for each app that registered itself, its
    name and redirect addresses;
  - for the Claude Desktop extension, the list of folders it has set up
    (`first-run.json`) and a record of the read-only markers it wrote
    (`readonly-folders.json`);
  - with `save_attachments` or `upload_links` on, the folder `incoming` holds received
    files and files unpacked from a ZIP while they are checked and saved. Everkeep
    removes the temporary files after the operation. At startup it sweeps any it left
    there that are at least 10 minutes old.

OAuth authorization codes and access tokens are kept in memory only. Upload and
download links are also kept in memory. Everkeep stores a link's SHA-256 hash along
with the folder or files it gives access to and its expiry. A restart ends all links.

The token file and `oauth-grants.json` are readable by your user only: mode 0600 on
macOS and Linux; on Windows, where the mode does nothing, an access list for your user
and SYSTEM only. On Windows the default state directory gets the same access list. See
[the state directory](docs/configuration.md#the-state-directory).

## The sign-in page

With OAuth on, Everkeep serves its own sign-in page. It has no script and loads nothing
from elsewhere. The token typed there is compared with the server's token and is never
stored or logged.

## The upload and download pages

With `upload_links` on, Everkeep serves an upload page at each link it makes. The page
loads nothing from elsewhere and stores nothing in the browser: no cookies, no local
storage. It sends the files you choose to Everkeep and nothing else.

With `download_links` on, Everkeep serves a page that lists the files in the download
link and lets you fetch them. It loads nothing from elsewhere and stores nothing in
the browser. Anyone with the link can get the files while it is live, for up to 60
minutes.

## Logs

Everkeep writes its log to the standard error stream only, never to a file of its own:

- one line for each answer of `/mcp` and of the OAuth paths with status 400 or higher
  (except the 404 for a wrong path): the method, the status, the reason, the JSON-RPC
  method and the `MCP-Protocol-Version` header. Never the token, the path or the body;
- with `log_requests` on, one line for each HTTP request: the time, the client address,
  the method, the path with a token in it masked, the status, the size, the
  `MCP-Protocol-Version` header and the user agent. For a sign-in request the path
  includes its query: the app's client id, its redirect address, the PKCE challenge and
  the state, none of them a secret. See
  [request log](docs/configuration.md#request-log). Link paths and queries are hidden
  behind `/upload/***` or `/download/***`;
- with `save_attachments` on, one line for each file: the host it came from, its size
  and the outcome. With `upload_links` on, one line for each upload: its size and the
  outcome. With `download_links` on, one line for each file or ZIP transfer gives its
  bytes and outcome. These lines omit links, file names and paths.

## What your AI client receives

Tool answers carry your vault's content, file names and paths to the MCP client you
connected Everkeep to, such as Claude, Claude Code, Claude Desktop or ChatGPT. What that
client does with them is governed by its own privacy policy.

A file you attach in a chat has passed through that chat's provider before Everkeep
saves it; the provider's own policy covers it there. A file sent through an upload page
goes from your device to Everkeep directly. If an AI client fetches the originals with
a download link, it receives the file bytes and its provider's policy covers them there.

## Contact

Questions about this policy: [GitHub issues](https://github.com/st412m/everkeep/issues).
