# Brain dump

A personal place to dump anything (voice in English and Indic languages, text, links, web pages, images, files) into separate spaces, including locked spaces. One app for iPhone, iPad and Mac, plus a web app, backed by a small self-hosted server.

The full research and plan live in the Claude Doc "Brain dump app: research and project plan". `docs/plan.md` has the short version.

## Layout

| Folder | What it is |
|---|---|
| `server/` | FastAPI API and background worker (Python), Postgres + pgvector, Procrastinate jobs |
| `web/` | Next.js web app, installable as a PWA with an offline outbox |
| `apple/` | SwiftUI multiplatform app (iPhone, iPad, Mac), built with XcodeGen |
| `deploy/` | Docker Compose for Coolify, and notes for the Mac Studio model worker |
| `docs/` | Plan and decisions |

## Run the server locally

```sh
cp .env.example .env   # fill in the values
docker compose --env-file .env -f deploy/docker-compose.yml up --build
# API: http://localhost:8000/docs   Web: http://localhost:3000
```

`--env-file .env` is needed because compose looks for `.env` next to the compose file (`deploy/`), not in the folder you run it from, and the database and port settings come from it. The API and the worker create the database tables, including Procrastinate's job tables, when they start.

To try voice capture from a phone or tablet, open `http://<this machine>:3000` on it. **Choose audio file** works over plain HTTP on every device. **Record** needs HTTPS (or `localhost` on the machine itself), because browsers only allow the microphone there; see below. The recording goes into the offline outbox first, uploads to `POST /items/audio`, and its transcript shows under **Recent** once the worker is done.

**Live** (next to Record) shows the text while you speak: the words still being heard appear greyed and may change; at each pause they become final text in an editable box. Fix anything, even while still talking, then **Save**: the item is stored with your text (no transcription job) and the recording is kept with it. The page's language picker is sent as a hint (pick English or Telugu: auto-detect can mistake accented English for another language). Live needs the HTTPS address below and the network; offline, use Record. The browser streams 16 kHz PCM over a WebSocket at `/api/live`; `web/start.mjs` forwards it to the API's `/live`, which relays it to indic-speak's `/v1/audio/transcriptions/stream` (`ASR_WORKER_URL`), so indic-speak never has to be reachable from the phone. If live text fails partway, the recording is still saved and transcribed by the worker.

Every voice or text item under **Recent** has an **Edit** button to correct its transcript or text (`PATCH /items/{id}`; in a secured space the text is encrypted, and the box starts empty because the app can't read it yet). A transcript edited before its transcription job ran is kept: the worker skips items that are already ready.

### The web app

An installable app (PWA) for phone, tablet and desktop. Install it from the browser (iPhone and iPad: Share > Add to Home Screen); it then opens in its own window, keeps working offline, and on Android takes links and text shared from other apps.

- **Capture:** type or paste anything (a lone URL becomes a link with a preview card), add `#tags` inline, paste or drop photos and files, attach a reminder, Record, or Live (text while you speak). Everything goes into the offline outbox first and syncs when the server is reachable.
- **Views:** Inbox, Today, Upcoming, Overdue, Flagged, Everything, Done, Archive and Trash, plus one per space and per tag; search covers text, transcripts, links, file names and tags (secured spaces are left out).
- **Items:** open one to edit its title and text, set a status, flag and priority, a reminder (quick picks or a date and time), a due date with or without a time, a repeat (daily, weekdays, weekly, monthly, yearly or any RRULE, counted on schedule or after done), tags, or move it to another space. Marking a repeating to-do done moves it to its next date and records the completion.
- **Reminders** show as notifications on the device while the app is open or installed (turn them on in Settings > App). Secured spaces show only "Reminder".
- **Keys:** `N` new dump, `⌘↵` dump it, `/` search, `G` then `I`/`T`/`U`/`O`/`F`/`A`/`D` to switch views.

### AI providers and models

Settings > AI providers holds any number of providers, each with the models you pick from it:

| Kind | Address | Used for |
|---|---|---|
| OpenAI-compatible | `https://api.openai.com/v1`, Groq, OpenRouter, LM Studio, vLLM | text models (AI fix) and speech models (`whisper-1`, `whisper-large-v3`, ...) |
| Ollama | `http://hstudio25.local:11434` | text models |
| Anthropic | `https://api.anthropic.com` | text models |
| indic-speak | `http://hstudio25.local:8100` | speech models for recordings and live text |

"Load available models" asks the provider what it has; tick the ones to offer, or type a model id. API keys are encrypted with `MASTER_KEY` and never sent back to a browser. Settings > Default models picks the model for AI fix, for transcribing recordings and for live text; the voice menu next to Record overrides the speech models on one device, and the AI fix bar has its own model menu.

**AI fix** (the ✨ button by the input, in live review and in an item's panel) runs the text through a text model to fix speech-to-text mistakes, spelling and punctuation without translating (Telugu stays in Telugu script), optionally steered by an instruction such as "make it a checklist". The result replaces the text with an Undo; nothing is saved until you save.

On first start the server turns `ASR_WORKER_URL` and `OLLAMA_URL` into an indic-speak and an Ollama provider, so an existing setup keeps working; after that, Settings is the place to change them.


### Sign-in, two-step codes and PIN unlock

Brain dump has one account, yours, and every API route except `/api/health` needs it.

- **Create it once.** While no account exists, the API prints a setup code in its log (in Coolify: the `api` service's logs, the line "Brain dump setup code"). Open the app, enter that code with a username and a password (10+ characters), scan the QR code with an authenticator app (Google or Microsoft Authenticator, 1Password, Bitwarden, Authy), enter the first code it shows, and save the 10 recovery codes. A new code is printed on each restart until the account exists, and after 10 wrong tries.
- **Sign in** with the password, then the 6-digit code (or a recovery code, each usable once). Five wrong tries in a row block sign-in for 15 minutes. A device stays signed in for 30 days from its last use.
- **PIN unlock.** After signing in on a phone or tablet the app offers a 4–8 digit PIN for that device (any device can set one in Settings > Security). The device then locks after 5 minutes without use (on screen or in the background; change it in Settings > Security) or with Lock in the sidebar, and the PIN opens it. The server enforces the lock: a locked device gets no data. Five wrong PINs sign the device out. Offline, the PIN is checked on the device so you can still dump things; they sync after the server unlock.
- **Settings > Security**: lock now, change or remove the PIN, the lock time, every signed-in device (sign any of them out), the password (changing it signs out every other device), and new recovery codes.

Sessions are a random token in an HttpOnly, SameSite=Lax cookie (Secure over HTTPS); native apps can send it as `Authorization: Bearer`. The database keeps only token hashes; passwords and PINs are scrypt hashes, and the authenticator secret is encrypted with `MASTER_KEY`.

### HTTPS on your LAN, so phones can record

```sh
deploy/make-local-cert.sh      # once; again when the machine's address changes
docker compose --env-file .env -f deploy/docker-compose.yml -f deploy/docker-compose.https.yml up --build
# https://<name>.local:3443 or https://<LAN IP>:3443 (WEB_HTTPS_PORT); plain HTTP stays on WEB_PORT
```

The script makes a small certificate authority on this machine (`deploy/certs/ca/`, git-ignored; its key never leaves the machine) and a certificate for its `.local` name, `localhost` and LAN addresses. The authority is name-constrained to `localhost`, `*.local` and private IP ranges, so a device that trusts it can't be fooled by it on any real website. Each phone or tablet has to trust it once:

- **iPhone / iPad:** AirDrop `deploy/certs/ca/ca.crt` to it, or open `https://<LAN IP>:3443/ca.crt` in Safari (accept the warning this one time). Then Settings > General > VPN & Device Management > install the "Brain dump local CA" profile, and Settings > General > About > Certificate Trust Settings > turn on full trust for it.
- **Android:** download `/ca.crt` the same way, then Settings > Security > Encryption & credentials > Install a certificate > CA certificate (names vary by maker). Chrome trusts it after that. Use the LAN IP: not every Android resolves `.local` names.

Behind Coolify you don't need any of this; it serves HTTPS itself.

## Deploy to Coolify

`deploy/docker-compose.prod.yml` puts everything behind one entry point, a small Caddy `gateway` on port 80: `/api/*` goes to the API (with `/api` stripped, WebSockets included, so Live works) and everything else to the web app. Only the gateway is exposed; the database, file store, API and worker stay internal.

In Coolify: new resource > Docker Compose, base directory `/`, compose file `/deploy/docker-compose.prod.yml`. Give the **gateway** service your domain, and fill in the variables Coolify lists: `POSTGRES_PASSWORD`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` and `MASTER_KEY` are required; `ASR_WORKER_URL` and `OLLAMA_URL` must point at addresses the Coolify host can reach. `DATABASE_URL` is built from the `POSTGRES_*` values, so keep the password to URL-safe characters.

To try it locally, uncomment the gateway's `ports` line and run `docker compose --env-file .env -f deploy/docker-compose.prod.yml up --build` (site on `http://localhost:8080`, API docs at `http://localhost:8080/api/docs`).

### Deploys from GitHub

`.github/workflows/ci.yml` runs on every push and pull request to `main` and `next`: the server tests, the web type check and build, and a check of the production compose file. When a push to `main` passes, it asks Coolify to redeploy (`POST /api/v1/deploy`). It needs three repository secrets:

```sh
gh secret set DEPLOYMENT_APP_UUID --body "<the app's UUID in Coolify>"
gh secret set -f ~/.ssh/.coolify.env   # DEPLOYMENT_HOST (Coolify's host name) and DEPLOYMENT_TOKEN (a Coolify API token with deploy rights)
```

Run it by hand from the Actions tab (Run workflow) with "debug" ticked to see the full webhook request and answer. If Coolify also auto-deploys on push through its GitHub app, turn that off so each push deploys once, and only after CI passes.

## Build the Apple app (free Apple account)

On the Mac Studio, with Xcode signed in to your Apple ID:

```sh
brew install xcodegen
cd apple && xcodegen generate
./scripts/build-and-install.sh   # builds and installs on paired devices over Wi-Fi
```

A free account's install expires after 7 days, so the script is meant to run on every push and every 5 days (see `apple/scripts/README.md`).

## Milestones

1. Spike: check models on the Mac Studio and kasm, free-account limits on device
2. Core capture: spaces, items, uploads, offline outbox, web app
3. Apple app: capture, offline, Dump-this shortcut, reminders
4. Processing: speech to text, OCR, link archive, tags, search
5. Secured spaces: encryption at rest, Face ID or PIN lock
6. Polish
