# Mac Studio model worker

The Mac Studio runs the big models natively (not in Docker) so they can use Apple silicon:
- **Speech to text:** indic-speak (`~/dev/ai/indic-speak` on the Mac) serves it over HTTP. brain dump's `transcribe` job calls it at `ASR_WORKER_URL`.
- **Ollama** with the larger models for tags, summaries and reminder suggestions (`OLLAMA_URL`, milestone 4).

kasm can run optional NVIDIA containers (IndicConformer, Whisper int8, bge-m3) for lighter jobs.

## Speech to text with indic-speak

Start it on the Mac Studio, listening on the network, with the speech models loaded up front:

```sh
cd ~/dev/ai/indic-speak
./start.sh start --host 0.0.0.0 --port 8000 --preload indic-transcribe,whisper-large-v3-turbo
./start.sh status
curl http://hstudio25.local:8000/health      # "asr" lists the models, where model=auto routes, and job counts
```

Then set `ASR_WORKER_URL=http://hstudio25.local:8000` for the brain dump server and worker.

How a voice item is transcribed (`server/app/worker.py`, `server/app/asr_client.py`):

1. The worker reads the audio from object storage and posts it to `POST /v1/audio/transcriptions/jobs` with `model=auto`. If the item already has a `language`, it is sent as a hint. Otherwise the language is detected.
2. indic-speak routes it:
   - Audio that is confidently English throughout goes to Whisper (`whisper-large-v3-turbo`, or MLX `whisper-large-v3` once downloaded).
   - Everything else goes to `indic-transcribe` (26 Indic languages plus English). That includes Telugu mixed with English, whether it switches mid-sentence or between sentences. English words in mixed speech come out in Telugu script ("రిమైండ్ మీ"); the model does not write mixed script.
3. The worker polls the job until it is done, which can take minutes for a long recording, up to `ASR_TIMEOUT_SECONDS` (3600). Then it deletes the job on the Mac.
4. The worker stores `transcript` and `language` on the item and sets `processing_state` to `ready`. In a secured space, the transcript is encrypted with the space's key before it is written. indic-speak does not keep the audio or the transcript (`save=false`).

Failures:
- If the Mac is asleep or indic-speak is down, the job fails as retryable and Procrastinate tries again after 1, 11, 21, 31 and 41 minutes. The item stays `processing` until the last try, then becomes `failed`.
- Bad or empty audio fails at once and is not retried, and the item becomes `failed`.
- If indic-speak restarts mid-job, it loses its in-memory jobs. The worker sees a 404 and retries with the same audio.

Checked on the Mac Studio (December 2026) with English, Telugu, Telugu-with-English and a 96 s mixed recording. English went to Whisper; everything with Telugu in it went to `indic-transcribe` and nothing was dropped.

## Notes

- indic-speak has no authentication. Keep it on the LAN or tailnet and do not expose port 8000.
- Speech jobs go on the `speech` queue. The compose `worker` service takes all queues, so it calls the Mac over the network. To run speech jobs on the Mac itself instead, run `PYTHONPATH=. procrastinate --app=app.worker.queue worker --queues=speech` there from `server/` with `ASR_WORKER_URL=http://localhost:8000`, and drop `speech` from the server worker. Then jobs simply wait in Postgres while the Mac sleeps.
- indic-speak returns timed segments (`segments`), but they are not stored yet because there is no column for them.
