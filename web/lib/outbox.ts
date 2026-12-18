// Offline outbox: dumps are saved in IndexedDB first, then sent when the server is reachable.
// Each entry keeps its client id, so a resend never makes a duplicate on the server.
import { openDB } from "idb";
import { activityHeaders, announceAuth, authCodeOf } from "./session";

// Audio is kept as an ArrayBuffer, not a Blob: older Safari cannot store Blobs in IndexedDB.
export type Audio = { data: ArrayBuffer; type: string; name: string };

export type Dump = {
  client_id: string;
  device_id: string;
  space_id: string;
  kind: "text" | "link" | "voice" | "image" | "file";
  title?: string;
  body?: string;
  source_url?: string;
  language?: string;
  transcript?: string; // live mode: the text the user checked; the server skips speech to text
  audio?: Audio; // a recording, or any picked file (image, document) for kind image/file
  model?: string; // speech model reference for a recording; the server's default when left out
  tags?: string[];
  remind_at?: string;
  remind_has_time?: boolean;
  due_at?: string;
  due_has_time?: boolean;
  flag?: string;
  status?: string;
  created?: string; // when it was dumped on this device (shown while it waits)
  error?: string; // the server refused it for good; kept so nothing is lost silently
};

const db = () =>
  openDB("braindump", 2, {
    upgrade(d, old) {
      if (old < 1) d.createObjectStore("outbox", { keyPath: "client_id" });
      if (old < 2) d.createObjectStore("cache"); // last answers of list calls, for offline reading
    },
  });

/** Keep the last answer for a key (a list view), to show when offline. */
export async function cachePut(key: string, value: unknown) {
  try {
    await (await db()).put("cache", value, key);
  } catch {}
}

export async function cacheGet<T>(key: string): Promise<T | undefined> {
  try {
    return (await (await db()).get("cache", key)) as T | undefined;
  } catch {
    return undefined;
  }
}

// crypto.randomUUID only exists in secure contexts (HTTPS or localhost), and the app is also
// opened over plain HTTP on the LAN. getRandomValues works everywhere.
export function uuid(): string {
  if (typeof crypto.randomUUID === "function" && window.isSecureContext) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function deviceId(): string {
  let id = localStorage.getItem("device_id");
  if (!id) {
    id = `web-${uuid()}`;
    localStorage.setItem("device_id", id);
  }
  return id;
}

const listeners = new Set<() => void>();
export function onOutboxChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const changed = () => listeners.forEach((fn) => fn());

export async function queue(d: Omit<Dump, "client_id" | "device_id">) {
  const entry: Dump = { ...d, client_id: uuid(), device_id: deviceId(), created: new Date().toISOString() };
  await (await db()).put("outbox", entry);
  changed();
  void flush();
  return entry;
}

export async function pending(): Promise<Dump[]> {
  return (await (await db()).getAll("outbox")) as Dump[];
}

export async function discard(clientId: string) {
  await (await db()).delete("outbox", clientId);
  changed();
}

function send(entry: Dump): Promise<Response> {
  if (entry.audio) {
    const form = new FormData();
    form.append("space_id", entry.space_id);
    form.append("device_id", entry.device_id);
    form.append("client_id", entry.client_id);
    form.append("kind", entry.kind === "voice" || entry.kind === "image" ? entry.kind : "file");
    if (entry.title) form.append("title", entry.title);
    if (entry.language) form.append("language", entry.language);
    if (entry.transcript) form.append("transcript", entry.transcript);
    if (entry.body) form.append("body", entry.body);
    if (entry.model) form.append("model", entry.model);
    form.append("file", new Blob([entry.audio.data], { type: entry.audio.type }), entry.audio.name);
    return fetch("/api/items/upload", { method: "POST", body: form, headers: activityHeaders() });
  }
  const { audio: _a, error: _e, language: _l, transcript: _t, model: _m, created: _c, ...item } = entry;
  return fetch("/api/items", {
    method: "POST",
    headers: { "content-type": "application/json", ...activityHeaders() },
    body: JSON.stringify(item),
  });
}

let running: Promise<void> | null = null;

/** Send everything waiting. One run at a time; stops at the first network or server error. */
export function flush(): Promise<void> {
  running ??= (async () => {
    try {
      const store = await db();
      for (const entry of (await store.getAll("outbox")) as Dump[]) {
        if (entry.error) continue;
        let res: Response;
        try {
          res = await send(entry);
        } catch {
          return; // offline
        }
        const authCode = await authCodeOf(res);
        if (authCode) {
          announceAuth(authCode); // signed out or locked: keep everything for after sign-in
          return;
        }
        if (res.ok) {
          await store.delete("outbox", entry.client_id);
        } else if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          // Sending it again would get the same answer: park it and go on with the rest.
          const detail = await res.json().then((j) => j.detail, () => res.statusText);
          await store.put("outbox", { ...entry, error: `${res.status} ${JSON.stringify(detail)}` });
        } else {
          return; // server busy or down: keep it for the next try
        }
        changed();
      }
    } finally {
      running = null;
    }
  })();
  return running;
}

if (typeof window !== "undefined") {
  window.addEventListener("online", () => void flush());
  setInterval(() => void flush(), 30_000);
  void flush();
}
