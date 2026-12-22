# Signing in with OAuth

How Everkeep lets an app sign in with OAuth instead of carrying the token: turning it on, adding the connector in claude.ai and Claude Code, the sign-in page, how long a sign-in lasts, listing and ending sign-ins, and which apps are accepted. Read this when you want claude.ai or another client to connect without the token in its settings.

- [What it is](#what-it-is)
- [Turning it on](#turning-it-on)
- [Adding the connector in claude.ai](#adding-the-connector-in-claudeai)
- [The sign-in page](#the-sign-in-page)
- [Claude Code](#claude-code)
- [How long a sign-in lasts](#how-long-a-sign-in-lasts)
- [Listing and ending sign-ins](#listing-and-ending-sign-ins)
- [Apps Everkeep accepts](#apps-everkeep-accepts)
- [When Everkeep cannot fetch client metadata](#when-everkeep-cannot-fetch-client-metadata)
- [Where it is stored](#where-it-is-stored)

## What it is

Everkeep is its own OAuth authorization server. It is off unless `oauth.public_url` is set. With it on, the person who adds the connector in claude.ai enters only the address, `https://<your public address>/mcp`, and signs in once, on Everkeep's own page, with the Everkeep token. The token does not go into the connector.

The request header (`Authorization: Bearer <token>`) and the secret path keep working next to it.

There is one owner and one scope, `vault`: a sign-in gives an app what the token gives. There are no user accounts.

## Turning it on

Set `oauth.public_url` to the HTTPS address of `/mcp`, exactly as you enter it in the client:

```json
{
  "vault": "/home/me/notes",
  "oauth": { "public_url": "https://notes.example.com/mcp" }
}
```

or set the environment variable `EVERKEEP_OAUTH_PUBLIC_URL`, which wins over the file. In the Home Assistant app, use the app's OAuth option. Restart Everkeep after the change.

The address must start with `https://` (`http://` only for `localhost`, `127.0.0.1` and `[::1]`) and end in `/mcp`. A prefix of plain path segments is allowed: `https://host.example/everkeep/mcp`. It carries no user name, password, query or fragment, and it is written in its normal form (a lower-case host name, for example). Anything else stops the start with a message that says what is wrong, and for a form that is not normal, how to write it.

| Key | Variable | Default | |
|---|---|---|---|
| `oauth.public_url` | `EVERKEEP_OAUTH_PUBLIC_URL` | none: OAuth off | The address of `/mcp` as clients see it. |
| `oauth.private_path` | | `true` | `false` turns the secret path off: `/private_<token>/mcp` then answers 404. |
| `oauth.cimd` | `EVERKEEP_OAUTH_CIMD` | `true` | Set to `false` to make apps register themselves. See [When Everkeep cannot fetch client metadata](#when-everkeep-cannot-fetch-client-metadata). |

With OAuth on, the start lines on stderr gain a line that names the address and the number of sign-ins:

```text
everkeep 1.5.0 on 127.0.0.1:3100, vault /home/me/notes, policies token, doclines 0.1.2
everkeep: oauth: on, resource https://notes.example.com/mcp, issuer https://notes.example.com, sign-ins 0
everkeep: policy page: the connector path with /policies in place of /mcp
```

### What a proxy or tunnel must pass

Everkeep answers these paths, and a reverse proxy or tunnel in front of it must pass them through unchanged. For `https://notes.example.com/mcp`:

- `/mcp`
- `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`
- `/.well-known/oauth-authorization-server`
- `/.well-known/openid-configuration`
- `/oauth/authorize`, `/oauth/token`, `/oauth/register`

With a prefix, for `https://host.example/everkeep/mcp`:

- `/everkeep/mcp`
- `/.well-known/oauth-protected-resource/everkeep/mcp` (and the two without the prefix, as above)
- `/.well-known/oauth-authorization-server/everkeep`
- `/.well-known/openid-configuration/everkeep` and `/.well-known/openid-configuration`
- the same paths under the prefix: `/everkeep/.well-known/…` and `/everkeep/oauth/…`

Also pass `/upload/` for [upload links](files-from-chat.md#the-upload-page) and `/download/` for [download links](files-from-chat.md#files-back-from-the-vault), including everything below each enabled path. With a prefix, links include it by default, for example `/everkeep/upload/` and `/everkeep/download/`. Use `upload_public_url` to set a different public address for both. Everkeep accepts these routes with or without the configured prefix.

Any other path under `/.well-known/` still gets 404. On a server that listens on `127.0.0.1`, the public name must be in `allowed_hosts` for these paths too, as for `/mcp`: see [remote access](remote-access.md#without-docker).

## Adding the connector in claude.ai

1. In claude.ai open **Customize → Connectors**, then **Add → Add custom connector**.
2. Give it a name and the address `https://<your public address>/mcp`.
3. Choose OAuth as the way to sign in, and keep Claude's default OAuth client: do not enter a client ID or a client secret of your own.
4. Claude opens Everkeep's sign-in page in your browser. Sign in there, see below.

## The sign-in page

The page shows:

- which app asks. An app with a client metadata document is named by the host of its address, followed by the name it gives itself. An app that registered itself is named by the name it registered with, marked as not verified;
- the vault, as the address in `oauth.public_url`;
- where your browser goes after you approve: the host the answer is sent to;
- a warning when the app receives the answer on this computer (`localhost`, `127.0.0.1` or `[::1]`): approve only if you started the sign-in yourself, from a program on this computer.

Enter the Everkeep token and choose **Approve**, or **Deny**. The token is where Everkeep runs:

- Home Assistant app: the app's Configuration tab;
- Docker: the container log of the first start, or `docker compose exec everkeep everkeep token` (`docker exec everkeep everkeep token` without Compose);
- elsewhere: `everkeep token`.

The bare token, the Bearer line and the connector path are all accepted.

Limits: after 5 wrong tokens the sign-in ends and has to be started again from the app; after 20 wrong tokens within 10 minutes, on any sign-in, the page refuses every token for a while. A sign-in page is valid for 10 minutes.

## Claude Code

```sh
claude mcp add --transport http everkeep https://<your public address>/mcp
```

Then type `/mcp` in Claude Code and sign in. Claude Code receives the answer on this computer, so the sign-in page shows the warning about it.

## How long a sign-in lasts

- An app gets an access token that is valid for 1 hour, and refreshes it by itself.
- A sign-in lasts 30 days after the app last refreshed it. An app in use refreshes it long before that.
- `everkeep token --new` ends every sign-in when the server restarts with the new token.
- A changed `oauth.public_url` ends the sign-ins made for the old address at their next refresh.

## Listing and ending sign-ins

```sh
everkeep oauth list
```

```text
a9b1d0e873cc  https://claude.ai/oauth/claude-code-client-metadata  Claude Code  redirect localhost:51234  since 2026-12-13T14:42:44Z  last refresh 2026-12-13T14:42:44Z  until 2027-01-12T14:42:44Z
registered apps: 0
```

One line per sign-in: the first 12 characters of its id, the app's client id, the name the app gave (`-` when none), the host the answers went to, and when it started, was last refreshed and ends (UTC). The last line counts the apps that registered themselves.

```sh
everkeep oauth revoke a9b1d0e873cc
```

```text
revoked 1 sign-in(s): a9b1d0e873cc
```

`everkeep oauth revoke` takes a sign-in id, or at least 6 characters of one, or `--all`. A running server notices at once: the app's next request is refused with 401, and it has to sign in again. In Docker, run them inside the container: `docker exec everkeep everkeep oauth list`.

## Apps Everkeep accepts

**An app whose client id is an `https` address** publishes a client metadata document there. Everkeep fetches it with a `GET` the first time the app asks for a sign-in, and checks:

- the address uses `https` on the default port, names a host and not an IP address, has a path, and carries no user name, password, query or fragment;
- every address the host name resolves to is public: private, local, link-local (cloud metadata), reserved and multicast addresses are refused;
- the answer comes within 5 seconds, is at most 64 KiB, is `200` with `application/json`, and is not a redirect: redirects are not followed;
- the document names the same client id, lists 1 to 20 redirect addresses (`https`, or `http` on `localhost`, `127.0.0.1` or `[::1]`), and supports the public-client authentication method `none`. If the document lists supported methods, that list must include `none`. Otherwise the single method must be `none` or omitted.

A document is kept as long as its `Cache-Control` header allows, at most a day (5 minutes when it says nothing). A failed fetch is kept for 30 seconds. Everkeep fetches at most 30 documents a minute.

**Any other app registers itself** at `/oauth/register` (dynamic client registration). Only public clients, without a client secret, are accepted. At most 100 registered apps are kept; when a new one comes, the oldest without a sign-in is removed first. At most 10 registrations a minute are accepted.

## When Everkeep cannot fetch client metadata

If Everkeep cannot fetch the app's client metadata document, the sign-in page says `Unknown app` and gives the reason. From some regions, claude.ai redirects the request and the page says `client metadata document: redirects are not followed`. When chatgpt.com refuses the request with HTTP 403, the page says `client metadata document: status 403`.

Set `oauth.cimd` to `false` in the config file (`"oauth": { "public_url": "…", "cimd": false }`) or set `EVERKEEP_OAUTH_CIMD=false`, then restart Everkeep. Add the connector again so the app registers itself. For Claude, wait about five minutes before adding it again because Claude caches Everkeep's discovery documents.

## Where it is stored

The sign-ins and the registered apps are kept in `oauth-grants.json` in the [state directory](configuration.md#the-state-directory), readable by this user only, as the token file. It holds hashes, not secrets: a fingerprint of the token and the hashes of the refresh tokens, next to each app's client id, name, redirect address and times. Authorization codes and access tokens live in memory only, so a restart ends the access tokens, and the apps refresh them.
