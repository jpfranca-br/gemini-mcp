# gemini-mcp

**Google Gemini image & video generation for Claude.** This is a self-hosted remote MCP connector. You run it on your own server, and Claude can then create and edit images with **Nano Banana**, make videos with sound using **Gemini Omni Flash**, and ask Gemini for a **second opinion** in text, optionally grounded in Google Search. It works from claude.ai on the web, from the desktop app and on mobile.

- A single file, `server.mjs`, running on **Node.js 22 with no npm dependencies**
- **OAuth 2.1** sign-in, with dynamic client registration and PKCE. No secret tokens in the URL.
- Runs in **Docker** behind **Cloudflare Tunnel**, so there are no open ports and HTTPS is handled by Cloudflare
- Generated files are served from your own server as permanent links that can't be guessed
- Long jobs run in the background and are polled with `check_*` tools, so they never hit proxy timeouts

---

## TL;DR

**1. Get a Gemini API key**
- Go to [aistudio.google.com/apikey](https://aistudio.google.com/apikey), click **Create API key**, and copy it. It starts with `AQ.`.
- For video and 4K images, open the key's project and click **Set up billing**.

**2. Install the server** on a Linux machine that has Cloudflare Tunnel:
```bash
git clone https://github.com/jpfranca-br/gemini-mcp.git
cd gemini-mcp
./install.sh
```
The installer asks for the hostname (`gemini.example.com`), the listen address (press Enter for `127.0.0.1:8080`), your API key, and an admin password you choose.

**3. Add the hostname to Cloudflare Tunnel**
- Go to Zero Trust → **Networks → Tunnels** → your tunnel → **Public Hostname → Add**.
- Hostname: `gemini.example.com`
- Service: `HTTP` → `localhost:8080`
- Don't add a Cloudflare Access policy to this hostname.

Then check it: `curl https://gemini.example.com/healthz` should print `ok`.

**4. Connect Claude**
- Go to claude.ai → **Settings → Connectors → Add custom connector**.
- URL: `https://gemini.example.com/mcp`. Leave the OAuth fields empty.
- Click **Connect**, enter your admin password, and click **Allow**.
- In a chat, turn on the connector and ask: *"make an image of …"* or *"make a video of …"*.

---

## Contents

- [TL;DR](#tldr)
- [Why this exists](#why-this-exists)
- [How it works](#how-it-works)
- [Tools](#tools)
- [Models](#models)
- [Requirements](#requirements)
- [Install](#install)
- [Cloudflare Tunnel](#cloudflare-tunnel)
- [Connect Claude](#connect-claude)
- [Using it](#using-it)
- [Configuration](#configuration)
- [Security model](#security-model)
- [Operations](#operations)
- [Upgrading from v1](#upgrading-from-v1)
- [Troubleshooting](#troubleshooting)
- [Development & tests](#development--tests)
- [Costs](#costs)
- [Limitations](#limitations)
- [Project layout](#project-layout)

---

## Why this exists

Most Gemini MCP servers are **local** programs. Claude Desktop starts them on your machine and talks to them directly, and generated files land on your disk. A **custom connector in claude.ai** works differently: it can only call a public HTTPS URL. Using one of those local servers that way would mean adding all of the following yourself:

1. a server to run it on,
2. a bridge that turns the local program into an HTTP endpoint,
3. authentication, because otherwise anyone with the URL can spend your Gemini credits,
4. a way to serve the generated files as links, since a path on the server's disk is useless to you,
5. current models. Imagen 4 and Veo 3.1 have been shut down, and many older servers still call them.

This project covers all five in one small file.

## How it works

```mermaid
sequenceDiagram
    participant C as Claude (web / desktop / mobile)
    participant CF as Cloudflare Tunnel
    participant S as gemini-mcp (Docker)
    participant G as Gemini API

    C->>CF: POST /mcp (Bearer token)
    CF->>S: forward over the tunnel
    S->>G: POST /v1beta/interactions
    G-->>S: image (base64) / video file URI
    S->>S: save to /data/files
    S-->>C: inline image + https://your-host/files/<uuid>.jpg
```

- **Images:** the tool waits up to `IMAGE_WAIT_MS` (55 s by default) for the result. If the image is ready in time, it comes back inline in the chat plus a link. If not, the tool returns a `job_id` and the work carries on in the background. Claude then calls `check_image`.
- **Videos:** these are always background jobs. `generate_video` returns a `job_id` immediately. The server calls Gemini, waits for the file to be processed, and streams the `.mp4` to disk. `check_video` returns the link once it's done.
- **Job state** is saved as JSON in `/data/jobs/`. Jobs that were running when the server restarted are marked as failed, so you know to start them again.

**Images from the chat.** Tools take reference images as `http(s)` URLs, and Claude can't hand an attached file to an MCP tool. The [`photos-for-gemini`](#skills) skill, served by this server, bridges that through the user's Google Drive:

```mermaid
sequenceDiagram
    participant U as User
    participant C as Claude
    participant D as Google Drive (user's link-shared folder)
    participant S as gemini-mcp
    participant G as Gemini API

    U->>C: attaches a photo: "use this as reference"
    C->>S: skills/list, resources/read (skill photos-for-gemini)
    C->>D: upload the photo to the shared folder (Google Drive connector)
    D-->>C: file id
    C->>S: generate_image(reference_images: [drive.google.com/uc?export=download&id=…])
    S->>D: GET the direct link
    D-->>S: photo bytes
    S->>G: prompt + photo
    G-->>S: new image
    S-->>C: inline image + link
    C->>D: move the photo out of the shared folder, then trash it
```

- The user names the shared folder once (or lets Claude create one). It is never hard-coded.
- The photo is reachable by link only while Claude uses it. Moving it out of the shared folder is what cuts access; trashing alone doesn't.
- The same works for `image_url` in `generate_video` and `image_urls` in `ask_gemini`. Links this server returned earlier need none of this.

## Tools

| Tool | What it does | Main parameters |
|---|---|---|
| `generate_image` | Creates or edits an image. Returns it inline with a link, or a `job_id` if it takes longer than the wait limit. | `prompt`, `model`, `aspect_ratio`, `image_size`, `transparent_background`, `reference_images[]`, `previous_interaction_id` |
| `check_image` | Fetches the result of a slow image job, inline. | `job_id` |
| `generate_video` | Starts a video job with sound. Can turn an image into a video, or edit or extend a previous video. | `prompt`, `aspect_ratio` (16:9 / 9:16), `resolution` (360p / 720p / 1080p / 4k), `image_url`, `previous_interaction_id` |
| `check_video` | Returns the job status, and the `.mp4` link once it's done. | `job_id` |
| `ask_gemini` | Asks Gemini a question in text, for example for a second opinion on an answer, a plan, code or a draft. Returns the answer, plus sources when Google Search is on, or a `job_id` if it takes longer than the wait limit. | `question`, `context`, `model`, `google_search`, `image_urls[]`, `previous_interaction_id` |
| `check_answer` | Fetches the result of a slow `ask_gemini` job. | `job_id` |
| `list_jobs` | Lists recent jobs, newest first, with their prompts and links. Useful if a `job_id` was lost. | `type` (image / video / answer / all), `limit` |

**Editing and refining:**
- Pass `previous_interaction_id` from an earlier result to keep refining the same image or video in conversation. For example: *"now make it night"*.
- `reference_images` accepts public image URLs, including links this server returned earlier. Those are read straight from disk.

**Asking Gemini:**
- `context` carries the material to review (a draft, an analysis, code). Gemini is told it's giving a second opinion to another assistant, so it points out disagreements, errors and risks, and says how confident it is.
- `google_search: true` lets Gemini search Google first; the answer ends with a `Sources:` list taken from its citations.
- `image_urls` lets Gemini look at images, with the same rules as `reference_images`.
- Pass `previous_interaction_id` from an earlier answer to ask a follow-up without resending the context.

## Models

| Alias | Model ID | Notes |
|---|---|---|
| `nano-banana-3` *(default)* | `gemini-nano-banana-3` | Newest (December 2026). Most precise edits, and the only one with `transparent_background`. Paid API keys only. |
| `nano-banana-2.1` | `gemini-nano-banana-2.1` | Previous default. Fast, good at rendering text in images |
| `nano-banana-pro` | `gemini-3-pro-image` | Best quality, slower. Supports 4K. |
| `nano-banana-lite` | `gemini-3.1-flash-lite-image` | Cheapest. 1K only. |
| *(video)* | `gemini-omni-1.1-flash` | Video with native audio. Supports image-to-video, editing and extending. |
| `flash` *(text, default)* | `gemini-3.8-flash` | `ask_gemini`: fast and cheap, fine for most second opinions |
| `argon` *(text)* | `gemini-4-argon` | `ask_gemini`: flagship reasoning model, slower and pricier, for hard questions |
| `flash-lite` *(text)* | `gemini-3.5-flash-lite` | `ask_gemini`: cheapest, for quick checks |

Model IDs live at the top of `server.mjs` (`IMAGE_MODELS`, `VIDEO_MODEL`, `TEXT_MODELS`). When Google renames a model, that's the only place you need to change.

## Requirements

- A Linux server (any small VPS works) with **Docker**. `install.sh` installs Docker if it's missing.
- A **Cloudflare** account with a domain and a **Cloudflare Tunnel** (`cloudflared`) running on that server or on its network.
- A **Gemini API key** from [Google AI Studio](https://aistudio.google.com/apikey). New keys start with `AQ.` and work fine. Video and the Pro/4K image models usually require **billing to be enabled** on the key's project.
- A Claude plan that supports custom connectors.

## Install

```bash
git clone https://github.com/jpfranca-br/gemini-mcp.git
cd gemini-mcp
./install.sh
```

> The repo is private, so the server needs GitHub access to clone it: use a [personal access token](https://github.com/settings/tokens) as the password when `git clone` asks, or add a read-only [deploy key](https://github.com/jpfranca-br/gemini-mcp/settings/keys).

The installer:

1. Installs Docker if needed.
2. Asks for the **public hostname**, e.g. `gemini.example.com`.
3. Asks **where the app should listen** for `cloudflared`:
   - `127.0.0.1:8080` if `cloudflared` runs directly on this host (the default)
   - `<internal-ip>:8080` if `cloudflared` runs in Docker or on another machine
4. Asks for your **Gemini API key**. Nothing is shown while you type, and the key is stored only in `.env` with mode 600.
5. Asks you to choose an **admin password**. It's stored as an scrypt hash.
6. Builds and starts the container, then checks it responds locally and through Cloudflare.
7. Prints the connector URL.

It's safe to run again at any time. Your key, password and files are kept.

## Cloudflare Tunnel

Go to Cloudflare Zero Trust → **Networks → Tunnels** → your tunnel → **Public Hostname → Add**:

| Field | Value |
|---|---|
| Subdomain / Domain | e.g. `gemini` / `example.com` |
| Service type | `HTTP` |
| URL | the listen address from the install step, e.g. `localhost:8080` |

> ⚠️ **Don't put a Cloudflare Access policy on this hostname.** Claude can't get past an Access login page. The connector's own OAuth is what protects it.

Check it from anywhere:

```bash
curl https://gemini.example.com/healthz                              # → ok
curl https://gemini.example.com/.well-known/oauth-protected-resource  # → JSON
```

## Connect Claude

1. Go to **claude.ai → Settings → Connectors → Add custom connector**.
2. Set the URL to `https://gemini.example.com/mcp`. Leave the OAuth Client ID and Secret fields **empty**.
3. Click **Connect**. A page from your server opens. Type the admin password and click **Allow**.
4. Turn the connector on in a chat's tools menu.

Claude renews its access automatically. You only need to sign in again if the connector goes unused for 30 days.

## Using it

Just ask in plain language:

- *"Make a 16:9 image of a golden retriever with sunglasses on Ipanema beach at sunset."*
- *"Now make it night time."* This refines the same image using `previous_interaction_id`.
- *"Make a sticker of a capybara surfing, with a transparent background."* This uses Nano Banana 3's `transparent_background` and returns a PNG.
- *"Use this photo as a reference: https://… and put me at a desk with a Matrix theme."*
- *"Turn that image into a video with the waves moving and seagull sounds."*
- *"Make a 9:16 1080p video of a drone shot over Rio at sunrise."*
- *"Ask Gemini what it thinks of this plan."* This calls `ask_gemini` with the plan as `context`.
- *"Ask Gemini, with Google search, whether that's still true in 2026."*
- *"What did I generate today?"* This calls `list_jobs`.

Images show up right in the chat. Videos take one to a few minutes, and Claude checks back and sends the `.mp4` link.

## Skills

The server also serves [Agent Skills](https://agentskills.io/specification) through the official MCP [Skills extension](https://modelcontextprotocol.io/extensions/skills/overview) (`io.modelcontextprotocol/skills`). Every folder in `skills/` with a `SKILL.md` (frontmatter `name` equal to the folder name, plus a `description`) is listed by `skills/list`, with a manifest of every file (URI, SHA-256, size), and its files are read with `resources/read` at `skill://<name>/<file>`. Skills load at startup: restart the container after changing them.

Included skill:

| Skill | What it does |
| - | - |
| `photos-for-gemini` | Lets Claude send a photo the user attached in the chat to Gemini: it uploads it to a folder of the user's Google Drive shared by link (via the Google Drive connector), passes the direct link to the tool, then moves the file out of the shared folder and trashes it. The user's folder is asked once, never hard-coded. |

Skills over MCP need MCP revision **2026-07-28**. The server is dual-era: requests that carry `io.modelcontextprotocol/protocolVersion` in `_meta` (plus the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers) are served statelessly under 2026-07-28, with `server/discover`, `skills/list`, `skills/get` and `resources/read`; clients that open with `initialize` keep working under 2025-11-25 and earlier, without skills.

## Configuration

All settings live in `.env`. See [`.env.example`](.env.example) for the full list.

| Variable | Required | Default | Description |
|---|---|---|---|
| `DOMAIN` | ✅ | — | Public hostname, without `https://` |
| `BIND` | | `127.0.0.1:8080` | Host IP:port published for `cloudflared` |
| `GEMINI_API_KEY` | ✅ | — | Google AI Studio key |
| `ADMIN_PASSWORD_HASH` | ✅ | — | scrypt hash, made with `node server.mjs hash-password` |
| `IMAGE_WAIT_MS` | | `55000` | How long `generate_image` and `ask_gemini` wait before returning a `job_id`. Keep it under Cloudflare's 100 s limit. |
| `SKILLS_DIR` | | `./skills` next to `server.mjs` | Folder of skills served over MCP |
| `FILE_RETENTION_DAYS` | | `0` | Delete generated files and finished job records older than this many days. Checked at startup and every 6 hours. `0` keeps everything. |
| `EXTRA_REDIRECT_URIS` | | — | Comma-separated extra OAuth redirect URIs to accept |
| `PUBLIC_URL` | | `https://$DOMAIN` | Set by `docker-compose.yml` |
| `DATA_DIR` / `PORT` | | `/data` / `8080` | Container settings, set in the `Dockerfile` |

## Security model

**Authentication (OAuth 2.1)**

| Endpoint | Purpose |
|---|---|
| `GET /.well-known/oauth-protected-resource` | RFC 9728 metadata. `/mcp` points clients here with a `401` and a `WWW-Authenticate` header. |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata |
| `POST /register` | RFC 7591 dynamic client registration |
| `GET/POST /authorize` | Consent page protected by the admin password |
| `POST /token` | `authorization_code` and `refresh_token` grants |

- **Redirect URIs:** registration only accepts Claude's callbacks (`https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback`) and loopback addresses (`localhost` / `127.0.0.1`) for Claude Desktop and Claude Code. Anything else is rejected, which stops someone from registering a client that sends codes to their own site.
- **PKCE (S256)** is required. Authorization codes can only be used once and expire after 5 minutes.
- **Access tokens** last 1 hour. **Refresh tokens** last 30 days and are **replaced every time they're used**.
- Tokens and client secrets are stored **only as SHA-256 hashes** in `/data/oauth.json` (mode 600).
- **Brute-force protection:** the consent page locks for 15 minutes after 10 wrong passwords. Failed attempts are logged with the visitor's IP (`cf-connecting-ip`).
- The consent page can't be embedded in another site (`X-Frame-Options: DENY`) and isn't cached (`no-store`).

**Secrets.** The Gemini key and the password hash live only in `.env`, with mode 600, which git ignores. The key is never sent to clients or written to logs.

**Files.** Anyone who has a `/files/<uuid>.<ext>` link can open it. The names are random UUIDs, so they can't be guessed, and the server only serves names that match that exact pattern, which blocks attempts to reach other files. Treat a link as shared once you've sent it to someone.

**Network.** The container only listens on `BIND`. With the default `127.0.0.1`, nothing is exposed except through the tunnel.

## Operations

| Task | Command |
|---|---|
| Follow logs | `docker compose logs -f gemini-mcp` |
| Restart | `docker compose restart` |
| Update after `git pull` | `./install.sh` |
| Disconnect every client | `docker compose exec gemini-mcp rm -f /data/oauth.json && docker compose restart` |
| Change the admin password | `RESET_PASSWORD=1 ./install.sh` |
| Change the Gemini key | `RESET_KEY=1 ./install.sh` |
| Disk usage | `docker compose exec gemini-mcp du -sh /data/files` |
| Delete files older than 30 days | `docker compose exec gemini-mcp find /data/files -type f -mtime +30 -delete` |
| Delete old files automatically | Set `FILE_RETENTION_DAYS=30` in `.env`, then `docker compose up -d` |
| Back up everything | `docker run --rm -v gemini-mcp-vps_gemini-data:/d -v "$PWD":/b alpine tar czf /b/backup.tgz -C /d .` |

Data lives in the Docker volume `gemini-mcp-vps_gemini-data`. The Compose project name is pinned to `gemini-mcp-vps`, so the volume keeps the same name no matter which folder the repo is in.

## Upgrading from v1

v1 used Caddy for HTTPS, an `sslip.io` hostname, and a secret token in the URL (`/mcp/<token>`). To move to v2:

```bash
./cleanup-legacy.sh   # removes the Caddy containers and volumes, the Caddyfile, MCP_TOKEN, the sslip.io DOMAIN;
                      # backs up .env first; asks before closing ports 80/443 in ufw
./install.sh
```

Your Gemini key, generated files and job history are kept. Afterwards, remove the old connector in Claude and add the new `/mcp` URL. To open an old sslip.io file link, replace its hostname with the new one.

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| `install.sh`: *"Not reachable yet"* | The public hostname isn't set up in the tunnel yet, or it points at the wrong address. It has to match `BIND`. |
| Claude says it couldn't connect or register | Check `curl https://gemini.example.com/.well-known/oauth-authorization-server`. Make sure there's no Cloudflare Access policy on the host. Check the logs for `registered OAuth client`. |
| The consent page says *"Unknown client"* | The client was removed, e.g. after `oauth.json` was deleted. Remove the connector in Claude and add it again. |
| `Gemini error 401` | The key is invalid or was revoked. Create a new key in AI Studio and run `RESET_KEY=1 ./install.sh`. |
| `Gemini error 403` or a quota error | Billing isn't enabled, or the model isn't available on your tier. Enable billing on the key's project. |
| A Gemini error naming a field (`mime_type`, `image_size`, `delivery`…) | Google changed its preview API. Adjust the request in `runImage` / `runVideo`. |
| An image always comes back as a `job_id` | Usual for Pro + 4K. Claude follows up with `check_image`. You can raise `IMAGE_WAIT_MS`, but keep it under 100 s. |
| A video job says *"Server restarted during generation"* | The container restarted mid-job. Start the video again. |
| Cloudflare `524` | A response took longer than 100 s. Lower `IMAGE_WAIT_MS`. |

## Development & tests

```bash
./tests/run.sh
```

This runs the server against a **fake Gemini API** (`tests/mock_gemini.mjs`), so it needs no key, no Docker and no network. The script (`tests/oauth_flow.py`) checks:

- the `401` + `WWW-Authenticate` response and both metadata documents
- client registration, including rejecting redirect URIs on other sites
- the consent page: wrong password, deny, allow
- PKCE enforcement, single-use codes, client-secret checks
- refresh token replacement, with the old refresh token rejected
- MCP `initialize` and `tools/list`
- the slow image path (`job_id` → `check_image` → inline image), `list_jobs`, and file serving
- `ask_gemini`: inline answers, Google Search sources, follow-ups, model and URL validation, reading this server's own image links, and the slow path (`job_id` → `check_answer`)
- `FILE_RETENTION_DAYS`: old files and job records are removed at startup, recent ones are kept
- MCP 2026-07-28: `server/discover`, header validation (`-32020`), unsupported versions (`-32022`), missing `_meta` fields, `skills/list` / `skills/get`, and `resources/read` bytes matching each manifest digest; legacy `initialize` clients keep working

To run the server directly without Docker:

```bash
export GEMINI_API_KEY=... DATA_DIR=./data PORT=8080 PUBLIC_URL=http://localhost:8080
export ADMIN_PASSWORD_HASH="$(printf '%s' 'a-long-password' | node server.mjs hash-password)"
node server.mjs
```

## Costs

You pay Google directly for every generation and every `ask_gemini` call (text is cheap; Google Search grounding has its own pricing, see Google's pricing page). **Video is billed per second of output** and gets expensive at 1080p and 4K. Set a **budget alert** in Google Cloud Billing for the key's project. The server itself is lightweight and fits on the smallest VPS.

## Limitations

- **One user.** There's a single admin password, and everyone you approve shares the same Gemini key.
- **Avatars from the Gemini app don't work here.** Your Gemini app avatar is tied to your Google account and isn't available through the API. Use a reference photo URL instead.
- **No resume after a restart.** Jobs that were running when the container restarted have to be started again.
- **Public links.** Generated files are public to anyone who has the link.
- **Preview APIs change.** Gemini's Interactions API and the Omni models are new, and field names may change.

## Project layout

```
.
├── server.mjs            # everything: MCP, OAuth, Gemini calls, jobs, file serving
├── Dockerfile            # node:22-alpine, runs as non-root user, healthcheck
├── docker-compose.yml    # one service, binds to $BIND, volume for /data
├── install.sh            # interactive install / update
├── cleanup-legacy.sh     # removes the v1 Caddy/sslip.io/token setup
├── .env.example          # every setting, documented
└── tests/
    ├── run.sh            # end-to-end test runner
    ├── mock_gemini.mjs   # fake Gemini Interactions API
    └── oauth_flow.py     # test script
```
