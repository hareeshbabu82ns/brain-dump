// Recording from the microphone (MediaRecorder), kept as a file for the outbox.
import type { Audio } from "./outbox";

// Spoken language, passed to speech to text as a hint. "Auto" lets indic-speak detect it, but its
// detector can take accented English for Telugu; picking a language skips detection.
// Telugu also covers Telugu mixed with English.
export const LANGUAGES = [
  { code: "", label: "Auto-detect" },
  { code: "en", label: "English" },
  { code: "te", label: "తెలుగు Telugu" },
  { code: "hi", label: "हिन्दी Hindi" },
];

/** The microphone needs a secure context (HTTPS or localhost) and MediaRecorder. */
export function canRecord(): boolean {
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

/** One take from the microphone. stop() resolves with the audio (null if empty). level() gives
 * the input loudness 0..1 for a meter. */
export function startRecorder(stream: MediaStream, startedAt: Date) {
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

  let analyser: AnalyserNode | null = null;
  let ctx: AudioContext | null = null;
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    ctx = new Ctx();
    analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    ctx.createMediaStreamSource(stream).connect(analyser);
  } catch {}
  const buf = new Uint8Array(128);

  return {
    stop: () => {
      if (rec.state !== "inactive") rec.stop();
      void ctx?.close().catch(() => {});
      return stopped;
    },
    level: () => {
      if (!analyser) return 0;
      analyser.getByteTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      return Math.min(1, peak / 64);
    },
  };
}

export function formatClock(ms: number) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
