"use client";
import { useEffect, useRef, useState } from "react";
import { canGoLive, LiveSession, newAudioContext, startLive } from "../lib/live";
import { Audio, discard, Dump, onOutboxChange, pending, queue } from "../lib/outbox";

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

// One take from the microphone, kept as a file. stop() resolves with the audio (null if empty).
function startRecorder(stream: MediaStream, startedAt: Date) {
  const { mimeType, ext } = recorderType();
  const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise<Audio | null>((resolve) => {
    rec.onstop = async () => {
      const type = rec.mimeType || mimeType || "audio/webm";
      const blob = new Blob(chunks, { type });
      if (!blob.size) return resolve(null);
      const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
      resolve({ data: await blob.arrayBuffer(), type, name: `recording-${stamp}${ext}` });
    };
  });
  rec.start(1000); // timeslices, so a long take is not one huge buffer at the end
  return {
    stop: () => {
      if (rec.state !== "inactive") rec.stop();
      return stopped;
    },
  };
}

type LiveState = "off" | "starting" | "on" | "finishing" | "review";

export default function Home() {
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [space, setSpace] = useState("");
  const [language, setLanguage] = useState("");
  const [text, setText] = useState("");
  const [recordable, setRecordable] = useState(false);
  const [recording, setRecording] = useState(false);
  const [outbox, setOutbox] = useState<Dump[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const recorder = useRef<{ stop: () => Promise<Audio | null>; startedAt: Date } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [online, setOnline] = useState(true);
  const [liveReady, setLiveReady] = useState(false);
  // Live mode: final text is editable while it grows; the partial tail is shown greyed.
  const [live, setLive] = useState<LiveState>("off");
  const [liveText, setLiveText] = useState("");
  const [livePartial, setLivePartial] = useState("");
  const [liveError, setLiveError] = useState("");
  const [liveLang, setLiveLang] = useState("");
  const liveTake = useRef<{ session: LiveSession | null; recorder: { stop: () => Promise<Audio | null> };
    stream: MediaStream; startedAt: Date; audio: Audio | null } | null>(null);
  // Editing a saved item's text (Recent).
  const [editing, setEditing] = useState<{ id: string; text: string; field: "transcript" | "body" } | null>(null);
  const [editError, setEditError] = useState("");

  useEffect(() => {
    setRecordable(canRecord());
    setLiveReady(canRecord() && canGoLive());
    setOnline(navigator.onLine);
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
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
    const off = onOutboxChange(refresh);
    return () => {
      off();
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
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
      setRecording(false);
      const take = recorder.current;
      recorder.current = null;
      const audio = await take?.stop();
      if (take && audio) await queueAudio(audio.data, audio.type, audio.name, `Recording ${take.startedAt.toLocaleString()}`);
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
    const startedAt = new Date();
    const take = startRecorder(stream, startedAt);
    recorder.current = {
      startedAt,
      stop: async () => {
        const audio = await take.stop();
        stream.getTracks().forEach((t) => t.stop());
        return audio;
      },
    };
    setRecording(true);
  }

  // Live: record as usual and stream the same microphone to speech to text. The recording is
  // kept either way, so if live text fails the take can still be saved and transcribed later.
  async function startLiveTake() {
    if (!space || live !== "off") return;
    const ctx = newAudioContext(); // before any await (iOS)
    setLive("starting");
    setLiveText("");
    setLivePartial("");
    setLiveError("");
    setLiveLang("");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      void ctx.close();
      setLive("off");
      alert(`The microphone is not available: ${e instanceof Error ? e.message : e}`);
      return;
    }
    const startedAt = new Date();
    const take = { session: null as LiveSession | null, recorder: startRecorder(stream, startedAt), stream, startedAt,
      audio: null as Audio | null };
    liveTake.current = take;
    setLive("on");
    try {
      take.session = await startLive(ctx, stream, language, {
        onPartial: setLivePartial,
        onFinal: (t, info) => {
          if (info.language) setLiveLang(info.language);
          if (t) setLiveText((prev) => (prev.trim() ? `${prev.replace(/\s+$/, "")} ${t}` : t));
        },
        onError: (m) => setLiveError(m),
      });
    } catch (e) {
      setLiveError(`Live text could not start: ${e instanceof Error ? e.message : e}`);
    }
  }

  async function stopLiveTake() {
    const take = liveTake.current;
    if (!take || live !== "on") return;
    setLive("finishing");
    const [audio] = await Promise.all([take.recorder.stop(), take.session?.stop()]);
    take.stream.getTracks().forEach((t) => t.stop());
    take.audio = audio;
    setLivePartial("");
    setLive("review");
  }

  async function saveLiveTake() {
    const take = liveTake.current;
    if (!take?.audio) return;
    const text = liveText.trim();
    await queue({
      space_id: space,
      kind: "voice",
      title: `Recording ${take.startedAt.toLocaleString()}`,
      language: language || liveLang || undefined,
      transcript: text || undefined, // empty: let the server transcribe the recording
      audio: take.audio,
    });
    discardLiveTake();
  }

  function discardLiveTake() {
    const take = liveTake.current;
    liveTake.current = null;
    take?.session?.cancel();
    take?.stream.getTracks().forEach((t) => t.stop());
    void take?.recorder.stop();
    setLive("off");
    setLiveText("");
    setLivePartial("");
    setLiveError("");
  }

  async function saveEdit() {
    if (!editing) return;
    setEditError("");
    try {
      const res = await fetch(`/api/items/${editing.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [editing.field]: editing.text }),
      });
      if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
      setItems((all) =>
        all.map((i) => (i.id === editing.id ? { ...i, [editing.field]: editing.text, processing_state:
          editing.field === "transcript" ? "ready" : i.processing_state } : i)),
      );
      setEditing(null);
    } catch (e) {
      setEditError(`Not saved (needs the network): ${e instanceof Error ? e.message : e}`);
    }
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
          disabled={!recordable || !space || live !== "off"}
          title={recordable ? "" : "Recording needs HTTPS (or localhost). Choose an audio file instead."}
        >
          {recording ? "■ Stop" : "● Record"}
        </button>
        <button
          onClick={() => void (live === "on" ? stopLiveTake() : startLiveTake())}
          disabled={!liveReady || !online || !space || recording || (live !== "off" && live !== "on")}
          title={
            !liveReady
              ? "Live text needs HTTPS and a recent browser. Use Record instead."
              : !online
                ? "Live text needs the network. Record works offline."
                : "See the text while you speak, fix it, then save"
          }
        >
          {live === "on" ? "■ Stop live" : live === "finishing" ? "Finishing…" : "◉ Live"}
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

      {live !== "off" && (
        <section style={{ border: "1px solid #ccc", borderRadius: 6, padding: "0.5rem", margin: "1rem 0" }}>
          <div style={{ fontSize: "0.85em", color: "#666" }}>
            {live === "starting" && "Starting…"}
            {live === "on" && "● Listening. Fix the text any time."}
            {live === "finishing" && "Finishing the last words…"}
            {live === "review" && "Check the text, then save. The recording is saved with it."}
            {liveLang ? ` · ${liveLang}` : ""}
          </div>
          <textarea
            value={liveText}
            onChange={(e) => setLiveText(e.target.value)}
            placeholder={live === "review" ? "No text: saving lets the server transcribe the recording" : "Speak…"}
            rows={5}
            style={{ display: "block", width: "100%", margin: "0.5rem 0" }}
          />
          {livePartial && <div style={{ color: "#999", fontStyle: "italic" }}>{livePartial}</div>}
          {liveError && (
            <p style={{ color: "#b00", fontSize: "0.85em" }}>
              {liveError} The recording continues; save it and the server will transcribe what is missing
              {liveText.trim() ? " (clear the text to have it transcribe everything)" : ""}.
            </p>
          )}
          {live === "review" && (
            <div style={{ display: "flex", gap: "0.5rem" }}>
              <button onClick={() => void saveLiveTake()} disabled={!liveTake.current?.audio}>
                Save
              </button>
              <button onClick={discardLiveTake}>Discard</button>
            </div>
          )}
        </section>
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
        {editError && <p style={{ color: "#b00" }}>{editError}</p>}
        {items.map((i) => {
          const field = i.kind === "voice" ? "transcript" : "body";
          const editable = i.kind === "voice" || i.kind === "text";
          return (
            <div key={i.id} style={{ borderTop: "1px solid #ddd", padding: "0.5rem 0" }}>
              <div style={{ fontSize: "0.85em", color: "#666" }}>
                {i.kind} · {i.processing_state}
                {i.language ? ` · ${i.language}` : ""}
                {i.title ? ` · ${i.title}` : ""}
                {editable && editing?.id !== i.id && (
                  <button
                    style={{ marginLeft: "0.5rem", fontSize: "0.9em" }}
                    onClick={() => {
                      setEditError("");
                      // Secured text arrives encrypted, so it starts empty: type the replacement.
                      setEditing({ id: i.id, field, text: secured ? "" : (i[field] ?? "") });
                    }}
                  >
                    Edit
                  </button>
                )}
              </div>
              {editing?.id === i.id ? (
                <div>
                  <textarea
                    value={editing.text}
                    onChange={(e) => setEditing({ ...editing, text: e.target.value })}
                    placeholder={secured ? "Encrypted: type the replacement text" : ""}
                    rows={4}
                    style={{ display: "block", width: "100%", margin: "0.25rem 0" }}
                  />
                  <button onClick={() => void saveEdit()}>Save</button>{" "}
                  <button onClick={() => setEditing(null)}>Cancel</button>
                </div>
              ) : (
                <div style={{ whiteSpace: "pre-wrap" }}>
                  {secured && (i.transcript || i.body)
                    ? "🔒 encrypted"
                    : i.kind === "voice"
                      ? i.transcript ?? "…"
                      : i.body ?? ""}
                </div>
              )}
            </div>
          );
        })}
      </section>
    </main>
  );
}
