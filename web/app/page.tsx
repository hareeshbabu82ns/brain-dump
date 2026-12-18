"use client";
import { useEffect, useRef, useState } from "react";
import { discard, Dump, onOutboxChange, pending, queue } from "../lib/outbox";

type Space = { id: string; name: string; kind: string };
type Item = {
  id: string;
  space_id: string;
  kind: string;
  title: string | null;
  body: string | null;
  transcript: string | null;
  language: string | null;
  processing_state: string;
  created_at: string;
  deleted_at: string | null;
};

// Extensions as well as audio/*: some Android pickers only offer a recorder for audio/* alone,
// and iOS greys out files it cannot map to an audio type.
const AUDIO_ACCEPT = "audio/*,.m4a,.mp3,.wav,.ogg,.oga,.opus,.webm,.aac,.flac,.amr,.3gp,.caf";

// Spoken language, passed to speech to text as a hint. "Auto" lets indic-speak detect it, but its
// detector can take accented English for Telugu; picking a language skips detection.
// Telugu also covers Telugu mixed with English (English words come out in Telugu script).
const LANGUAGES = [
  { code: "", label: "Auto-detect" },
  { code: "en", label: "English" },
  { code: "te", label: "తెలుగు Telugu" },
];

// The microphone needs a secure context (HTTPS or localhost) and MediaRecorder.
function canRecord(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof MediaRecorder !== "undefined"
  );
}

function recorderType(): { mimeType: string; ext: string } {
  for (const [mimeType, ext] of [
    ["audio/webm;codecs=opus", ".webm"],
    ["audio/mp4", ".m4a"],
    ["audio/ogg;codecs=opus", ".ogg"],
  ]) {
    if (MediaRecorder.isTypeSupported(mimeType)) return { mimeType, ext };
  }
  return { mimeType: "", ext: ".webm" };
}

export default function Home() {
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [space, setSpace] = useState("");
  const [language, setLanguage] = useState("");
  const [text, setText] = useState("");
  const [recordable, setRecordable] = useState(false);
  const [recording, setRecording] = useState(false);
  const [outbox, setOutbox] = useState<Dump[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const recorder = useRef<MediaRecorder | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setRecordable(canRecord());
    setLanguage(localStorage.getItem("speech_language") ?? "");
    fetch("/api/spaces")
      .then((r) => r.json())
      .then((s: Space[]) => {
        setSpaces(s);
        if (s[0]) setSpace(s[0].id);
      })
      .catch(() => {});
    const refresh = () => void pending().then(setOutbox);
    refresh();
    return onOutboxChange(refresh);
  }, []);

  // Recent items in this space, so a transcript can be seen arriving.
  useEffect(() => {
    if (!space) return;
    let stop = false;
    const load = async () => {
      try {
        const since = new Date(Date.now() - 7 * 86400_000).toISOString();
        const res = await fetch(`/api/sync?since=${encodeURIComponent(since)}`);
        const { items: all } = (await res.json()) as { items: Item[] };
        if (!stop)
          setItems(
            all
              .filter((i) => i.space_id === space && !i.deleted_at)
              .sort((a, b) => b.created_at.localeCompare(a.created_at))
              .slice(0, 10),
          );
      } catch {
        // offline: keep what is shown
      }
    };
    void load();
    const timer = setInterval(load, 4000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [space]);

  async function dump() {
    if (!text.trim() || !space) return;
    const isLink = /^https?:\/\/\S+$/.test(text.trim());
    await queue({
      space_id: space,
      kind: isLink ? "link" : "text",
      body: isLink ? undefined : text,
      source_url: isLink ? text.trim() : undefined,
    });
    setText("");
  }

  async function queueAudio(data: ArrayBuffer, type: string, name: string, title: string) {
    await queue({ space_id: space, kind: "voice", title, language: language || undefined, audio: { data, type, name } });
  }

  async function pickFiles(files: FileList | null) {
    if (!files || !space) return;
    for (const f of Array.from(files)) {
      await queueAudio(await f.arrayBuffer(), f.type || "application/octet-stream", f.name, f.name);
    }
    if (fileInput.current) fileInput.current.value = ""; // so the same file can be picked again
  }

  async function toggleRecording() {
    if (recording) {
      recorder.current?.stop();
      return;
    }
    if (!space) return;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      alert(`The microphone is not available: ${e instanceof Error ? e.message : e}`);
      return;
    }
    const { mimeType, ext } = recorderType();
    const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const chunks: Blob[] = [];
    const startedAt = new Date();
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      setRecording(false);
      const type = rec.mimeType || mimeType || "audio/webm";
      const blob = new Blob(chunks, { type });
      if (!blob.size) return;
      const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
      await queueAudio(await blob.arrayBuffer(), type, `recording-${stamp}${ext}`,
        `Recording ${startedAt.toLocaleString()}`);
    };
    recorder.current = rec;
    rec.start();
    setRecording(true);
  }

  const secured = spaces.find((s) => s.id === space)?.kind === "secured";
  const waiting = outbox.filter((d) => !d.error);
  const parked = outbox.filter((d) => d.error);

  return (
    <main>
      <h1>Brain dump</h1>
      <select value={space} onChange={(e) => setSpace(e.target.value)}>
        {spaces.map((s) => (
          <option key={s.id} value={s.id}>
            {s.kind === "secured" ? "🔒 " : ""}
            {s.name}
          </option>
        ))}
      </select>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Type, paste a link, anything"
        rows={6}
        style={{ display: "block", width: "100%", margin: "1rem 0" }}
      />
      <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}>
        <button onClick={dump}>Dump it</button>
        <select
          aria-label="Spoken language"
          value={language}
          onChange={(e) => {
            setLanguage(e.target.value);
            localStorage.setItem("speech_language", e.target.value);
          }}
        >
          {LANGUAGES.map((l) => (
            <option key={l.code} value={l.code}>
              {l.label}
            </option>
          ))}
        </select>
        <button
          onClick={toggleRecording}
          disabled={!recordable || !space}
          title={recordable ? "" : "Recording needs HTTPS (or localhost). Choose an audio file instead."}
        >
          {recording ? "■ Stop" : "● Record"}
        </button>
        {/* A label around a visually hidden input opens the picker on every browser, over HTTP too. */}
        <label
          style={{
            border: "1px solid #888",
            borderRadius: 4,
            padding: "1px 6px",
            cursor: space ? "pointer" : "default",
            opacity: space ? 1 : 0.5,
          }}
        >
          Choose audio file
          <input
            ref={fileInput}
            type="file"
            accept={AUDIO_ACCEPT}
            multiple
            disabled={!space}
            onChange={(e) => void pickFiles(e.target.files)}
            style={{ position: "absolute", width: 1, height: 1, opacity: 0, overflow: "hidden" }}
          />
        </label>
      </div>
      {!recordable && (
        <p style={{ fontSize: "0.85em", color: "#666" }}>
          Recording needs HTTPS: open this page&apos;s https:// address (see the README), or record
          with your phone&apos;s voice memo app and choose the file.
        </p>
      )}

      {(waiting.length > 0 || parked.length > 0) && (
        <section>
          <h2 style={{ fontSize: "1em" }}>Outbox</h2>
          {waiting.length > 0 && <p>{waiting.length} waiting to send</p>}
          {parked.map((d) => (
            <p key={d.client_id} style={{ color: "#b00" }}>
              {d.title ?? d.kind} was refused: {d.error}{" "}
              <button onClick={() => void discard(d.client_id)}>Discard</button>
            </p>
          ))}
        </section>
      )}

      <section>
        <h2 style={{ fontSize: "1em" }}>Recent</h2>
        {items.map((i) => (
          <div key={i.id} style={{ borderTop: "1px solid #ddd", padding: "0.5rem 0" }}>
            <div style={{ fontSize: "0.85em", color: "#666" }}>
              {i.kind} · {i.processing_state}
              {i.language ? ` · ${i.language}` : ""}
              {i.title ? ` · ${i.title}` : ""}
            </div>
            <div style={{ whiteSpace: "pre-wrap" }}>
              {secured && (i.transcript || i.body)
                ? "🔒 encrypted"
                : i.kind === "voice"
                  ? i.transcript ?? "…"
                  : i.body ?? ""}
            </div>
          </div>
        ))}
      </section>
    </main>
  );
}
