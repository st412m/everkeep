# Configuration

Where Everkeep takes its settings from, every key, the token, the state directory and the request log. Read this when changing a default, when bringing your own token, or when `check-config` reports a problem.

## Where settings come from

In this order, the first that sets a value wins:

1. command-line flags: `--vault`, `--host`, `--port`, `--token-file`;
2. environment variables: `EVERKEEP_VAULT`, `EVERKEEP_STATE_DIR`, `EVERKEEP_TOKEN`, `EVERKEEP_CONFIG`, `EVERKEEP_OAUTH_PUBLIC_URL`, `EVERKEEP_OAUTH_CIMD`, `EVERKEEP_SAVE_ATTACHMENTS`, `EVERKEEP_UPLOAD_LINKS`, `EVERKEEP_DOWNLOAD_LINKS`;
3. the config file;
4. the defaults.

The config file is the one named by `EVERKEEP_CONFIG` (it must exist), else `~/.config/everkeep/config.json` if it exists; without either, flags and environment are all there is. It is JSON. An unknown key is an error, and every path in it must be absolute. [everkeep.example.json](../everkeep.example.json) holds every key with its default:

```json
{
  "vault": "/srv/notes",
  "port": 3100,
  "host": "127.0.0.1",
  "allowed_hosts": [],
  "log_requests": false,
  "max_doc_bytes": 52428800,
  "max_text_bytes": 20971520,
  "max_scan_bytes": 1073741824,
  "extract_timeout_s": 60,
  "cache_max_mb": 512,
  "text_charset_fallback": "windows-1251",
  "policy_page": { "mode": "token" },
  "save_attachments": false,
  "attachment_hosts": [],
  "max_attachment_bytes": 104857600,
  "upload_links": false,
  "download_links": false
}
```

It has no `oauth` key: that key turns OAuth on, see [Signing in with OAuth](oauth.md). Nor has it `upload_public_url`, which has no default.

## Keys

| Key | Flag / variable | Default | |
|---|---|---|---|
| `vault` | `--vault`, `EVERKEEP_VAULT` | none | The folder the tools work in. Required for `serve` and stdio. |
| `host` | `--host` | `127.0.0.1` | Address to listen on. See [Address and port](#address-and-port). |
| `port` | `--port` | `3100` | HTTP port. |
| `allowed_hosts` | | `[]` | Host names accepted in `Host` and `Origin` on a local address, besides localhost. See [Address and port](#address-and-port). |
| `state_dir` | `EVERKEEP_STATE_DIR` | `~/.local/state/everkeep` | Token and document cache. Must be outside the vault. |
| `log_requests` | | `false` | One log line per HTTP request, see [Request log](#request-log). |
| `max_doc_bytes` | | `52428800` (50 MB) | Larger documents are refused, not read. |
| `max_text_bytes` | | `20971520` (20 MB) | Text extracted from one document, at most. It also sets the largest HTTP request: twice this value plus 1 MiB (41 MiB by default); a larger one is refused with 413. It also caps plain text held at once: a whole read_text_file, each file of read_multiple_files, edit_file, and the answer of a range read. |
| `max_scan_bytes` | | `1073741824` (1 GiB) | The largest plain-text file read in chunks: grep_files, a range (offset/limit), head, tail, and lines and rev in get_file_info. Larger files are refused; grep_files skips them and counts them as over-size. |
| `text_charset_fallback` | | `"windows-1251"` | Charset for plain text that is not valid UTF-8: such a file is read in it and edits are written back in it; a character it cannot store refuses the edit. Single-byte charsets with all 256 bytes defined (windows-1251, koi8-r, windows-1252, …). New files are always UTF-8. |
| `extract_timeout_s` | | `60` | Time one document may take to extract. |
| `cache_max_mb` | | `512` | Size of the document cache; the least recently used entries go first. |
| `oauth` | `EVERKEEP_OAUTH_PUBLIC_URL`, `EVERKEEP_OAUTH_CIMD` | none: OAuth off | An object with three keys. `public_url` (required in the object; env `EVERKEEP_OAUTH_PUBLIC_URL`) turns OAuth on. `private_path` (default `true`): `false` turns the secret path off. `cimd` (default `true`; env `EVERKEEP_OAUTH_CIMD`, `true` or `false`): `false` makes apps register themselves. Use it if Everkeep cannot reach an app's client metadata, for example on claude.ai or chatgpt.com. See [When Everkeep cannot fetch client metadata](oauth.md#when-everkeep-cannot-fetch-client-metadata). |
| `policy_page` | | `{"mode": "token"}` | "token": the Vault policies page on the MCP port, at the connector path with /policies in place of /mcp. "off": no page. `{"mode": "ha-ingress", "port": 3101, "users": []}` in the Home Assistant app only. |
| `save_attachments` | `EVERKEEP_SAVE_ATTACHMENTS` | `false` | `true` offers the tool `save_attachments`, which saves files attached in ChatGPT into the vault. Not in the Claude Desktop extension. See [Files from the chat](files-from-chat.md). |
| `attachment_hosts` | | `[]` | Extra host names `save_attachments` may download from when the call does not come from ChatGPT, exact names without a scheme, a port or a path; not IP addresses. See [security](security.md#downloads-save_attachments). |
| `max_attachment_bytes` | | `104857600` (100 MB) | The largest file `save_attachments` downloads and an upload link takes. |
| `upload_links` | `EVERKEEP_UPLOAD_LINKS` | `false` | `true` offers the tool `create_upload_link` over HTTP: a link to an upload page for one folder, 15 minutes, up to 20 files. |
| `download_links` | `EVERKEEP_DOWNLOAD_LINKS` | `false` | `true` offers `create_download_link` over HTTP. A link gives access to up to 2000 original vault files for up to 60 minutes. |
| `upload_public_url` | | none | The public address for upload and download links, such as `https://notes.example.com`. Leave off `/mcp`. When unset, links use `oauth.public_url` without `/mcp`, or the address of the request. See [the public address](files-from-chat.md#the-public-address). |
| `$comment` | | | Free text, ignored. |

The Docker image sets `EVERKEEP_VAULT=/vault` and `EVERKEEP_STATE_DIR=/data`; a config file mounted into the container uses container paths.

`EVERKEEP_SAVE_ATTACHMENTS`, `EVERKEEP_UPLOAD_LINKS` and `EVERKEEP_DOWNLOAD_LINKS` take `true` or `false`. Any other value stops the start.

## The state directory

It holds `token`, `doc-cache` and, with OAuth on, `oauth-grants.json`. See [Signing in with OAuth](oauth.md#where-it-is-stored). With `save_attachments` or `upload_links` on, `incoming` holds received files until Everkeep saves or refuses them. It also holds files unpacked from a ZIP while Everkeep checks and saves them. At startup Everkeep sweeps its temporary files that are at least 10 minutes old. Everkeep creates the state directory and `incoming` with mode 0700. The token file and `oauth-grants.json` get mode 0600. Keep the state directory outside the vault to protect the token and cache. A state directory inside the vault stops the start with this message.

```text
everkeep: state_dir /srv/notes/state is inside the vault /srv/notes: it holds the token and the document cache, which the tools must not reach
```

If it cannot be written, the start stops with a message that names the directory, the user id of the process and the owner of the directory.

On Windows the mode does nothing, and a folder under your profile may let other accounts read what is in it. So Everkeep gives the token file and `oauth-grants.json` an access list of their own: full control for this user and SYSTEM only, nothing inherited from the folder. The state directory itself gets the same only when it is the default one, `~/.local/state/everkeep` in your user profile; a state directory you name yourself (`state_dir`, `EVERKEEP_STATE_DIR`) is left as it is. When an access list cannot be set, the file is still written and a warning on stderr says so.

`check-config` shows who can open them, on every system: `token file:`, `state dir access:` and, with a grant store, `oauth store:` (see [`check-config`](#check-config)). On Windows a protected one reads `this user and SYSTEM only (inheritance off)`. One that is not reads `NOT protected:` with the reason, such as `it inherits its folder's access list` for a state directory you named yourself, and ends with the `icacls` command that fixes it.

## The token

The HTTP server needs a token; stdio does not (the client starts the process itself). Everkeep looks for it in this order:

1. the file named by `--token-file`;
2. the environment variable `EVERKEEP_TOKEN`;
3. the file `token` in the state directory;
4. none found: it generates one and saves it there.

The token is never read from the config file and never taken from the command line itself.

A generated token is 32 random bytes written as 64 hex characters, saved with mode 0600. It is printed once, at the moment it is generated:

```text
everkeep: new token generated and saved to /home/me/.local/state/everkeep/token
everkeep: secret path: /private_<token>/mcp
everkeep: Bearer header: Authorization: Bearer <token>
everkeep: shown once; `everkeep token` shows it again
```

`everkeep token` prints the two lines again: the secret path, for clients that cannot send headers, and the Bearer header. `everkeep token --new` replaces the saved token and prints the new lines; every connected client must then be updated, and a running server keeps the old token until it is restarted.

A token you bring yourself must be at least 32 characters of `A-Z a-z 0-9 . _ ~ -` (it is also part of a URL path). Anything else stops the start, with the hint to use a generated one:

```text
everkeep: token from env EVERKEEP_TOKEN: the token is too short: 5 chars, at least 32 required; run `everkeep token --new` for a generated one
```

The token is never written to any log line except the one at generation, and `check-config` names only where it comes from.

## Address and port

`everkeep serve` listens on `127.0.0.1:3100` by default: only programs on the same computer can reach it. On such a local address it also refuses requests whose `Host` or `Origin` header is not `localhost`, `127.0.0.1` or `[::1]`, with 403; this stops a website open in your browser from reaching the server through a DNS trick.

A tunnel or reverse proxy on the same computer (Tailscale Funnel, Cloudflare Tunnel, Caddy) usually passes your public name in `Host`. Name it in `allowed_hosts` and it is accepted like localhost, in `Host` and in `Origin`; letter case and a port in the header do not matter:

```json
{
  "vault": "/home/me/notes",
  "allowed_hosts": ["notes.example.ts.net"]
}
```

Each entry is a host name or an address, without a scheme, a port or a path; an IPv6 address goes in brackets (`[2001:db8::1]`). Anything else stops the start with a message that names the entry. See [remote access](remote-access.md#without-docker).

With `--host 0.0.0.0` (or another non-local address) it answers on the network, without the `Host` and `Origin` checks: the token alone protects it, the start line says so, and `allowed_hosts` has nothing to do. The Docker image listens on `0.0.0.0` inside the container; `-p 127.0.0.1:3100:3100` keeps it on the computer itself.

The start line on stderr shows what is in force:

```text
everkeep 1.5.0 on 127.0.0.1:3100, vault /home/me/notes, policies token, doclines 0.1.2, allowed hosts notes.example.ts.net
everkeep: policy page: the connector path with /policies in place of /mcp
```

## Request log

With `"log_requests": true` every HTTP request produces one line on stderr:

```text
[req] 2026-10-13T10:56:25.478Z 160.79.106.34 POST /private_***/mcp -> 200 172B pv=- ua="Claude-User"
```

Fields: UTC time, client address (`CF-Connecting-IP`, then the first `X-Forwarded-For` address, then the socket address), method, path with the token masked as `/private_***`, status, response size, the `MCP-Protocol-Version` header (`-` when absent), user agent. Refused requests carry `(not found)`, `(unauthorized)`, `(Host not local)` or `(Origin not local)` at the end. Requests to OAuth paths carry `(oauth)`. Upload and download link requests carry `(upload)` and `(download)` when handled by those features. Their paths are masked as `/upload/***` and `/download/***` with the rest of the path and query hidden. See [troubleshooting](troubleshooting.md#seeing-the-requests) for how to use the log.

Other paths are printed with their query, cut at 120 characters. For a sign-in request that is the query of `/oauth/authorize`, which includes the app's client id, its redirect address, the PKCE challenge and the state.

```text
[req] 2026-12-13T14:44:49.509Z 127.0.0.1 GET /oauth/authorize?response_type=code&client_id=https%3A%2F%2Fclient.example%2Foauth%2Fmetadata.json&redirect_uri=http%3A% -> 400 1447B pv=- ua="-" (oauth)
```

Whether `log_requests` is on or not, every answer of `/mcp` and of the OAuth paths with status 400 or higher writes one line, except the empty 404 for a wrong path: the method, the status and the reason, then the JSON-RPC method and the `MCP-Protocol-Version` header when they are known. It never carries the token, the path or the body:

```text
everkeep: http POST 401 (no bearer token)
everkeep: http POST 400 (Invalid params: _meta "io.modelcontextprotocol/protocolVersion" is required) rpc tools/list MCP-Protocol-Version 2024-01-01
everkeep: http GET 400 (oauth authorize: invalid_client)
```

## `check-config`

```sh
EVERKEEP_VAULT=/home/me/notes everkeep check-config
```

```text
everkeep 1.5.0
config file: none (looked in /home/me/.config/everkeep/config.json)
vault: /home/me/notes (env EVERKEEP_VAULT) - directory
vault case: case-sensitive vault
state dir: /home/me/.local/state/everkeep (default)
listen: 127.0.0.1:3100 (host default, port default)
allowed hosts: none
log_requests: false
policy page: token (on the MCP port: the connector path with /policies in place of /mcp)
limits: max_doc_bytes 52428800, max_text_bytes 20971520, extract_timeout_s 60, cache_max_mb 512
text_charset_fallback: windows-1251
max_scan_bytes: 1073741824
oauth: off
save_attachments: off
upload_links: off
download_links: off
token: /home/me/.local/state/everkeep/token
token file: this user only (mode 600)
state dir access: this user only (mode 700)
toolchain:
  pdfinfo: 25.12.0
  pdftoppm: 25.12.0
  sqlite3: 3.53.4
  doclines: 0.1.2

ok
```

With `EVERKEEP_OAUTH_PUBLIC_URL` set to `https://notes.example.com/mcp` the `oauth:` line becomes

```text
oauth: on (env EVERKEEP_OAUTH_PUBLIC_URL), resource https://notes.example.com/mcp, issuer https://notes.example.com, private path on
```

and, once there are sign-ins or registered apps, a line follows `state dir access:`:

```text
oauth store: this user only (mode 600)
```

With all three file transfer features on and `upload_public_url` set to `https://notes.example.com` in the config file, `check-config` shows these lines.

```text
save_attachments: on (config /home/me/.config/everkeep/config.json), max_attachment_bytes 104857600, extra hosts none
upload_links: on (config /home/me/.config/everkeep/config.json), public address https://notes.example.com
download_links: on (config /home/me/.config/everkeep/config.json), public address https://notes.example.com
```

The public address is `upload_public_url`, else `oauth.public_url` without `/mcp`, else `from the request`. When the features are on, `everkeep serve` prints the same lines at start, after `everkeep:`.

It exits with 0 when everything is in order and 1 with a list of problems otherwise. `vault case` says whether the vault's file system ignores letter case; the protection does not depend on it (see [policies](policies.md#letter-case)).
