# Plan (short version)

The full plan is in the Claude Doc "Brain dump app: research and project plan". This file keeps the decisions that the code depends on.

## Decisions

- **Build our own**, borrowing ideas from Karakeep (link archive, AI tags, rules). No open source app covers Indic voice plus locked spaces.
- **Clients:** one SwiftUI app for iPhone, iPad and Mac; Next.js web app as a PWA.
- **Server:** FastAPI, Postgres with pgvector, Procrastinate for jobs, Garage or an S3-compatible store for files (RustFS in docker-compose, since MinIO stopped publishing its image), deployed with Coolify.
- **Models:** the Mac Studio runs the big models natively (Indic speech to text, MLX Whisper, larger Ollama models). kasm runs only NVIDIA Docker containers for lighter jobs when needed. Jobs wait in the queue when a worker is off.
- **Secured spaces:** encrypted at rest. Each secured space has its own AES-256-GCM data key, wrapped by a master key kept as a Coolify secret. Apps lock them behind Face ID or a PIN and lock again after a short idle time.
- **Offline first:** every client keeps a local store and an outbox. Each change carries a device id and a client id so a retry never makes a duplicate.
- **Reminders and to-dos:** remind at a date, a time or both; due date; status; flags; repeats stored as RRULE. Notifications are local on each device (no push with a free Apple account).
- **Free Apple account:** Mac Studio rebuilds and reinstalls on push and every 5 days. Dump-this App Intent with a Shortcut instead of a share extension.

## Item fields

id, space_id, kind (voice, text, link, image, file), title, body, source_url, file_key, transcript, language, tags, status, flag, priority, remind_at, remind_has_time, due_at, rrule, repeat_from (schedule or completion), processing_state, client_id, device_id, created_at, updated_at, deleted_at.
