// Offline outbox: dumps are saved in IndexedDB first, then sent when the server is reachable.
// Each entry keeps its client id, so a resend never makes a duplicate on the server.
import { openDB } from "idb";

export type Dump = {
  client_id: string;
  device_id: string;
  space_id: string;
  kind: "text" | "link" | "voice" | "image" | "file";
  title?: string;
  body?: string;
  source_url?: string;
};

const db = () =>
  openDB("braindump", 1, {
    upgrade(d) {
      d.createObjectStore("outbox", { keyPath: "client_id" });
    },
  });

export function deviceId(): string {
  let id = localStorage.getItem("device_id");
  if (!id) {
    id = `web-${crypto.randomUUID()}`;
    localStorage.setItem("device_id", id);
  }
  return id;
}

export async function queue(d: Omit<Dump, "client_id" | "device_id">) {
  const entry: Dump = { ...d, client_id: crypto.randomUUID(), device_id: deviceId() };
  await (await db()).put("outbox", entry);
  void flush();
  return entry;
}

export async function flush() {
  const store = await db();
  for (const entry of (await store.getAll("outbox")) as Dump[]) {
    try {
      const res = await fetch("/api/items", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(entry),
      });
      if (!res.ok) return; // keep it for the next try
      await store.delete("outbox", entry.client_id);
    } catch {
      return; // offline
    }
  }
}

if (typeof window !== "undefined") window.addEventListener("online", () => void flush());
