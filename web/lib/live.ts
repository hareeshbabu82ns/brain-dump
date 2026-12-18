// Live speech to text: streams the microphone as 16 kHz PCM16 over a WebSocket (/api/live,
// relayed by the API to indic-speak) and reports partial text (the words still being heard,
// which may change) and final text (committed at each pause, never changes).

export type FinalInfo = { language?: string; model?: string; route?: string };

export type LiveHandlers = {
  onPartial: (text: string) => void;
  onFinal: (text: string, info: FinalInfo) => void;
  onError: (message: string) => void;
};

export type LiveSession = {
  /** Stop sending audio and wait (up to 15 s) for the last final text. */
  stop: () => Promise<void>;
  /** Drop everything at once. */
  cancel: () => void;
};

/** Live mode needs the microphone through an AudioWorklet, WebSockets and the network. */
export function canGoLive(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext &&
    typeof AudioWorkletNode !== "undefined" &&
    typeof WebSocket !== "undefined" &&
    navigator.onLine
  );
}

/** Create the AudioContext inside the click handler, before any await: iOS only lets a
 * context start from a user gesture. */
export function newAudioContext(): AudioContext {
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  return new Ctx();
}

export async function startLive(
  ctx: AudioContext,
  stream: MediaStream,
  language: string,
  h: LiveHandlers,
  model?: string,
): Promise<LiveSession> {
  await ctx.resume();
  await ctx.audioWorklet.addModule("/pcm-worklet.js");
  const outRate = ctx.sampleRate >= 16000 ? 16000 : ctx.sampleRate;
  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, "pcm-capture", { processorOptions: { outRate } });
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(node).connect(mute).connect(ctx.destination); // Safari only runs connected nodes

  const proto = location.protocol === "https:" ? "wss" : "ws";
  const params = new URLSearchParams({ language: language || "auto", sample_rate: String(outRate) });
  if (model) params.set("model", model);
  const ws = new WebSocket(`${proto}://${location.host}/api/live?${params}`);
  ws.binaryType = "arraybuffer";

  const waiting: ArrayBuffer[] = []; // audio captured before the socket opened
  let finished = false;
  let failed = false;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((r) => (resolveDone = r));
  let resolveFlushed: () => void = () => {};
  const flushed = new Promise<void>((r) => (resolveFlushed = r));

  const fail = (message: string) => {
    if (finished || failed) return;
    failed = true;
    h.onError(message);
    resolveDone();
  };

  node.port.onmessage = (e: MessageEvent) => {
    if (e.data === "flushed") return resolveFlushed();
    if (ws.readyState === WebSocket.OPEN) ws.send(e.data);
    else if (ws.readyState === WebSocket.CONNECTING) waiting.push(e.data);
  };
  ws.onopen = () => {
    for (const b of waiting.splice(0)) ws.send(b);
  };
  ws.onmessage = (e: MessageEvent) => {
    let msg: { type: string; text?: string; message?: string } & FinalInfo;
    try {
      msg = JSON.parse(e.data as string);
    } catch {
      return;
    }
    if (msg.type === "partial") h.onPartial(msg.text ?? "");
    else if (msg.type === "final") {
      h.onPartial("");
      h.onFinal(msg.text ?? "", { language: msg.language, model: msg.model, route: msg.route });
    } else if (msg.type === "error") fail(msg.message ?? "speech to text failed");
    else if (msg.type === "done") {
      finished = true;
      resolveDone();
    }
  };
  ws.onerror = () => fail("Live text is not available (connection failed).");
  ws.onclose = (e) => {
    if (!finished) fail(e.reason || "Live text stopped: the connection closed.");
  };

  const release = () => {
    source.disconnect();
    node.disconnect();
    void ctx.close().catch(() => {});
  };

  return {
    async stop() {
      node.port.postMessage("flush");
      await Promise.race([flushed, new Promise((r) => setTimeout(r, 300))]);
      release();
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "stop" }));
      else if (ws.readyState === WebSocket.CONNECTING) ws.addEventListener("open", () => ws.send(JSON.stringify({ type: "stop" })));
      await Promise.race([done, new Promise((r) => setTimeout(r, 15000))]);
      finished = true;
      ws.close();
    },
    cancel() {
      finished = true;
      release();
      ws.close();
    },
  };
}
