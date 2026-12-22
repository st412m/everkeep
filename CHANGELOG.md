# Changelog

## 1.5.0 — 2026-12-22

### Added

- **`create_download_link`** is available over HTTP when `download_links` or `EVERKEEP_DOWNLOAD_LINKS` is `true`. A link lasts 60 minutes and covers up to 2000 vault files. One file gets a direct link. For several files there is a download page and a streamed ZIP. Individual file downloads can resume with `Range` and `If-Range`. Ask for a new link if a file has changed. Folder downloads leave out symlinks, policy markers, trash, unreadable entries and special files.
- **ZIP unpacking** is available with `unpack: true` in `save_attachments`, the **Unpack ZIP files** checkbox, or `?unpack=1` on a `PUT` to an upload link. The folder takes the archive's name. Everkeep normalizes Unicode names and keeps the file extensions. It checks the whole archive and its destinations before writing. The limits are 2000 files, 1 GiB unpacked, 20000 entries including folders, 100 path segments per name and 4 MiB of ZIP names. Passwords, unsupported compression, unsafe names, damaged ZIPs, taken paths and destinations barred by policy all cause refusals. Identical files are already there, and macOS service files are left out. A write failure reports `Left in the vault:` if any paths could not be rolled back.
- `check-config` shows `save_attachments`, `upload_links` and `download_links`. The start log names the features that are on. Transfer logs show byte counts and outcomes, including unpacked file counts. The request log masks download paths as `/download/***` and marks them `(download)`.

### Changed

- The Docker image uses Node 22.24.0.
- `doclines` 0.1.2 reads HTML with an internal subset in its DOCTYPE without leaving `]>` in the extracted text.
- Two new dependencies handle ZIP files. `yauzl` reads them and `yazl` writes them. Both use the MIT license and run without native code.
- `upload_public_url` sets the public address for both upload and download links.
- With `download_links` on, a proxy or tunnel that passes only chosen paths must also pass `/download/` and everything below it. If you use a path prefix, put it before `/download/`.

### Fixed

- Fixed OAuth sign-in from ChatGPT, which showed `Unknown app` when it used its client metadata document.
- When a copy fails in `save_attachments` or an upload, Everkeep leaves a file placed at the target by another writer alone.

### Security

- A download link lets anyone who has it fetch the selected files for up to 60 minutes. Everkeep checks each file again when serving it and sends vault files as attachments.
- ZIP checks cover names, entry boundaries, headers, sizes and checksums. Everkeep unpacks one archive at a time into temporary files and checks every destination before touching the vault.

## 1.4.0 — 2026-12-17

### Added
- **`save_attachments`**, off unless `save_attachments` (or `EVERKEEP_SAVE_ATTACHMENTS`) is `true`: saves up to 20 files a client passes as attachments (`download_url`, `file_id`) into a folder of the vault, byte for byte. Tested with ChatGPT on the web and on Android. The folder is checked before any download and created when the first file is saved. The extension follows the content for PNG, JPEG, GIF, WebP, HEIC and PDF; names are cleaned and cut to 200 bytes. An existing file is never overwritten, in any policy: the same bytes are reported as already saved, other bytes are refused. A saved WebP adds a line that ChatGPT may have compressed the picture, with the way to the original. Offered over HTTP and on stdio, not in the Claude Desktop extension.
- **`create_upload_link`**, over HTTP only, off unless `upload_links` (or `EVERKEEP_UPLOAD_LINKS`) is `true`: a link to an upload page for one folder of the vault, valid for 15 minutes and for up to 20 files; at most 50 links at once. The page works in any browser; an agent sends a file to the link with `curl -T`. The link needs no token. It starts with `upload_public_url`, else `oauth.public_url` without `/mcp`, else the `Host` of the request. Saving follows the rules of `save_attachments`; the page sends a file whose name is taken by another file again as "name (2).ext" and so on.
- Settings `attachment_hosts` (extra hosts to download from when the call is not ChatGPT's), `max_attachment_bytes` (default 100 MB, for both tools) and `upload_public_url`. `check-config` and the start lines show both features. Files wait in `<state_dir>/incoming`; files left there 10 minutes or more are removed at start.
- One log line per saved or refused file, and per upload: size and outcome, never the link, a name or a path. The request log writes upload paths as `/upload/***`.
- Documentation: [Files from the chat](docs/files-from-chat.md).

### Changed
- `read_media_file` shows a JPEG or PNG over 1.5 MB as a reduced JPEG copy, at most 2000 px on the long side, with a line giving both sizes; the file in the vault is unchanged. It needs poppler; without it the file is sent as it is.
- `PATH_OUTSIDE_VAULT` names the vault for a path that points elsewhere: `(the vault is <root>)`. Before, it did so only when the path spelled the vault in another letter case or Unicode form.
- The start line for a new token says `secret path:`, not `claude.ai connector path:`.
- `everkeep init` and the Claude Desktop extension refuse a folder that is a copy of Everkeep's source code (a `package.json` named `everkeep`).

### Security
- Downloads of `save_attachments` must be `https` on the default port, name a host (not an IP address), carry no credentials or fragment, and resolve only to public addresses (198.18.0.0/15 is accepted for fake-IP proxies); redirects are not followed, compressed answers are refused, size and time are limited. Any host is accepted in a call from ChatGPT, which fills in the link itself; other clients are held to ChatGPT's storage hosts and `attachment_hosts`. An upload link is 32 random bytes, kept in memory as its SHA-256, and gives only adding files to one folder until it expires; the upload page loads nothing from elsewhere and stores nothing in the browser. See [security](docs/security.md#files-from-the-chat).

## 1.3.0 — 2026-12-13

### Added
- **OAuth sign-in** for connectors, off unless `oauth.public_url` (or `EVERKEEP_OAUTH_PUBLIC_URL`) names the public HTTPS address of `/mcp`. Everkeep is its own authorization server, with one owner and one scope: an app signs in once on Everkeep's sign-in page, where the owner enters the Everkeep token, and then uses access tokens valid for 1 hour and a refresh token that rotates and lasts 30 days from its last use. Discovery documents (protected resource, authorization server, OpenID configuration) are served, also under a path prefix; PKCE S256 is required. Apps with a client metadata document (claude.ai, Claude Code) are fetched with SSRF guards; other apps register themselves (at most 100 kept). `oauth.private_path: false` turns the secret path off; `oauth.cimd: false` (`EVERKEEP_OAUTH_CIMD`) makes every app register itself, for a server that cannot reach claude.ai. `everkeep oauth list` and `everkeep oauth revoke ID|--all` take effect at once on a running server; `everkeep token --new` ends every sign-in at the next start. The request header and the secret path keep working. See [docs/oauth.md](docs/oauth.md).
- **Plain text that is not valid UTF-8** is read, searched and edited in `text_charset_fallback` (default `windows-1251`; any single-byte charset with all 256 bytes defined). Edits and overwrites are written back in that charset; a character it cannot store refuses the whole write. Answers name the charset. New files are always UTF-8. A file whose first 64 KiB are valid UTF-8 and whose rest is not is read as UTF-8 and not edited.
- `max_scan_bytes` (default 1 GiB): `grep_files` searches text files up to this size; before, it skipped files over 20 MB.
- Every answer of `/mcp` and of the OAuth paths with status 400 or higher writes one log line (method, status, reason, JSON-RPC method, `MCP-Protocol-Version`), whether `log_requests` is on or not; never the token, the path or the body.
- `check-config` says who can open the token file, the state directory and the OAuth store.
- `PRIVACY.md`, the privacy policy, linked from the README and the extension manifest.

### Changed
- Plain text is read line by line: `read_text_file` with `head`, `tail` or `offset`/`limit` keeps only the lines it returns, and `grep_files` streams each file. `max_text_bytes` caps whole-file reads, edits and range answers. `head` or `tail` below 1, or not a number, is an error.
- `rev` is the SHA-256 of the file's bytes on disk. For valid UTF-8 text it is the same as before; a file that is not valid UTF-8 gets a new `rev` once.
- Everkeep's own console output (the CLI, the start lines, the policy and path texts it shares with the tools) is ASCII: ` - ` in place of ` — `.
- Documentation: claude.ai connects with the request header `Authorization: Bearer <token>` first, OAuth second, and the secret path for clients that cannot send headers; both Anthropic outbound ranges are named (`160.79.104.0/21`, `153.61.208.0/20`).

### Removed
- The `ALLOW_LOCAL` environment variable, a test switch that made the Home Assistant policy page trust user headers from any local process.

### Fixed
- **Data loss in text that is not valid UTF-8.** In 1.2.0 an edit or overwrite of such a file (windows-1251, for example) replaced every byte that is not valid UTF-8 with U+FFFD, and a change made outside Everkeep to such bytes left the file's `rev` unchanged, so an edit with the stale `rev` was applied.

### Security
- On Windows, where mode 0600 does nothing, the token file and the OAuth store get an access list for the current user and SYSTEM only, with inheritance off; so does the default state directory. A token written by 1.2.0 is restricted at the next start.

## 1.2.0 — 2026-11-23

### Added
- **Windows and macOS without Docker.** Everkeep runs natively on Windows and macOS with Node.js 22.17 or later. On Windows, names Windows cannot keep are refused below the vault root with `PATH_WINDOWS_NAME` (`:`, a trailing space or period, device names such as `CON` or `COM1` with or without an extension, `\\?\` and `\\.\` paths, 8.3 short names); a junction out of the vault is refused; a vault on a UNC path works; a marker held open by another program is retried for under a second, then the change is refused with a message saying so. On macOS, APFS without case or Unicode-normalization distinctions is handled like the other case-insensitive file systems; a path that spells the vault root in another case or Unicode form is refused with `PATH_OUTSIDE_VAULT` and a hint naming the root. macOS is tested in CI on GitHub's macOS runners, not yet on a real Mac.
- **Claude Desktop extension** for Windows and macOS: `everkeep-<version>.mcpb`, attached to each GitHub release. Claude Desktop runs Everkeep with its own Node.js over stdio; no Docker, address or token. Its settings hold the Notes folder (default `everkeep` in the home folder) and Read-only folders. On the first start in a folder, the folder is created if missing, a starter `CLAUDE.md` is written when neither `CLAUDE.md` nor `AGENTS.md` is there, and a root marker (edits need the current rev, trash on) when the folder has none; once per folder, remembered in the state directory. Each read-only folder gets a read-only marker, removed again when the folder leaves the list; a marker the person set is left alone. Refusals and markers name the extension settings. On macOS the extension puts Homebrew's folders in front of PATH. Tested on Windows, not yet on macOS.
- **`everkeep init [DIR] [--agent claude|other]`** creates a vault (default `~/everkeep`) with a starter instruction file (`CLAUDE.md`, or `AGENTS.md` with `--agent other`) and a starter policy (edits need the current rev, trash on), saves it as the default vault and runs `check-config`. It never overwrites anything, and refuses the home folder, a drive root, the state directory and a folder inside another vault. A server started without a vault says to run `everkeep init` or set `EVERKEEP_VAULT`; `EVERKEEP_VAULT` is optional in `server.json`.
- **Server instructions** in `initialize` and `server/discover`: read the vault's `CLAUDE.md` (or `AGENTS.md` when there is no `CLAUDE.md`) before the first vault operation in a session; while that file is still the unchanged starter, before the first reply. With neither file, a one-line description of the server. The tool list is unchanged.
- **Vault policies page for `everkeep serve`** (policy page mode `token`, the default outside Home Assistant): `/private_<token>/policies` on the same port, behind the same token. Saving needs an `Origin` whose host is the request's `Host` or listed in `allowed_hosts`; the page is sent with `no-store`, no referrer and no framing. `everkeep token` and the start line print its URL. The Home Assistant app keeps its ingress page.

### Changed
- `grep_files` runs in a worker thread that is stopped after 10 seconds, not in a child process: Claude Desktop's built-in Node does not let a server start its own executable.
- CI runs on Node 22, 24 and 26, on Linux, Windows and macOS (macOS: on a case-sensitive APFS image as well, with Homebrew sqlite and poppler).
- Documentation: one «Without Docker» section for Linux, macOS and Windows with the Node.js, poppler and sqlite install lines; a vault on its own drive in Home Assistant (Local disk storage); deleting over a Samba share is permanent.

### Fixed
- `edit_file` with `oldText`/`newText` inserts the new text exactly as given: `$&`, `` $` ``, `$'` and `$$` in it were expanded as replacement patterns.

### Security
- Request bodies are limited: `/mcp` to twice `max_text_bytes` plus 1 MiB (41 MiB by default), the policy page to 1 MiB. A larger request gets 413 with `Connection: close`, on `/mcp` with a JSON-RPC error saying to write big files in parts; the token is checked first. Before, the body was read whole, so a client with the token could fill the server's memory.

## 1.1.0 — 2026-10-27

### Added
- **MCP protocol 2026-07-28** next to the earlier revisions, over HTTP and stdio: no `initialize`, the protocol version and client capabilities in every request's `_meta`, `server/discover`, `resultType` and `serverInfo` in every result, `ttlMs` and `cacheScope` on `tools/list` and `server/discover`. Over HTTP the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers are checked against the body (`-32020` on a mismatch), an unsupported version gets `-32022` with the supported list, an unknown method 404. Clients on 2025-11-25 and earlier keep the `initialize` handshake.
- **`copy_file`**: copies a file inside the vault; the destination follows the rules of `write_file` (missing parents created, overwriting an existing file only where the zone allows it, read-only zones, the trash, marker names and existing documents refused). Directories are not copied.
- Protocol revision 2025-11-25 for clients that use `initialize`; it is now the answer to an unknown version.

### Removed
- `read_file`, the deprecated alias of `read_text_file`: use `read_text_file`. Still 20 tools.
- The `#N` page suffix of `read_media_file` (`manual.pdf#3`): one PDF page as an image is `read_pdf_page`. A PDF given to `read_media_file`, with or without the suffix, is refused with that pointer.

### Changed
- EML text follows postal-mime 4.1.4: body text dropped in some malformed messages is extracted; a `message/rfc822` attachment keeps the line endings of the message, so its size in the attachment list can differ. Cached document text is extracted again once, since the cache is tied to the doclines version.
- A JSON-RPC notification is never answered, whatever its method.
- `trash_file` says in its description that a directory is not discarded as a unit.

### Fixed
- `read_media_file` reads an image whose name contains `#`; the path was cut at the `#` before.

### Security
- doclines 0.1.1 with postal-mime 4.1.4: fixes GHSA-f2hq-32vh-53cc (quadratic CPU time when decoding a mail header made of many joinable RFC 2047 base64 encoded words).

## 1.0.0 — 2026-10-14

Continues ha-filesystem-mcp 2.9.0: the same server, now a standalone npm package that runs on Linux, in Docker and as the Home Assistant app.

### Added
- **Documents.** `read_text_file`, `read_multiple_files`, `read_pdf_text` and `grep_files` read PDF, Word (DOCX, DOC), Excel (XLSX, XLS), OpenDocument (ODT, ODS, ODP), PowerPoint (PPTX, PPT), EPUB, FB2, RTF, HTML and mail (EML, MSG, with attachments) as numbered lines with page, sheet, slide and attachment markers, through the `doclines` package. HTML, RTF, EML and FB2 read raw by default; `extract: true` gives their text. A scanned PDF is refused with the pages to read as images with `read_pdf_page`; a PDF with some pages without text lists those pages. Documents are read-only. Extracted text is cached in the state directory, outside the vault.
- **One folder, the vault.** Every tool works inside one directory tree. A path outside it, a path that climbs out with `..`, a sibling directory whose name starts with the vault's own, or a symlink that leads out is refused with `PATH_OUTSIDE_VAULT`, and nothing is read or written.
- **20 tools**, each with a title and MCP annotations: reading (`read_text_file`, `read_file`, `read_multiple_files`, `read_media_file`, `read_pdf_text`, `read_pdf_page`), searching (`grep_files`, `search_files`), writing (`write_file`, `edit_file`, `create_directory`, `move_file`, `trash_file`), listing (`list_directory`, `list_directory_with_sizes`, `directory_tree`, `get_file_info`, `list_allowed_directories`), SQLite (`sqlite_schema`, `sqlite_query`). Tool descriptions say when to use a tool instead of its neighbour.
- **Search and line edits.** `grep_files` returns path, `rev` and line count per file and numbered matching lines; `read_text_file` with `offset`/`limit` returns a range with the file's `rev`; `edit_file` replaces, inserts and deletes by line number in one atomic pass, guarded by `rev` (the first 8 hex characters of the SHA-256 of the content). A stale `rev` is refused and nothing is written.
- **Write policies.** A `.vault-policy` marker in a directory sets its zone: read-only, edits only with the current `rev`, new files only, or free writes. Fields are inherited per field by the directories below. A marker that cannot be read locks its whole zone against writes. The listing tools print the policy in force.
- **Trash instead of delete.** `trash_file` moves a file into its zone's trash with the arrival time stamped into the name; `move_file` brings it back. Auto-purge, off by default, erases files older than a set number of days from a zone's trash, once after start and then daily.
- **Policy editing outside the tools.** `everkeep policy show|set|clear` on the server; in the Home Assistant app, the Vault policies page. Both write the same marker, and a directory's marker holds only what the directory sets itself: a subdirectory that changes only its mode shares the trash of the directory above. MCP tools cannot create, change, move or discard a marker, or a file or directory named like one.
- **PDF pages as images** (`read_pdf_page`, `read_media_file` with `#N`) through poppler's `pdftoppm`.
- **SQLite, read-only.** `sqlite_schema` and `sqlite_query` run `sqlite3 -readonly -safe` under a 256 MiB memory limit; one `SELECT`, `WITH`, `VALUES` or `EXPLAIN` statement, checked by a tokenizer before `sqlite3` starts; a database with a live `-wal` is read from a private copy.
- **Case-insensitive file systems.** The marker and trash names are compared regardless of case, and two paths that differ only in case are compared by the file they lead to, so a vault on exFAT, NTFS, a Windows or macOS folder mounted into Docker, or ext4 with casefold keeps its policies.
- **A path segment named like the marker is refused** in any position, so no tool can create a directory called `.vault-policy`.
- **Two transports in one process.** `everkeep serve`: MCP Streamable HTTP on `/mcp`, JSON responses. `everkeep` with no command: MCP on stdio, the same tools and policies.
- **Token.** Generated by the server on its first start (32 random bytes as 64 hex characters, file mode 0600) and shown once; `everkeep token` shows it again, `everkeep token --new` replaces it. Accepted as the secret path `/private_<token>/mcp` (for claude.ai custom connectors) or as `Authorization: Bearer <token>` on `/mcp`. A wrong path gets an empty 404, a wrong Bearer token 401, `/.well-known/*` 404. On a localhost bind, a `Host` or `Origin` that is not localhost gets 403; `allowed_hosts` names the public host of a tunnel or proxy on the same machine that is accepted like localhost.
- **Configuration** from flags, environment and a JSON file (`EVERKEEP_CONFIG` or `~/.config/everkeep/config.json`); `everkeep check-config` validates it and checks `pdfinfo`, `pdftoppm`, `sqlite3` and the case sensitivity of the vault. `everkeep.example.json` lists every key with its default.
- **Docker image** `ghcr.io/st412m/everkeep` for linux/amd64 and linux/arm64: Node 22 on Alpine with poppler and sqlite, runs as uid 1000, vault at `/vault`, state at `/data`. `compose.example.yaml` shows a complete setup.
- Optional one-line request log (`log_requests`), with the token masked.
- Refuses to start natively on Windows and macOS, pointing to Docker.
