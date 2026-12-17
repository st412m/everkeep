# Files from the chat

How a file you have in a chat gets into your vault: a document you attached in ChatGPT, a photo on your phone, a file an agent made. Read this to turn the two features on, to learn what to say in the chat, and when something does not arrive.

## What it gives

Two ways, both off until you turn them on:

- **`save_attachments`**: you attach a file in ChatGPT and say "save it to the vault". ChatGPT passes the file to Everkeep, and Everkeep saves it byte for byte.
- **`upload_links`**: the assistant makes a link to an upload page for one folder of the vault. You open it on a phone or a computer and choose files; an agent that can run commands sends files to the same link with `curl`. A link works for 15 minutes and takes up to 20 files.

What to use:

| Where the file is | Use | Does the original arrive? |
|---|---|---|
| ChatGPT: a PDF, Word or Excel file, a ZIP, a file ChatGPT made | `save_attachments` | yes |
| ChatGPT: a photo or a PNG picture | `save_attachments` | no, most arrive as a compressed WebP copy; a small JPEG may arrive unchanged |
| ChatGPT: a photo you want as it is | the upload page, or `save_attachments` with the extension changed to `.bin` or in a ZIP | yes |
| Claude (claude.ai, the Claude apps): any file | the upload page | yes |
| A phone or a computer | the upload page (ask for the link in a chat) | yes |
| An agent with a shell (Claude Code, Codex) | an upload link with `curl` | yes |
| A file attached in a Claude chat with code execution | an upload link with `curl` | yes for documents and small pictures; a large photo arrives reduced |

Tested with ChatGPT Plus on the web on Windows and in the Android app, and with Claude, on 2026-12-17. Not tested: the ChatGPT desktop app, and clients on macOS, Linux and iOS.

## Turn it on

In the [config file](configuration.md#keys):

```json
{
  "vault": "/home/me/notes",
  "save_attachments": true,
  "upload_links": true
}
```

In Docker, with environment variables. They are set when the container is made, so remove the old container first; your notes and the token stay, in the folder and in the volume:

```sh
docker rm -f everkeep
docker run -d --name everkeep --restart unless-stopped -p 127.0.0.1:3100:3100 -e EVERKEEP_SAVE_ATTACHMENTS=true -e EVERKEEP_UPLOAD_LINKS=true -v "$HOME/everkeep-notes:/vault" -v everkeep-data:/data ghcr.io/st412m/everkeep:1.4.0
```

In the Home Assistant app (version 3.4.0 or later): the options `save_attachments` and `upload_links` on its Configuration tab.

After a change in the config file or the app options, restart Everkeep. Its start lines then say what is on:

```text
everkeep: save_attachments: on (env EVERKEEP_SAVE_ATTACHMENTS), max_attachment_bytes 104857600, extra hosts none
everkeep: upload_links: on (env EVERKEEP_UPLOAD_LINKS), public address from the request
```

The upload page needs Everkeep over HTTP: `everkeep serve`, Docker or the Home Assistant app. On stdio there is no page, and `create_upload_link` is not offered.

A client keeps the tool list it fetched before. In ChatGPT, refresh the tools of the Everkeep plugin, or remove the plugin and add it again. Claude reads the list again in a new chat.

## Saving from ChatGPT

Attach the file and say what you want, for example "save this to the vault, garden project". ChatGPT finds the plugin and the folder by itself; you do not need to name the plugin with @.

ChatGPT asks for your permission before it saves. There is no hurry: ChatGPT makes the download link for the file only after you approve. Approving after 7 minutes, and saving 40 minutes after attaching, both worked in the tests.

Where files go: into the subfolder `files` of the project the chat is about, for example projects/garden/files. If the project is unclear, the assistant asks. Your vault's own instructions come first: if `CLAUDE.md` or `AGENTS.md` names another place for files, that place is used.

The answer has one line per file:

```text
Saved: /vault/projects/garden/files/plan.pdf · 48213 bytes · rev 3f9a1c07
```

The same file saved again gives `Already saved:`. Nothing is ever overwritten: if the name is taken by a different file, that file is not saved, and the assistant can save it under another name.

Pictures. ChatGPT compresses most photos and PNG pictures before it passes them on. They arrive as WebP, and the saved name ends in `.webp` even when the attached name ended in `.jpg`. The answer then has a line about it. With both features on, ChatGPT asks once: save the copy as it is, or open an upload page for the original. With only `save_attachments` on, change the extension of the photo to `.bin` before attaching it, or put it in a ZIP: it then arrives unchanged, and Everkeep gives it back the right extension by its content.

## Let ChatGPT offer it itself

By default ChatGPT saves when you ask. To have it offer saving for work files, add this to its personal instructions:

> I have a vault for notes and projects, connected as a plugin. When I attach a file that belongs to work or a project and do not say whether to keep it, answer first, then ask once at the end whether to save it to the vault, and name the folder. Take the folder from the vault's structure. Do not ask about one-off files, such as a screenshot of an error. Never save without my consent.

Without this text ChatGPT did not offer it in the tests, unless the plugin was named with @. For a screenshot it did not offer, as intended.

To read a file back, say "in the vault": "look at the photo in the garden project" made ChatGPT search its own Projects instead.

## The upload page

Ask in the chat: "open the upload page for the garden project". The assistant answers with a link. Open it on any device that can reach your Everkeep.

The page shows the folder, the time left and how many files it still takes. Choose files or drop them on it; each one shows its progress and then "saved as" with the name. A link works for 15 minutes and takes 20 files; a file still being sent when the time runs out is finished.

If a name is taken by another file, the page sends the file again as "name (2).ext", then "name (3).ext", and so on. A file that is already there with the same content is not saved twice.

The chat does not see the upload. When you are done, go back and say so; the assistant then looks into the folder.

Photos arrive as they are, not compressed as in a chat. A photo sent from a computer arrives byte for byte, with the place where it was taken if the camera recorded it. From an Android phone the picture is the same, but Android may blank the place before the browser gets the file.

## Agents

An agent that can run commands sends a file to the link with `curl`:

```sh
curl -T report.pdf '<link>/'
```

The assistant's answer with the link shows this line. `curl` then prints a short JSON answer with the path the file got.

A Claude chat with code execution can do the same once your host is allowed: add it under Settings, Capabilities, the list of allowed sites. On a paid personal plan you do this yourself; on a Team or Enterprise plan an owner of the organization does it.

The Claude app reduces a large photo before the agent gets it: in our test a 3000x4000 photo arrived as 1932x2576, without EXIF. For the original, open the upload page yourself. Small pictures, PDF and DOCX files arrived unchanged.

`curl` on Windows sends a file name with letters outside English in the system's own charset, and the server refuses it. Put a plain name at the end of the link instead:

```sh
curl -T отчёт.pdf '<link>/report.pdf'
```

## The public address

A link starts with the first of these:

1. `upload_public_url` in the config file, such as `https://notes.example.com`;
2. `oauth.public_url` without its `/mcp`, when OAuth is on;
3. the address the assistant's own request came to.

The third works when the request carries your public address, as it does through most tunnels and proxies. Set `upload_public_url` when the link you get starts with `http://localhost`, an IP address or another name that only works at home: for example, when a tunnel passes a local name to Everkeep, or when your proxy serves Everkeep under a path. `check-config` and the start line show which address is in use.

A proxy or tunnel that passes only chosen paths, such as `/mcp`, must also pass `/upload/` and everything below it; otherwise the page does not open from outside. Under a path prefix it is the prefix followed by `/upload/`. Tailscale Funnel and a Cloudflare Quick Tunnel pass every path; see [remote access](remote-access.md#your-own-reverse-proxy).

## What does not work

- The Claude Desktop extension and other clients on stdio have no upload page.
- A file in the vault is never replaced. To change a saved file, save the new one under another name.
- Archives are saved as they are, not unpacked.
- Files attached in a Claude chat cannot go through `save_attachments`: Claude does not pass them to tools. Use the upload page.
- A HEIC photo (iPhone) is saved, but `read_media_file` does not show that format.
- A proxy or tunnel in front of Everkeep may have its own limit on the size of one request. Cloudflare, for example, takes at most 100 MB on its Free and Pro plans ([error 413](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/)). A larger file then fails before it reaches Everkeep.

## Problems

- **`host … is not allowed (add it to attachment_hosts if you trust it)`**: the file link comes from a host Everkeep does not know, and the call did not come from ChatGPT. Add the host to `attachment_hosts` only if you trust it.
- **`the link has expired or was refused (403) - attach the file again`**: the file link from the chat no longer works. Attach the file again.
- **`… already exists with other content - nothing was overwritten`**: a different file has that name. Ask the assistant to save under another name. On the upload page this is handled for you.
- **`… is read-only by policy`**: the folder does not take new files. Choose another folder, or change its policy, see [write policies](policies.md).
- **`larger than … bytes`**: the file is over `max_attachment_bytes`, 100 MB (104857600 bytes) by default. Raise the limit in the config file.
- **`this link has taken its 20 files - ask for a new link`**, or the page says the link has expired: ask the assistant for a new link.
- **The tool is not in the list**: the feature is off (look at the start line), or the client still has the old list: refresh it, see [Turn it on](#turn-it-on). `create_upload_link` is never offered on stdio.
- **The link opens an error page outside your home network**: it starts with a local address, so set `upload_public_url`; or your proxy does not pass `/upload/`. See [The public address](#the-public-address).
- **`Refused - the request carries no usable Host header to build the link from; set upload_public_url. No link was made.`**: set `upload_public_url`.

How the downloads and the links are protected: [security](security.md#files-from-the-chat).
