# Mac Studio model worker (milestone 4)

Runs natively on the Mac Studio (not in Docker) so it can use Apple silicon:
- Speech to text: Indic-Transcribe-Core if the spike shows it runs on the Mac, otherwise IndicConformer; MLX Whisper for English.
- Ollama with the larger models for tags, summaries and reminder suggestions.

It pulls jobs from the same Postgres queue as the server worker. When the Mac is asleep, jobs wait.
kasm can run optional NVIDIA containers (IndicConformer, Whisper int8, bge-m3) for lighter jobs.
