"use client";
import { useEffect, useState } from "react";
import { queue } from "../lib/outbox";

type Space = { id: string; name: string; kind: string };

export default function Home() {
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [space, setSpace] = useState("");
  const [text, setText] = useState("");

  useEffect(() => {
    fetch("/api/spaces")
      .then((r) => r.json())
      .then((s: Space[]) => {
        setSpaces(s);
        if (s[0]) setSpace(s[0].id);
      })
      .catch(() => {});
  }, []);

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
      <button onClick={dump}>Dump it</button>
    </main>
  );
}
