"use client";
import {
  AudioLines, Bell, ChevronDown, Image as ImageIcon, Loader2, Mic, Paperclip, Radio, Send, Settings2, Sparkles, Square, X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { DefaultModels, Space, UsableModel } from "../lib/api";
import { friendly, quickPicks } from "../lib/dates";
import { canGoLive, LiveSession, newAudioContext, startLive } from "../lib/live";
import { Audio, queue } from "../lib/outbox";
import { canRecord, formatClock, LANGUAGES, startRecorder } from "../lib/recorder";
import { AiFix } from "./AiFix";
import { colorOf, ModelSelect, modelLabel, Popover, useStored, useToast } from "./ui";

type Attachment = { id: string; file: File; preview?: string };
type LiveState = "off" | "starting" | "on" | "finishing" | "review";
type Take = { stop: () => Promise<Audio | null>; level: () => number; stream: MediaStream; startedAt: Date };

const URL_ONLY = /^https?:\/\/\S+$/i;
const TAG = /(^|\s)#([\p{L}\p{N}_-]{1,40})/gu;

export function tagsIn(text: string): string[] {
  return [...new Set([...text.matchAll(TAG)].map((m) => m[2]))];
}

export function Composer({
  space,
  spaces,
  models,
  defaults,
  online,
  autoFocus,
  onQueued,
  onSettings,
  initialText,
}: {
  space: Space | null;
  spaces: Space[];
  models: UsableModel[];
  defaults: DefaultModels;
  online: boolean;
  autoFocus?: boolean;
  onQueued: () => void;
  onSettings: () => void;
  initialText?: string;
}) {
  const toast = useToast();
  const [text, setText] = useState(initialText ?? "");
  const [targetId, setTargetId] = useState<string>("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [remind, setRemind] = useState<{ at: Date; hasTime: boolean } | null>(null);
  const [showFix, setShowFix] = useStored("show_fix", false);
  const [language, setLanguage] = useStored("speech_language", "");
  const [recModel, setRecModel] = useStored("record_model", "");
  const [liveModel, setLiveModel] = useStored("live_model", "");
  const [dragging, setDragging] = useState(false);
  const [recordable, setRecordable] = useState(false);
  const [liveReady, setLiveReady] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState<number[]>(Array(14).fill(0));
  const [recording, setRecording] = useState(false);
  const take = useRef<Take | null>(null);
  // Live mode: final text is editable while it grows; the partial tail is shown greyed.
  const [live, setLive] = useState<LiveState>("off");
  const [liveText, setLiveText] = useState("");
  const [livePartial, setLivePartial] = useState("");
  const [liveError, setLiveError] = useState("");
  const [liveLang, setLiveLang] = useState("");
  const liveSession = useRef<{ session: LiveSession | null; take: Take; audio: Audio | null } | null>(null);
  const [showLiveFix, setShowLiveFix] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);

  const target = spaces.find((s) => s.id === targetId) ?? space ?? spaces[0] ?? null;
  const speechModels = models.filter((m) => m.kind === "speech");
  const liveModels = speechModels.filter((m) => m.live);
  const recRef = speechModels.some((m) => m.ref === recModel) ? recModel : "";
  const liveRef = liveModels.some((m) => m.ref === liveModel) ? liveModel : "";

  useEffect(() => {
    setRecordable(canRecord());
    setLiveReady(canRecord() && canGoLive());
  }, []);
  useEffect(() => setTargetId(""), [space?.id]);

  // Grow the box with its text.
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.5)}px`;
  }, [text]);

  // Timer and meter while the microphone is on.
  useEffect(() => {
    if (!recording && live !== "on") return;
    const t = setInterval(() => {
      const cur = take.current ?? liveSession.current?.take;
      if (!cur) return;
      setElapsed(Date.now() - cur.startedAt.getTime());
      setLevel((l) => [...l.slice(1), cur.level()]);
    }, 90);
    return () => clearInterval(t);
  }, [recording, live]);

  useEffect(() => () => attachments.forEach((a) => a.preview && URL.revokeObjectURL(a.preview)), []); // eslint-disable-line

  function addFiles(files: FileList | File[] | null) {
    if (!files) return;
    const list = Array.from(files).map((file) => ({
      id: `${file.name}-${file.size}-${Math.random()}`,
      file,
      preview: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
    }));
    setAttachments((a) => [...a, ...list]);
  }

  async function dump() {
    if (!target) return;
    const body = text.trim();
    if (!body && !attachments.length) return;
    const extra = {
      tags: tagsIn(body),
      ...(remind ? { remind_at: remind.at.toISOString(), remind_has_time: remind.hasTime } : {}),
    };
    try {
      if (attachments.length) {
        for (const [i, a] of attachments.entries()) {
          const kind = a.file.type.startsWith("image/") ? "image" : a.file.type.startsWith("audio/") ? "voice" : "file";
          await queue({
            space_id: target.id,
            kind,
            title: kind === "voice" ? a.file.name : undefined,
            body: i === 0 && kind !== "voice" && body ? body : undefined,
            language: kind === "voice" ? language || undefined : undefined,
            model: kind === "voice" ? recRef || undefined : undefined,
            audio: { data: await a.file.arrayBuffer(), type: a.file.type || "application/octet-stream", name: a.file.name },
          });
        }
        // The note rides on the first image or file; a recording can't carry one, so it goes alone.
        const noteTaken = attachments[0] && !attachments[0].file.type.startsWith("audio/");
        if (body && !noteTaken) await queue({ space_id: target.id, kind: "text", body, ...extra });
      } else if (URL_ONLY.test(body)) {
        await queue({ space_id: target.id, kind: "link", source_url: body, ...extra });
      } else {
        await queue({ space_id: target.id, kind: "text", body, ...extra });
      }
    } catch (e) {
      toast({ text: `Not saved: ${e instanceof Error ? e.message : e}`, error: true });
      return;
    }
    attachments.forEach((a) => a.preview && URL.revokeObjectURL(a.preview));
    setText("");
    setAttachments([]);
    setRemind(null);
    onQueued();
    toast({ text: online ? `Dumped in ${target.name}` : "Saved on this device. It will sync when you're back online." });
    area.current?.focus();
  }

  async function openMic(): Promise<MediaStream | null> {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      toast({ text: `The microphone is not available: ${e instanceof Error ? e.message : e}`, error: true });
      return null;
    }
  }

  async function toggleRecording() {
    if (recording) {
      setRecording(false);
      const cur = take.current;
      take.current = null;
      const audio = await cur?.stop();
      cur?.stream.getTracks().forEach((t) => t.stop());
      if (cur && audio && target) {
        await queue({
          space_id: target.id,
          kind: "voice",
          title: `Recording ${cur.startedAt.toLocaleString()}`,
          language: language || undefined,
          model: recRef || undefined,
          audio,
        });
        onQueued();
        toast({ text: `Recording saved (${formatClock(Date.now() - cur.startedAt.getTime())}). It will be transcribed.` });
      }
      return;
    }
    if (!target) return;
    const stream = await openMic();
    if (!stream) return;
    const startedAt = new Date();
    const rec = startRecorder(stream, startedAt);
    take.current = { ...rec, stream, startedAt };
    setElapsed(0);
    setRecording(true);
  }

  // Live: record as usual and stream the same microphone to speech to text. The recording is
  // kept either way, so if live text fails the take can still be saved and transcribed later.
  async function startLiveTake() {
    if (!target || live !== "off") return;
    const ctx = newAudioContext(); // before any await (iOS)
    setLive("starting");
    setLiveText("");
    setLivePartial("");
    setLiveError("");
    setLiveLang("");
    setShowLiveFix(false);
    const stream = await openMic();
    if (!stream) {
      void ctx.close();
      setLive("off");
      return;
    }
    const startedAt = new Date();
    const rec = startRecorder(stream, startedAt);
    const entry = { session: null as LiveSession | null, take: { ...rec, stream, startedAt }, audio: null as Audio | null };
    liveSession.current = entry;
    setElapsed(0);
    setLive("on");
    try {
      entry.session = await startLive(
        ctx,
        stream,
        language,
        {
          onPartial: setLivePartial,
          onFinal: (t, info) => {
            if (info.language) setLiveLang(info.language);
            if (t) setLiveText((prev) => (prev.trim() ? `${prev.replace(/\s+$/, "")} ${t}` : t));
          },
          onError: (m) => setLiveError(m),
        },
        liveRef || undefined,
      );
    } catch (e) {
      setLiveError(`Live text could not start: ${e instanceof Error ? e.message : e}`);
    }
  }

  async function stopLiveTake() {
    const cur = liveSession.current;
    if (!cur || live !== "on") return;
    setLive("finishing");
    const [audio] = await Promise.all([cur.take.stop(), cur.session?.stop()]);
    cur.take.stream.getTracks().forEach((t) => t.stop());
    cur.audio = audio;
    setLivePartial("");
    setLive("review");
  }

  async function saveLiveTake() {
    const cur = liveSession.current;
    if (!cur?.audio || !target) return;
    const t = liveText.trim();
    await queue({
      space_id: target.id,
      kind: "voice",
      title: `Recording ${cur.take.startedAt.toLocaleString()}`,
      language: language || liveLang || undefined,
      transcript: t || undefined, // empty: let the server transcribe the recording
      model: recRef || undefined,
      tags: tagsIn(t),
      audio: cur.audio,
    });
    discardLiveTake();
    onQueued();
    toast({ text: t ? "Saved with your text" : "Saved; the server will transcribe it" });
  }

  function discardLiveTake() {
    const cur = liveSession.current;
    liveSession.current = null;
    cur?.session?.cancel();
    cur?.take.stream.getTracks().forEach((t) => t.stop());
    void cur?.take.stop();
    setLive("off");
    setLiveText("");
    setLivePartial("");
    setLiveError("");
  }

  const canSend = !!target && (!!text.trim() || attachments.length > 0);
  const voiceSummary = [LANGUAGES.find((l) => l.code === language)?.label.split(" ").pop(), recRef ? modelLabel(models, recRef).split(" · ")[0] : ""]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      className={`composer${dragging ? " dragging" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        addFiles(e.dataTransfer.files);
      }}
    >
      <textarea
        ref={area}
        autoFocus={autoFocus}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => {
          if (e.clipboardData.files.length) {
            e.preventDefault();
            addFiles(e.clipboardData.files);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void dump();
          }
        }}
        placeholder={`Dump anything into ${target?.name ?? "…"}: a thought, a link, #tags, or drop files`}
        rows={2}
        aria-label="What's on your mind"
      />

      {attachments.length > 0 && (
        <div className="attachments">
          {attachments.map((a) => (
            <div key={a.id} className="attachment">
              {a.preview ? <img src={a.preview} alt="" /> : <Paperclip size={16} style={{ margin: "0 4px" }} />}
              <span className="name">{a.file.name}</span>
              <button className="btn ghost icon-btn sm" aria-label={`Remove ${a.file.name}`}
                onClick={() => setAttachments((all) => all.filter((x) => x.id !== a.id))}>
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}

      {(remind || tagsIn(text).length > 0) && (
        <div className="composer-meta">
          {remind && (
            <span className="chip accent">
              <Bell size={12} /> {friendly(remind.at.toISOString(), remind.hasTime)}
              <X size={12} style={{ cursor: "pointer" }} onClick={() => setRemind(null)} />
            </span>
          )}
          {tagsIn(text).map((t) => (
            <span key={t} className="chip tag">#{t}</span>
          ))}
        </div>
      )}

      {showFix && (
        <AiFix text={text} setText={setText} models={models} defaultRef={defaults.fix} language={language || undefined}
          online={online} onClose={() => setShowFix(false)} onSettings={onSettings} />
      )}

      {live !== "off" && (
        <div className="live">
          <div className="live-head">
            {live === "on" && <span className="rec-dot" />}
            {live === "starting" && "Starting…"}
            {live === "on" && <>Listening · {formatClock(elapsed)} · fix the text any time</>}
            {live === "finishing" && "Finishing the last words…"}
            {live === "review" && "Check the text, then save. The recording is kept with it."}
            {liveLang && <span className="chip">{liveLang}</span>}
            <span className="spacer" />
            {live === "on" && <Meter levels={level} />}
          </div>
          <textarea
            value={liveText}
            onChange={(e) => setLiveText(e.target.value)}
            placeholder={live === "review" ? "No text: saving lets the server transcribe the recording" : "Speak…"}
            style={{ border: 0, outline: "none", width: "100%", resize: "vertical", background: "transparent", display: "block" }}
          />
          {livePartial && <div className="partial">{livePartial}</div>}
          {liveError && (
            <div className="banner error" style={{ margin: "0 12px 10px" }}>
              {liveError} The recording continues; save it and the server will transcribe it.
            </div>
          )}
          {live === "review" && showLiveFix && (
            <AiFix text={liveText} setText={setLiveText} models={models} defaultRef={defaults.fix} language={language || liveLang || undefined}
              online={online} onClose={() => setShowLiveFix(false)} onSettings={onSettings} />
          )}
          {live === "review" && (
            <div className="row" style={{ padding: "8px 12px 12px" }}>
              <button className="btn primary" onClick={() => void saveLiveTake()} disabled={!liveSession.current?.audio}>
                Save
              </button>
              {!showLiveFix && (
                <button className="btn" onClick={() => setShowLiveFix(true)} disabled={!liveText.trim()}>
                  <Sparkles size={14} /> AI fix
                </button>
              )}
              <span className="spacer" />
              <button className="btn ghost danger" onClick={discardLiveTake}>Discard</button>
            </div>
          )}
        </div>
      )}

      <div className="composer-bar">
        <button
          className={`btn ${recording ? "recording" : ""}`}
          onClick={() => void toggleRecording()}
          disabled={!recordable || !target || live !== "off"}
          title={recordable ? (recording ? "Stop and save" : "Record a voice note") : "Recording needs HTTPS (or localhost)"}
        >
          {recording ? <Square size={14} fill="currentColor" /> : <Mic size={15} />}
          {recording ? formatClock(elapsed) : <span className="desktop-only">Record</span>}
        </button>
        <button
          className={`btn ${live === "on" ? "recording" : ""}`}
          onClick={() => void (live === "on" ? stopLiveTake() : startLiveTake())}
          disabled={!liveReady || !online || !target || recording || (live !== "off" && live !== "on")}
          title={!liveReady ? "Live text needs HTTPS and a recent browser" : !online ? "Live text needs the network" : "See the text while you speak"}
        >
          {live === "finishing" ? <Loader2 size={14} className="spin" /> : live === "on" ? <Square size={14} fill="currentColor" /> : <Radio size={15} />}
          <span className="desktop-only">{live === "on" ? "Stop" : "Live"}</span>
        </button>
        <Popover
          up
          trigger={(_, toggle) => (
            <button className="btn ghost sm" onClick={toggle} title="Language and speech models">
              <AudioLines size={14} /> <span className="desktop-only">{voiceSummary || "Voice"}</span> <ChevronDown size={12} />
            </button>
          )}
        >
          {() => (
            <div style={{ display: "grid", gap: 10, padding: 8, width: 280 }}>
              <label className="field">
                Spoken language
                <select className="select" value={language} onChange={(e) => setLanguage(e.target.value)}>
                  {LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
                </select>
              </label>
              <label className="field">
                Recording model
                <ModelSelect wide models={speechModels} value={recRef} onChange={setRecModel}
                  placeholder={defaults.record ? `Default (${modelLabel(models, defaults.record)})` : "Server default"} />
              </label>
              <label className="field">
                Live text model
                <ModelSelect wide models={liveModels} value={liveRef} onChange={setLiveModel}
                  placeholder={defaults.live ? `Default (${modelLabel(models, defaults.live)})` : "Server default"} />
              </label>
              <button className="btn ghost sm" onClick={onSettings}><Settings2 size={13} /> Manage models</button>
            </div>
          )}
        </Popover>
        <span className="desktop-only" style={{ width: 1, height: 20, background: "var(--border)", margin: "0 2px" }} />
        {/* A label around a visually hidden input opens the picker on every browser (iOS too). */}
        <label className="btn ghost icon-btn" title="Add photos" aria-label="Add photos">
          <ImageIcon size={16} />
          <input type="file" accept="image/*" multiple className="visually-hidden"
            onChange={(e) => (addFiles(e.target.files), (e.target.value = ""))} />
        </label>
        <label className="btn ghost icon-btn" title="Attach files" aria-label="Attach files">
          <Paperclip size={16} />
          <input type="file" multiple className="visually-hidden" onChange={(e) => (addFiles(e.target.files), (e.target.value = ""))} />
        </label>
        <Popover
          up
          trigger={(_, toggle) => (
            <button className={`btn ghost icon-btn${remind ? " accent" : ""}`} onClick={toggle} title="Remind me" aria-label="Remind me">
              <Bell size={16} color={remind ? "var(--accent)" : undefined} />
            </button>
          )}
        >
          {(close) => (
            <div>
              {quickPicks().map((p) => (
                <button key={p.label} className="menu-item" onClick={() => (setRemind({ at: p.at, hasTime: p.hasTime }), close())}>
                  {p.label}
                  <span className="hint">{friendly(p.at.toISOString(), true)}</span>
                </button>
              ))}
              <div style={{ padding: "6px 8px" }}>
                <input type="datetime-local" className="input" onChange={(e) => e.target.value && setRemind({ at: new Date(e.target.value), hasTime: true })} />
              </div>
            </div>
          )}
        </Popover>
        <button className={`btn ghost icon-btn${showFix ? " on" : ""}`} onClick={() => setShowFix(!showFix)} title="AI fix" aria-label="AI fix"
          style={showFix ? { color: "var(--accent)", background: "var(--accent-soft)" } : undefined}>
          <Sparkles size={16} />
        </button>
        <span className="spacer" />
        {spaces.length > 1 && (
          <Popover
            up
            align="right"
            trigger={(_, toggle) => (
              <button className="btn ghost sm" onClick={toggle} title="Space to dump into">
                <span className="dot" style={{ background: colorOf(target?.color) }} />
                <span className="desktop-only">{target?.name}</span>
                <ChevronDown size={12} />
              </button>
            )}
          >
            {(close) => spaces.map((s) => (
              <button key={s.id} className="menu-item" onClick={() => (setTargetId(s.id), close())}>
                <span className="dot" style={{ background: colorOf(s.color) }} /> {s.kind === "secured" ? "🔒 " : ""}{s.name}
              </button>
            ))}
          </Popover>
        )}
        <button className="btn primary" onClick={() => void dump()} disabled={!canSend} title="Dump it (⌘↵)">
          <Send size={14} /> <span className="desktop-only">Dump</span>
        </button>
      </div>

      {!recordable && (
        <div className="small muted" style={{ padding: "0 16px 10px" }}>
          Recording needs the https:// address. You can still attach audio files.
        </div>
      )}
    </div>
  );
}

function Meter({ levels }: { levels: number[] }) {
  return (
    <span className="meter" aria-hidden>
      {levels.map((l, i) => (
        <i key={i} style={{ height: `${Math.max(3, l * 18)}px` }} />
      ))}
    </span>
  );
}
