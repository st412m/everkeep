# Tools

Every tool the server offers, with its parameters and what it returns. Look here when you need an exact parameter name, a default, or the difference between two similar tools. The grouping matches the README.

There are 20 tools, and 3 more when turned on in the configuration. See `save_attachments`, `create_upload_link` and `create_download_link` under [File transfers](#file-transfers-off-by-default).

All paths are absolute paths inside the vault. A path outside the vault is refused with the code `PATH_OUTSIDE_VAULT`, and nothing is read or written. That covers a path that simply points elsewhere, one that climbs out with `..`, one that reaches a sibling directory whose name merely starts with the vault's own, and one that resolves out through a symlink — including the case where the symlink leads back inside, which is checked at the destination of every write. On Windows, names that Windows would read as something else are refused with `PATH_WINDOWS_NAME`, see [troubleshooting](troubleshooting.md#a-path-is-refused). An error comes back as a normal tool result with `isError: true` and text starting with `Error: `.

Every tool has a title and MCP annotations. `write_file`, `edit_file`, `move_file`, `copy_file` and `trash_file` are marked destructive. `create_directory`, `save_attachments`, `create_upload_link` and `create_download_link` have both the read-only and destructive hints set to false. The remaining tools are marked read-only. The two link tools are marked non-idempotent, and `save_attachments` and `create_download_link` are marked open-world. A client can use these marks to decide whether to ask for confirmation before running a tool.

## Reading

### `read_text_file`

| Parameter | Type | |
|---|---|---|
| `path` | string | required |
| `head` | number | first N lines |
| `tail` | number | last N lines |
| `offset` | number | first line of a range, 1-based |
| `limit` | number | number of lines from `offset` |
| `extract` | boolean | HTML, RTF, EML and FB2: their text instead of the raw file |

For a text file, without parameters it returns the file's bare contents. `head` and `tail` return N lines from an edge. `offset`/`limit` is the only form that changes the response shape: it prepends a header with the file's `rev` and line count, which `edit_file` needs for line edits:

```text
/vault/wiki/notes.md · rev 3f9a1c07 · lines 40-54 of 212
```

`offset` past the end of the file is an error; `limit` past the end is clipped.

Plain text that is not valid UTF-8 is read in the charset named by `text_charset_fallback` (`windows-1251` by default, see [configuration](configuration.md#keys)), whole, with `head`/`tail` or as a range. With `offset`/`limit` the header says so:

```text
/vault/notes/old.txt · rev 26ca2aa6 · lines 1-2 of 3 · charset windows-1251 (not valid UTF-8)
```

A document (PDF, Word, Excel, PowerPoint, OpenDocument, EPUB, MSG, text in UTF-16) comes back as numbered lines, with page, sheet or slide markers on lines of their own, and a header without `rev`:

```text
/vault/docs/text.docx · Word document (.docx) · lines 1-2 of 11
1| Fixture: cheap-eyes formats
2| Bid security: 1 000 000 PKR. Deadline: 2026-02-17 11:00.
```

`head`, `tail` and `offset`/`limit` count these lines. Without them, a long document returns its first 100 KB of text and says to use `offset`/`limit` for the rest. HTML, RTF, EML and FB2 are text on disk and read raw, as a text file; `extract: true` gives their text as a document. Images, archives and other binary files are refused with the reason. Details: [documents](documents.md).

### `read_multiple_files`

`paths` (array of strings). Returns each file whole, under a `=== <path> ===` header; documents as numbered lines, as `read_text_file`. Plain text that is not valid UTF-8 is read in `text_charset_fallback`, and its header names the charset:

```text
=== /vault/notes/old.txt (windows-1251, not valid UTF-8) ===
```

A file that fails gets an `ERROR:` line instead of stopping the batch. Files inside a trash directory are skipped. There is no size cap, so read large files one at a time.

### `read_media_file`

`path`. Images (`.jpg`, `.jpeg`, `.png`, `.gif`, `.webp`, `.bmp`, `.svg`) and audio (`.mp3`, `.wav`, `.ogg`, `.flac`) come back base64-encoded with their MIME type. A PDF is refused with a pointer to `read_pdf_page` (one page as an image) and `read_pdf_text`.

A JPEG or PNG over 1.5 MB, recognised by its content, not its extension, comes back as a reduced copy: a JPEG at most 2000 px on the long side (1400 px if that copy is still over 1.5 MB), never enlarged, followed by a line such as

```text
Reduced copy: 2000x1500 of 4032x3024, the file is 4718592 bytes. The file in the vault is unchanged.
```

Some clients cannot show a large picture at all: in the tests ChatGPT showed JPEGs up to 2.8 MB and failed at 4.1 MB. The copy is made with poppler's `pdftoppm`; without poppler, or when the picture cannot be reduced, the file is sent as it is. Other formats, such as HEIC, are not shown.

### `read_pdf_text`

| Parameter | Type | |
|---|---|---|
| `path` | string | required, must end in `.pdf` |
| `first_page` | number | default 1 |
| `last_page` | number | default: last page |

Returns the text of the pages as numbered lines with `--- page N ---` markers; the numbers are the same as `read_text_file` gives for the same file:

```text
/vault/docs/text.pdf · PDF document (.pdf) · pages 1-1 of 1 · lines 1-11 of 11
--- page 1 ---
1| Fixture: cheap-eyes formats
```

A scanned PDF has no text layer; the answer says so and names `read_pdf_page` with the page range. Prefer this tool to page images: it is far smaller.

### `read_pdf_page`

`path`, `page` (both required). Renders one page as JPEG, 1400 px on the long side, preceded by `Page N of M`. Use it when layout or graphics matter, or for scans.

## Searching

### `grep_files`

| Parameter | Type | Default | |
|---|---|---|---|
| `path` | string | | required; file or directory, searched recursively |
| `pattern` | string | | required; JavaScript regex |
| `ignore_case` | boolean | `false` | |
| `include` | string | | filename glob, comma-separated: `"*.md,*.yaml"` |
| `exclude` | string | | glob of file or directory names to skip |
| `context` | number | 0 | lines around each match, 0–20 |
| `max_results` | number | 50 | 1–1000 |
| `max_line_length` | number | 200 | 40–4000; long lines are clipped around the match |
| `documents` | boolean | `true` | `false` skips documents |

Returns, per file, a header line with path, `rev` and line count, then the matching lines. Documents are searched in their extracted text and come after the text files, with a header without `rev` and the place of each match:

```text
/vault/docs/text.pdf · PDF document (.pdf) · 11 lines
  L8 (p.1): Temperature −40 105
```

Plain text that is not valid UTF-8 is searched in `text_charset_fallback`, and its header names the charset:

```text
/vault/notes/old.txt · rev 26ca2aa6 · 3 lines · charset windows-1251 (not valid UTF-8)
  2: Купить хлеб
```

The footer counts matches, files and scanned bytes. The output format and the full workflow are in [search-and-edit.md](search-and-edit.md); documents in [documents.md](documents.md#searching-documents).

Skipped: symlinks, binary files (a NUL byte in the first 4 KB) that are not documents, files over max_scan_bytes (1 GiB by default), `.git`, `node_modules`, `.svn`, `.hg`, and trash directories. The answer stops at `max_results` or at about 60 KB, whichever comes first, and then ends with a `⚠ TRUNCATED` line. The search runs in a worker thread that is stopped after 10 seconds.

### `search_files`

`path`, `pattern` (required), `excludePatterns` (array of strings). Finds files and directories whose name or full path contains `pattern` as a plain substring, recursively. Entries whose name contains any of `excludePatterns` are skipped, and so are trash directories. For file contents use `grep_files`.

## Writing

### `write_file`

`path`, `content` (required), `rev`. Creates or overwrites a file, creating parent directories as needed. Returns `Written:` or `Overwritten:` with the new `rev`. In a zone with `overwrite: "rev"`, overwriting an existing file requires its current `rev`; creating a new file does not. In an `overwrite: "never"` zone an existing file cannot be overwritten. An existing document (PDF, Word…) is not overwritten.

A new file is written in UTF-8. An existing file that is not valid UTF-8 is overwritten in `text_charset_fallback`, and the reply says so:

```text
Overwritten: /vault/notes/old.txt · rev 6a638e8c · charset windows-1251 (not valid UTF-8)
```

A character that charset cannot store refuses the whole write, as in `edit_file` below.

### `edit_file`

| Parameter | Type | |
|---|---|---|
| `path` | string | required |
| `edits` | array | required; objects with `newText` and either `oldText` or `startLine`/`endLine` |
| `rev` | string | required for line edits |
| `dryRun` | boolean | show what would change, write nothing |

Two edit shapes, not mixed in one call:

- `{oldText, newText}` replaces the first literal occurrence of `oldText`. Fails if `oldText` is not found.
- `{startLine, endLine, newText}` replaces lines `startLine`–`endLine` inclusive. Omitting `endLine` inserts before `startLine`; `startLine` = line count + 1 appends. Requires `rev`.

The reply carries the new `rev`. The semantics of line edits are in [search-and-edit.md](search-and-edit.md). In a zone with `overwrite: "rev"` every edit needs `rev`, including `oldText` edits; in an `overwrite: "never"` zone editing is refused. Documents are not edited.

A file read in `text_charset_fallback` is written back in that charset. A character the charset cannot store refuses the whole edit:

```text
Error: Refused - /vault/notes/old.txt is windows-1251 text (not valid UTF-8), and windows-1251 has no "✓" (U+2713). Nothing was written.
```

A file that starts as valid UTF-8 and has bytes that are not valid UTF-8 further on is refused, as an edit would destroy those bytes; so is a file that is not valid UTF-8 and looks binary (a NUL byte near the start).

### `create_directory`

`path`. Creates the directory and any missing parents.

### `move_file`

`source`, `destination` (required), `rev`. Moves or renames a file or directory. Taking a file out of a zone with `overwrite: "rev"` requires its current `rev`; a directory cannot be taken out of a zone whose `overwrite` is not `free`. Moving into a trash directory by hand is refused: use `trash_file`. Moving a file out of the trash restores it.

### `copy_file`

`source`, `destination` (required), `rev`. Copies a file to a new path; the source stays. The destination follows the rules of `write_file`: missing parents are created, an existing file is overwritten only where the zone allows it (with its current `rev` under `overwrite: "rev"`, never under `overwrite: "never"`), a read-only zone, a trash directory, a marker name and an existing document are refused. Directories are not copied. Returns the `rev` of the copy.

### `trash_file`

`path` (required), `rev`. Moves a file into the trash of its zone, keeping its path relative to the directory that owns the trash and adding an arrival timestamp to the name. Fails if the zone has no trash configured, or if the path is a directory: a directory is not discarded as a unit, its files are trashed one by one. In a zone with `overwrite: "rev"` the current `rev` is required. See [policies.md](policies.md#trash).

## Listing

`list_directory`, `list_directory_with_sizes` and `directory_tree` start their output with the policy in force for that directory and where it comes from, for example:

```text
Policy: none - unrestricted (no .vault-policy marker above this directory).
```

### `list_directory`

`path`. One line per entry, prefixed `[DIR]` or `[FILE]`.

### `list_directory_with_sizes`

`path` (required), `sortBy` (`name` or `size`, default `name`). Like `list_directory`, with file sizes in KB and a total.

### `directory_tree`

`path`. Indented tree, two levels below `path`. Trash directories are omitted and counted in a footer.

### `get_file_info`

`path`. JSON with `path`, `size`, `isFile`, `isDirectory`, `created`, `modified`; for a file also `format` (the detected type, such as `"Word document (.docx)"` or `"plain text"`), and for text files up to max_scan_bytes (1 GiB by default) `lines` and `rev`, plus `charset` when the file is not valid UTF-8 and is read in `text_charset_fallback`.

### `list_allowed_directories`

No parameters. Returns the vault root.

## SQLite

### `sqlite_schema`

| Parameter | Type | Default | |
|---|---|---|---|
| `path` | string | | required |
| `counts` | boolean | `false` | add `COUNT(*)` per table |
| `counts_timeout_ms` | number | 60000 | per-table budget, max 600000 |

### `sqlite_query`

| Parameter | Type | Default | |
|---|---|---|---|
| `path` | string | | required |
| `sql` | string | | required; one statement |
| `limit` | number | 100 | max 1000 |
| `timeout_ms` | number | 5000 | max 30000 |

Response fields, refusal codes and the handling of WAL databases are in [sqlite.md](sqlite.md).

## File transfers (off by default)

Turn on each tool through its setting in the [configuration](configuration.md#keys). Use `save_attachments` and `upload_links` to bring files into the vault, and `download_links` to get originals back out. See [Files between the chat and the vault](files-from-chat.md) for what to say in a chat.

Attachments and uploads share the same checks for the folder and the same rules for ordinary saves. The folder must be inside the vault, in a zone that takes new files, outside the trash. Everkeep can create a missing folder below an existing directory when it saves the first file. The extension follows the content for PNG, JPEG, GIF, WebP, HEIC and PDF. A missing extension is added and one of another of these types or `.bin` is replaced. Identical bytes under an existing name count as already saved. Other bytes are refused in any policy. A file name loses control characters, gets `_` in place of characters Windows cannot keep in a name, and is cut to 200 bytes. A name Windows reserves, such as CON, gets `_` in front.

### `save_attachments` (off by default)

| Parameter | Type | |
|---|---|---|
| `files` | array | required; 1–20 attached files, each with `download_url` and `file_id`, optionally `mime_type` and `file_name`; ChatGPT fills them in |
| `directory` | string | required; the folder in the vault |
| `names` | array of strings | file names in the order of `files`; `""` keeps the file's own name |
| `unpack` | boolean | optional, default `false`. With `true`, unpack files whose final name ends in `.zip` and whose contents are ZIP |

Offered over HTTP and on stdio, except in the Claude Desktop extension. Each file is downloaded and normally saved byte for byte. A file without a name in `names` or its own `file_name` is called `attachment-` with the time in UTC. Downloads and ZIP staging for one call share a 4-minute deadline. A write to the vault that has begun can finish after the deadline. Each file received may be up to `max_attachment_bytes`. See [security](security.md#files-from-the-chat) for the download rules.

One line per file:

```text
Saved: /vault/projects/garden/files/photo.webp · 182044 bytes · rev 9c0d4e21 · renamed from photo.jpg
Already saved: /vault/projects/garden/files/plan.pdf · rev 3f9a1c07
Not saved: notes.pdf - the link has expired or was refused (403) - attach the file again
```

`rev` is that of the saved file. When a file that is not saved is among them, the result is marked as an error; the other files are still saved. A saved WebP adds a line that ChatGPT may have compressed the picture, with the way to the original: an upload page when `create_upload_link` is offered, otherwise the `.bin` extension or a ZIP.

With `unpack: true`, `photos.zip` can become a `photos` folder. The result lists up to 30 paths and their revs. If any entries were identical to files already in the vault, the answer gives their count. A refusal names the archive and the reason. For example, an archive with one identical file and one new file can return this result.

```text
Unpacked: /vault/projects/garden/files/photos - 2 files, 9 bytes
  /vault/projects/garden/files/photos/a.txt - rev 8ed3f6ad
  /vault/projects/garden/files/photos/b.txt - rev f44e64e7
Already there: 1
```

```text
Not unpacked: photos.zip - /vault/projects/garden/files/photos/a.txt: the path is taken. Nothing from the archive was saved. It can be saved as it is without unpack.
```

A disk fault during writing can leave paths that are listed after `Left in the vault:`. See [Archives](files-from-chat.md#archives) for limits and how to ask for unpacking.

A refusal before any download ends with `Nothing was downloaded.`: no files, more than 20, `names` longer than `files`, or a folder that cannot take files:

```text
Error: Refused - a part of the path /vault/notes.md/files is a file, so the folder cannot be created. Nothing was downloaded.
```

### `create_upload_link` (off by default)

`directory` (required): the folder in the vault. Offered only over HTTP. Makes a link to an upload page for that folder, valid for 15 minutes and for up to 20 saved files. The folder is checked as for `save_attachments`, and nothing is created yet. The answer:

```text
Upload link for /vault/projects/garden/files, valid until 2026-12-17 10:30:00 UTC, up to 20 files:
https://notes.example.com/upload/<64 hex characters>
To send a file from a shell: curl -T FILE 'https://notes.example.com/upload/<64 hex characters>/'
To unpack an archive, select Unpack ZIP files on the page or run: curl -T photos.zip 'https://notes.example.com/upload/<64 hex characters>/photos.zip?unpack=1'
The chat does not see the upload: tell the user to come back and say when it is done, then check the folder with list_directory_with_sizes.
```

The link needs no token. `GET` on it serves the page; `PUT` on the link followed by `/` and a file name sends the raw bytes of one file. The name is percent-encoded UTF-8. A `PUT` is answered with JSON, the path relative to the vault:

```json
{"ok":true,"status":"saved","path":"projects/garden/files/plan.pdf","size":48213,"rev":"3f9a1c07"}
```

`status` is `"saved"` or `"already saved"`, and a `note` says when the extension was changed. Refusals carry `ok: false` and an `error`: 400 for a file name that cannot be used, 403 when the vault refuses the folder or the link has taken its files, 409 when another file has the name, 413 over `max_attachment_bytes`, 415 for a compressed body, 500 when the file could not be written. A wrong or expired link gets an empty 404. Where the link's address comes from: [The public address](files-from-chat.md#the-public-address).

With `?unpack=1`, a `.zip` with ZIP contents is unpacked. It takes one of the link's slots, even if all its files are already there. A `.zip` without ZIP contents gets a normal save response with a note. The unpacked response gives the folder, the number of files, the identical files already there, the macOS files left out and the total unpacked size in bytes.

```json
{"ok":true,"status":"unpacked","path":"projects/garden/files/photos","files":2,"already":1,"left":0,"size":9}
```

An unpacking refusal carries `ok: false`, `error`, `entry` and `reason`. The entry can be null. 409 means a path is taken, 422 means the ZIP itself was refused, 403 means the vault refused the destination, and 500 means a disk fault or incomplete rollback. The upload page tries the next numbered name on 409.

### `create_download_link` (off by default)

`paths` (required) is an array of 1–100 absolute file or folder paths in the vault. Offered only over HTTP. Folders are taken recursively, with up to 2000 selected files per link. The link lasts up to 60 minutes and can be used repeatedly while it is live. It needs no token.

The answer gives the expiry time and any entries left out. It gives a direct link for one file. For several it gives the page, the ZIP and direct links for up to 20 files. For example:

```text
Download link for 1 file (9 bytes), valid until 2026-12-22 13:15:00 UTC.
https://notes.example.com/download/<64 hex characters>/1/plan.txt
To work with a file, fetch the link with curl or Python. Do not use a browser to fetch it. To look at a picture, use read_media_file. Give the user the link.
```

`GET` or `HEAD` on the base link opens the download page or gives its headers. The `/<n>/<name>` route serves the numbered file, and `/all.zip` serves the ZIP. A file supports one byte range on `GET`, with status 206 and support for `If-Range`. A changed file is refused with 409 before the transfer starts. If Everkeep detects a change during the transfer, it breaks off the response. A wrong or expired link gets an empty 404. Use `read_text_file` or `read_media_file` when the chat needs the contents rather than the original file.

## Close pairs

| | |
|---|---|
| `grep_files` / `search_files` | contents by regex / names by substring |
| `read_text_file` / `read_multiple_files` | one file, optionally a range with `rev` / several whole files, no `rev` |
| `read_pdf_text` / `read_pdf_page` / `read_media_file` | numbered text / one page as JPEG / images and audio |
| `write_file` / `edit_file` | whole content / part of a file |
| `move_file` / `copy_file` / `trash_file` | relocate or restore / duplicate, the source stays / discard into the zone's trash |
| `list_directory` / `directory_tree` | one level / two levels |
| `create_upload_link` / `create_download_link` | add files to one vault folder / fetch selected original vault files |
