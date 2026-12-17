# Installation

The ways to run Everkeep: the published Docker image, Node.js on Linux, macOS and Windows, the Home Assistant app, and how to connect Claude Desktop, Claude Code, Cursor and other clients. Read this when installing, or when moving from one setup to another.

- [Docker](#docker)
- [Without Docker](#without-docker)
- [Home Assistant](#home-assistant)
- [Claude Desktop](#claude-desktop)
- [Claude Code](#claude-code)
- [Other clients](#other-clients)
- [Checking the setup](#checking-the-setup)

## Docker

The image `ghcr.io/st412m/everkeep` is published for linux/amd64 and linux/arm64. It holds Node 22 on Alpine, poppler and sqlite, and Everkeep installed from npm; it is about 340 MB. It runs `everkeep serve --host 0.0.0.0 --port 3100` as the user `node` (user id 1000), with:

- the vault at `/vault` — bind-mount your notes folder there;
- the state directory at `/data` — a volume that keeps the token and the document cache across updates.

The commands for Windows, macOS and Linux are in the README's [Quick start](../README.md#quick-start); how to get your files into the folder is in [putting your files in](your-files.md), and saving files from a chat in [files from the chat](files-from-chat.md). With Docker Compose, copy [compose.example.yaml](../compose.example.yaml) to `compose.yaml`, change `/srv/notes` to your folder, then:

```sh
docker compose up -d
docker compose exec everkeep everkeep token
```

### Who owns the folder

Everkeep writes into the vault as user id 1000. With Docker Desktop on Windows and macOS this does not matter: the shared folder is writable. On Linux it does. Check your own id:

```sh
id -u
```

If it prints `1000`, the Quick start works as it is. If it prints another number, run the container as yourself and keep its state in a folder you own as well, because `/data` must belong to the same user:

```sh
mkdir -p ~/everkeep-notes ~/.local/state/everkeep-docker
docker run -d --name everkeep --restart unless-stopped --user "$(id -u):$(id -g)" -p 127.0.0.1:3100:3100 -v "$HOME/everkeep-notes:/vault" -v "$HOME/.local/state/everkeep-docker:/data" ghcr.io/st412m/everkeep:1.4.0
```

In `compose.example.yaml` the same is the `user:` line plus a `/data` that belongs to that user. If `/data` is not writable, the server stops at start with a message that names the directory and the user id.

### Updating

The version is part of the image name. To move to a new version, remove the container and start it again with the new tag; the token and the cache stay in the `everkeep-data` volume, your notes in your folder:

```sh
docker rm -f everkeep
docker run -d --name everkeep --restart unless-stopped -p 127.0.0.1:3100:3100 -v "$HOME/everkeep-notes:/vault" -v everkeep-data:/data ghcr.io/st412m/everkeep:1.4.0
```

### Building the image yourself

The repository's `Dockerfile` builds the same image from npm. It needs Docker 23 or later (BuildKit):

```sh
docker build -t everkeep:1.4.0 .
```

To build from a tarball made by `npm pack`, put the tarball next to the `Dockerfile` and name it in the build argument `EVERKEEP_TARBALL`:

```sh
docker build --build-arg EVERKEEP_TARBALL=everkeep-1.4.0.tgz -t everkeep:1.4.0 .
```

## Without Docker

You need Node.js 22.17 or later, on Linux, macOS or Windows; Claude Code's own installer does not include it. On Windows, in PowerShell:

```powershell
winget install -e --id OpenJS.NodeJS.LTS
```

On macOS, with [Homebrew](https://brew.sh):

```sh
brew install node
```

Both install the current LTS; open a new terminal afterwards. On Linux, use your distribution's package when it is 22.17 or later, or the [Node.js downloads](https://nodejs.org/en/download).

PDF page images (`read_pdf_page`) need `pdfinfo` and `pdftoppm` from poppler, and the SQLite tools need `sqlite3`; everything else works without them.

On Debian and Ubuntu:

```sh
sudo apt install poppler-utils sqlite3
```

On macOS, with [Homebrew](https://brew.sh):

```sh
brew install sqlite poppler
echo "export PATH=\"$(brew --prefix sqlite)/bin:\$PATH\"" >> ~/.zprofile
```

then open a new Terminal window. The second line puts Homebrew's `sqlite3` first: the one macOS ships does not accept the memory limit Everkeep sets, and SQLite queries are then refused with `HEAP_LIMIT_UNCONFIRMED`.

On Windows, in PowerShell:

```powershell
winget install -e --id SQLite.SQLite
winget install -e --id oschwartz10612.Poppler
```

then open a new PowerShell window.

`everkeep check-config` prints the version of each tool it finds. If it shows a `sqlite3` you did not install, another copy (one comes with the Android SDK, for example) is earlier on PATH. A client app that starts Everkeep itself uses its own PATH: restart it after installing, and if SQLite queries are still refused there, set `PATH` in the client's entry for Everkeep (the Claude Desktop extension has no such entry; see [Claude Desktop](#claude-desktop)).

Run it with npx; npm downloads the package on the first run:

```sh
npx --yes --package=everkeep everkeep init
npx --yes --package=everkeep everkeep serve
```

In Windows PowerShell, type `npx.cmd` where these pages say `npx`. Under PowerShell's default script policy on Windows, `npx` runs the script `npx.ps1` and may be refused because running scripts is disabled; `npx.cmd` is not a PowerShell script and runs under any policy.

The command `everkeep init` creates `~/everkeep` (`%USERPROFILE%\everkeep` on Windows; or the folder you name: `everkeep init /home/me/notes`), writes an instruction file into it — `CLAUDE.md`, or `AGENTS.md` with `--agent other` — and a starter policy (edits need the current rev, trash on), and saves the folder as the default vault in `~/.config/everkeep/config.json`. It never changes a file, marker or setting that already exists, so running it again is safe. `--vault DIR` and `EVERKEEP_VAULT` still name another vault.

On the first start it creates the token and prints it once, with the secret path and the Bearer line. `npx --yes --package=everkeep everkeep token` shows it again.

macOS is tested in CI on GitHub's macOS runners, not yet on a real Mac. Reports are welcome.

### A permanent command, and CPUs without AVX

The PDF library Everkeep uses has an optional native part, `@napi-rs/canvas`, that Everkeep does not need. On a CPU without AVX (some Celeron, Atom and Pentium models) it crashes the process with "Illegal instruction". Check your CPU:

```sh
grep -o -m1 avx /proc/cpuinfo
```

If this prints nothing, install without the optional part. `npm install -g` installs it even with `--omit=optional`, so install into a folder of its own and link the command:

```sh
npm install --prefix ~/.local/lib/everkeep --omit=optional --no-package-lock everkeep@1.4.0
mkdir -p ~/.local/bin
ln -s ~/.local/lib/everkeep/node_modules/.bin/everkeep ~/.local/bin/everkeep
```

This is also the way to get a permanent `everkeep` command on any CPU. For npx on such a CPU, add the setting in front: `npm_config_omit=optional npx --yes --package=everkeep everkeep serve --vault /home/me/notes`. On a CPU with AVX, `npm install -g everkeep` works as well.

### As a service

To keep it running, make a systemd user service. Create the token first, so that it is shown in your terminal and not in the service log:

```sh
everkeep token --new
```

Then save this as `~/.config/systemd/user/everkeep.service`, with your vault path:

```ini
[Unit]
Description=Everkeep MCP server

[Service]
ExecStart=%h/.local/bin/everkeep serve --vault %h/notes
Restart=on-failure

[Install]
WantedBy=default.target
```

and start it:

```sh
systemctl --user daemon-reload
systemctl --user enable --now everkeep
loginctl enable-linger "$USER"
```

The last line keeps it running when you are not logged in.

## Home Assistant

The [ha-filesystem-mcp](https://github.com/st412m/ha-filesystem-mcp) app runs Everkeep inside Home Assistant OS or Supervised. Its vault is a directory under `/media` or `/share`, its token is shown on the app's Configuration tab, and it adds the Vault policies page to the sidebar. Install and options: the app's documentation.

## Claude Desktop

On Windows and macOS, Everkeep comes as a Claude Desktop extension. Claude Desktop runs it with its own Node.js and talks to it over stdio, so no Docker, no address and no token are needed.

1. Download `everkeep-<version>.mcpb` from the [latest release](https://github.com/st412m/everkeep/releases/latest).
2. In Claude Desktop open **Settings → Desktop app → Extensions → Manage → Advanced settings → Install Extension…** and choose the file. Double-clicking the file works only where `.mcpb` files open with Claude Desktop; an archiver may open it as an archive instead.
3. In the extension settings, set **Notes folder**. The default is `everkeep` in your home folder, created on the first start. On the first start in a folder, Everkeep adds a starter `CLAUDE.md` when the folder has neither `CLAUDE.md` nor `AGENTS.md`, and a `.vault-policy` marker when it has none (edits need the current rev, discarded files go to a trash); it never adds them to that folder again, and other files in it are not touched.
4. Optionally, list folders under **Read-only folders**: Claude can read them but not change them. Everkeep writes a read-only marker into each one that has none, and removes it again when the folder leaves the list; a folder with a marker of its own keeps it.
5. Turn the extension on.

PDF page images and SQLite still need poppler and `sqlite3`: run only the poppler and `sqlite3` lines for your system from [Without Docker](#without-docker), not the Node.js ones (the extension brings its own). The extension looks for them on the PATH Claude Desktop was started with, so restart Claude Desktop after installing them. On macOS an app started from the Dock does not get the PATH set in `~/.zprofile`, so the extension puts Homebrew's folders (`/opt/homebrew/opt/sqlite/bin`, `/opt/homebrew/bin`, and the same under `/usr/local` on Intel Macs) in front by itself.

The extension has been tested on Windows. On macOS it has not been tested yet; reports are welcome.

If the tools do not appear, look in `%LOCALAPPDATA%\Claude\logs` on Windows (if it is not there, `%APPDATA%\Claude\logs`) or `~/Library/Logs/Claude` on macOS: `mcp-server-Everkeep.log` shows the connection, and Everkeep's own messages (its start line, a refusal and why) are in `main.log`, on lines marked UtilityProcess stderr.

The extension is built for Windows and macOS only. Claude Desktop for Linux (a beta) has not been tested with Everkeep; on Linux, use [Claude Code](#claude-code) or another client from [Other clients](#other-clients), or connect over HTTPS as in [remote access](remote-access.md).

## Claude Code

Over HTTP, to a server that is already running:

```sh
claude mcp add --transport http everkeep http://127.0.0.1:3100/mcp --header "Authorization: Bearer <token>"
```

Or on stdio, started by Claude Code itself:

```sh
claude mcp add --scope user --transport stdio everkeep -- npx --yes --package=everkeep everkeep
```

After `everkeep init`; without it, add `--vault DIR` at the end. `npx` needs Node.js, which Claude Code's own installer does not include: see [Without Docker](#without-docker).

## Other clients

A client that speaks MCP Streamable HTTP needs the URL and one header:

- URL: `http://127.0.0.1:3100/mcp` on the same machine, or your HTTPS address followed by `/mcp`;
- header: `Authorization: Bearer <token>`.

A client that cannot send headers uses the secret path instead: `https://<your-host>/private_<token>/mcp`.

A client that starts a local server itself runs `npx --yes --package=everkeep everkeep` on stdio, with `--vault DIR` added when `everkeep init` was not run. Codex, in `~/.codex/config.toml` (shared by the Codex CLI, its IDE extension and the ChatGPT desktop app):

```toml
[mcp_servers.everkeep]
command = "npx"
args = ["--yes", "--package=everkeep", "everkeep"]
```

Cursor, in `~/.cursor/mcp.json` or a project's `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "everkeep": {
      "url": "http://127.0.0.1:3100/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

## Checking the setup

```sh
everkeep check-config --vault /home/me/notes
```

prints the settings in force and where each comes from, the state directory, where the token comes from (never the token itself), and the versions of `pdfinfo`, `pdftoppm`, `sqlite3` and doclines; it ends with `ok` or a list of problems. In Docker: `docker exec everkeep everkeep check-config`.
