# Internals

How Everkeep is put together: the process, the modules, tests and release tools, how a tool is added, and the traps worth knowing before changing the code. Read this before sending a patch.

## One process, two transports

```text
claude.ai / Claude apps                Claude Desktop / Claude Code
    ↓ HTTPS (tunnel or reverse proxy)      ↓ stdio
http.js   token check, Host/Origin     stdio.js   JSON-RPC lines on stdin/stdout
    ↓                                      ↓
server.js   JSON-RPC dispatch, the TOOLS array, callTool()
    ↓ every path through safepath.js
the vault
    ↑
policy-write.js   the only writer of .vault-policy
    ↑ everkeep policy (cli.js), the Vault policies page (policy-page.js, Home Assistant only)
```

`everkeep serve` starts the HTTP listener, the policy page (on the same port in mode `token`, on its own port in mode `ha-ingress`), and the trash auto-purge timer, all in one Node.js process. `everkeep` with no command does the same on stdio, without a token and without a page. `grep_files` runs `server.js` in a worker thread for each search.

Over HTTP the server speaks JSON-RPC on `POST /mcp` and answers with `Content-Type: application/json`, never an event stream. `GET` gets 405, an `Accept` header that is empty or lists none of `application/json`, `text/event-stream`, `application/*`, `*/*` gets 406 (parameters such as q-values and letter case are ignored). The server sends no notifications, and `tools/list` is static (`listChanged: false`).

Two protocol generations are served side by side, on HTTP and on stdio. A notification (a request without `id`) is never answered; over HTTP it gets 202.

- **2026-07-28.** No `initialize`: every request carries `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in `params._meta`, and every result carries `resultType: "complete"` and `io.modelcontextprotocol/serverInfo` in its own `_meta`. Methods: `server/discover`, `tools/list`, `tools/call`; `server/discover` and `tools/list` give `ttlMs: 0` and `cacheScope: "private"`. A missing version or capabilities gets `-32602`, a version other than `2026-07-28` gets `-32022` with the supported versions, any other method `-32601` (`ping`, `initialize` and the `resources`/`prompts` lists included). Over HTTP the request must carry `MCP-Protocol-Version` equal to the `_meta` version, `Mcp-Method` equal to `method`, and for `tools/call` `Mcp-Name` equal to `params.name` (plain or `=?base64?…?=`), each exactly once; otherwise 400 with `-32020`. Status: 200 for a result, 404 for `-32601`, 400 for every other error. One request per POST: a batch that holds a 2026-07-28 request gets 400 with `-32600`.
- **2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05.** `initialize` answers with the client's version if it is one of these, otherwise with `2025-11-25`. Other requests may carry an `MCP-Protocol-Version` header with one of these versions, or none. A request is served as 2026-07-28 when its `_meta` names a version, when it is `server/discover`, or when its header is anything but one of these versions (an `initialize` stays on this side whatever the header says).

A request body element that is not a JSON object gets `-32600`.

## Modules

| File | Responsibility |
|---|---|
| `src/cli.js` | the commands: `serve`, stdio, `token`, `check-config`, `policy` |
| `src/config.js` | flags, environment and config file; the state directory; writes nothing |
| `src/token.js` | where the token comes from, generation, the 0600 file, `--new` |
| `src/http.js` | the token check, Host/Origin on a local address, Streamable HTTP, the request log |
| `src/stdio.js` | the stdio transport |
| `src/server.js` | JSON-RPC dispatch, the `TOOLS` array, `callTool()`, `rev`, the grep worker |
| `src/safepath.js` | the vault boundary: `resolveSafe()` and the verified-path type every other module demands; `sameName()` and `samePath()` for letter case |
| `src/policy.js` | reading and merging `.vault-policy` markers, trash stamps, the policy line printed by the listing tools |
| `src/policy-write.js` | the only code that writes or removes markers |
| `src/policy-page.js` | the Vault policies page for the Home Assistant app |
| `src/retention.js` | the trash auto-purge sweep |
| `src/sqlite.js` | `sqlite_schema` and `sqlite_query`: open strategy, statement checks, memory-limit confirmation |
| `src/documents.js` | documents through doclines: detection, the cache, the extraction queue |
| `src/attachments.js` | `save_attachments`: the link check, the download, the type by content, file names |
| `src/uploads.js` | `create_upload_link`: the links, the upload page and the uploads it receives |
| `src/downloads.js` | `create_download_link`: the links, the download page, ranged file transfers and streamed ZIPs |
| `src/archive.js` | checks ZIP names, headers and contents, then stages unpacked files |
| `src/picture.js` | the reduced copy of a large JPEG or PNG for `read_media_file` |
| `src/version.js` | the version, from `package.json` |
| `scripts/toolchain-check.sh` | `build`: version guard, no canvas, smoke test of PDF, documents and SQLite; `smoke`: the smoke test alone (CI on macOS); `runtime`: version banner |
| `Dockerfile`, `compose.example.yaml` | the standalone image and a Compose setup |

The three direct dependencies have exact versions. `doclines` extracts document text, `yauzl` reads ZIP archives and `yazl` writes streamed ZIP archives. Everkeep calls `pdfinfo`, `pdftoppm` and `sqlite3` through `execFile` with an argument array.

The version has one source: `version` in `package.json`, read by `src/version.js` for `serverInfo`, the start line and `--version`.

### The vault boundary

The check that a path is inside the vault lives in one module, `safepath.js`, and it is the only place that can produce a path the rest of the server accepts. `policy.js`, `retention.js`, `sqlite.js` and `documents.js` accept only such a path and refuse anything else, before they touch the disk, with the code `UNVERIFIED_PATH`. That code is internal: it means one part of the server called another incorrectly. A client cannot produce it, because every tool resolves its path arguments first; in the log, it points to a bug. A path from outside the vault is a different, user-visible refusal, `PATH_OUTSIDE_VAULT`.

Moving *down* from a checked directory — the step every tree walk takes, one name at a time from a directory listing — needs no new check, because those walks do not follow symlinks. Moving *up* does: the check verifies the real path of the path itself, not of its ancestors, so the parent of a checked path is re-checked in full, and a destination reached through a symlink that leaves the vault and leads back in is refused. Every destination of a write, a directory creation or a rename is a path the check produced for that exact destination, including the name a file is given inside a trash directory.

### File transfers

`attachments.js` checks a download link (https, default port, no credentials or fragment, a host name, the allowed hosts unless the call is ChatGPT's) and downloads one file with a lookup that refuses non-public addresses, no redirects, a size limit and the call's deadline. The bytes are streamed into a temporary file in the incoming directory while their SHA-256 and first 64 bytes are taken. The first bytes give the type (PNG, JPEG, GIF, WebP, HEIC, PDF) and so the extension; `cleanName()` makes a safe file name of what the client passed.

`uploads.js` keeps upload links in memory under the SHA-256 of each link. It serves the page with `GET` and receives one file with `PUT` under `/upload/`. `http.js` routes link requests before the token check. The `PUT` body streams into the incoming directory the same way. `storeFile` in `server.js` rechecks policy and uses `COPYFILE_EXCL`. Identical bytes under an existing name count as already saved. Cleanup removes the incoming file and leaves any target that another writer may have placed there after a failed copy.

Both upload paths call `storeArchive` beside `storeFile` when opted in and the final `.zip` name and signature agree. Its process-wide queue covers staging, saving or rollback, and cleanup. [archive.js](../src/archive.js) checks the ZIP and extracts each selected file into a random temporary name. It prefers a valid Info-ZIP Unicode name, then valid UTF-8. Legacy names use CP866 for a Cyrillic `text_charset_fallback` and CP437 otherwise. `storeArchive` resolves the targets, checks policy, finds collisions or identical files and checks free space before writing. It creates directories one level at a time and copies with `COPYFILE_EXCL`. Rollback checks ownership and content before removing the files it created, and removes only its own empty directories. Busy temporary files can be left for the startup sweep even when the save succeeds.

[downloads.js](../src/downloads.js) keeps a selection and the metadata of each original file under the hash of the download link. `http.js` also routes `/download/` before the token check. The same `policyOutsideTrash` helper in `policy.js` serves downloads and archive storage. It checks each canonical path step against the trash before applying a marker there. The download checks each opened file against its saved metadata. File downloads allow one byte range with `ETag` and `If-Range`. The ZIP uses `yazl` in stored mode. It checks all files before sending the headers and streams one file at a time.

`picture.js` makes the reduced copy for `read_media_file`. It wraps the picture into a one-page PDF and renders that with `pdftoppm`, as `read_pdf_page` does. A JPEG, and a PNG without transparency, go in without being decoded; a PNG with transparency is decoded row by row and put on white first. The EXIF orientation of a JPEG becomes a page rotation. Any failure means the file is sent as it is.

Everkeep creates `<state_dir>/incoming` with mode 0700 when `save_attachments` or `upload_links` is on. At startup it removes its own temporary files that are at least 10 minutes old. Younger ones may belong to another process sharing the state directory.

## Adding a tool

1. Add an entry to the `TOOLS` array in `server.js`: `name`, `meta(title, h)` with the title and the four annotation hints, a short `description`, and `inputSchema`. Everything in `TOOLS` is sent to the client with `tools/list` in every session, so keep descriptions short, and say in one clause when to use a neighbouring tool instead.
2. Add a `case` to `callTool()`. Pass every path argument through `resolveSafe()` first, and hand the result to `fs` as `.path` at the call itself — a bare string will be refused by the modules behind it. For anything that writes, call `guardWrite()` and, for an existing target, `guardOverwrite()`; if the destination is built rather than resolved, resolve it before writing.
3. Return an array of MCP content blocks (`{ type: 'text', text }`, `image` or `audio`). Throw to report an error; the dispatcher turns it into `isError: true`.
4. Document it in the README's Tools list and in [tools.md](tools.md), add a test and a changelog entry.

## Tests and tools

| | |
|---|---|
| `test/*.test.js` | tests on `node:test`: `node --test "test/*.test.js"` (the quoted glob; the directory form does not work on Node 22). Tests that need something a platform lacks are skipped with the reason: the Windows-only cases on Linux and macOS, POSIX permission modes on Windows, symlinks on Windows without Developer Mode |
| `EVERKEEP_TEST_CI_MOUNT` | a directory on a file system that ignores letter case; with it set, `test/casefold.test.js` runs its cases there |
| `tools/check-doc-examples.mjs` | checks the examples in the documentation against the source; with a second argument, also the Home Assistant app repository |
| `tools/scan-secrets.mjs` | scans the repository for private addresses, MACs, tokens, personal paths and e-mail addresses |
| `tools/check-release.mjs` | one version in `package.json`, `CHANGELOG.md`, the `Dockerfile` pin, `server.json`, `compose.example.yaml` and `manifest.json`; `server.json` limits; the manifest's tools = `TOOLS`; `icon.png` 512×512 |
| `tools/check-upstream.mjs` | network checks before a version-tagged image build, also runnable by hand. Stops for audit findings in the lock file or a fresh resolution, an available newer Docker tag in the pinned Node major, or a failed check. Reports newer npm dependencies, newer dated MCP releases and lock tree differences as warnings |
| `tools/pack-mcpb.mjs` | builds the Claude Desktop extension `everkeep-<version>.mcpb` from an `npm pack` tarball: `manifest.json` and `icon.png` added, dependencies without optional ones (no `@napi-rs`), a start check, then validate and pack with the mcpb CLI (its version pinned in the script) |
| `.github/workflows/ci.yml` | on every push: `node --check`, the tests on Linux, Windows and macOS (Node 22, 24 and 26 — the current LTS, which winget and Homebrew install; Windows and macOS on Node 22 and 26 and macOS on Intel only in `st412m/everkeep`; on macOS also sqlite and poppler from Homebrew and `toolchain-check.sh smoke`), the three tools, `manifest.json` validated with the mcpb CLI, the contents of `npm pack` |
| `.github/workflows/image.yml` | on a `v*` tag, checks release consistency and runs the upstream gate before building the image for amd64 and arm64 from npm and pushing it to `ghcr.io/st412m/everkeep` |
| `.github/workflows/mcpb.yml` | on a published GitHub release: builds `everkeep-<version>.mcpb` with `tools/pack-mcpb.mjs` and attaches it to the release |

Run the upstream gate by hand with `node tools/check-upstream.mjs`. It resolves a fresh dependency tree in a temporary directory, audits it alongside the repository lock file and compares package versions. The gate sends `GITHUB_TOKEN` only to `api.github.com` when set. The offline release consistency check also runs in push CI.

Give tests that assert on logs their own server and log, and wait for the expected event. Otherwise a late line from an earlier request can land in the next test. Use `agent: false` for one-shot `http.request` calls and `Connection: close` for Fetch. Slow synchronous file writes can keep the test process busy while an idle socket times out. Use a mocked clock for expiry and events for transfer progress, since short waits depend on the machine.

## Traps

### Toolchain pinning

Alpine packages cannot be pinned to an exact `-rN` release: old releases are removed from the branch, and a pin breaks installation for everyone. So packages float within the Alpine branch, and `toolchain-check.sh build` fails the build when Node.js is older than `MIN_NODE_MAJOR`.`MIN_NODE_MINOR`, when the major version of poppler or sqlite3 differs from `EXPECT_POPPLER_MAJOR` or `EXPECT_SQLITE_MAJOR`, when `@napi-rs/canvas` is installed, or when the smoke test fails. The smoke test renders a generated PDF with the same flags the server uses, extracts it and an RTF string with doclines, runs `sqlite3` with the same command line as `sqlite.js`, checks the `hard_heap_limit` echo, and verifies that `-safe` blocks `ATTACH`. After a base-image change, run `read_pdf_text`, `read_pdf_page` and `sqlite_query` by hand, then update the values. The script runs through `sh`: a tarball packed on Windows loses the exec bit.

### No canvas

pdfjs, inside doclines, has an optional native dependency `@napi-rs/canvas` that crashes CPUs without AVX. Everkeep does not need it. Install with `--omit=optional`; `npm install -g` ignores that flag, which is why the images install into `/opt/everkeep` and link the command.

### The grep worker thread

`grep_files` runs `server.js` in a worker thread (`workerData.grepWorker`), which is terminated after 10 seconds. Node cannot interrupt a running regex on the main thread; `worker.terminate()` stops it. Not a child process: Claude Desktop's built-in Node refuses to spawn its own executable. The worker's stdout and stderr are not piped to the process's own, which carries the protocol in stdio mode. Documents are searched by a second worker in the extracted text read from the cache.

### Markers are written in one place

Only `policy-write.js` writes `.vault-policy`, and only `cli.js` and `policy-page.js` load it. `server.js` has no reference to it, a test checks that, and its tools refuse any path with a segment named `.vault-policy`. Keep it that way.

### Letter case

Reserved names (`.vault-policy`, `.vault-trash`, a zone's trash name) are compared with `sameName()`, case-insensitively, on every file system. Two paths are compared with `samePath()`: equal strings are the same path, strings that differ even ignoring case are not, and strings equal only ignoring case are compared by device and inode. Never compare paths with `===` where a trash or a marker is involved.

### English only

Comments, log messages and build messages are in English. Keep new ones in English.
