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
docker compose -f deploy/docker-compose.yml up --build
# API: http://localhost:8000/docs   Web: http://localhost:3000
```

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
