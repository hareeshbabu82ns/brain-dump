"use client";
import { Loader2, Sparkles, Undo2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api, UsableModel } from "../lib/api";
import { ModelSelect, modelLabel, useStored } from "./ui";

/** The AI fix bar: pick a text model, optionally say how to steer it, and run the text through
 * it. The result replaces the text in place, with one-click undo; nothing is saved here. */
export function AiFix({
  text,
  setText,
  models,
  defaultRef,
  language,
  online,
  onClose,
  onSettings,
}: {
  text: string;
  setText: (t: string) => void;
  models: UsableModel[];
  defaultRef: string | null;
  language?: string;
  online: boolean;
  onClose?: () => void;
  onSettings: () => void;
}) {
  const textModels = models.filter((m) => m.kind === "text");
  const [picked, setPicked] = useStored<string>("fix_model", "");
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [before, setBefore] = useState<{ text: string; model: string } | null>(null);
  const model = textModels.some((m) => m.ref === picked) ? picked : "";
  useEffect(() => {
    if (!text) setBefore(null); // the text was sent or cleared: nothing left to undo
  }, [text]);
  const effective = model || defaultRef || "";

  async function run() {
    if (!text.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await api.fix({ text, model: effective || undefined, instruction: instruction.trim() || undefined, language });
      setBefore({ text, model: res.model });
      setText(res.text);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!textModels.length) {
    return (
      <div className="aifix small muted">
        <Sparkles size={14} /> AI fix needs a text model.
        <button className="btn sm" onClick={onSettings}>
          Set up a provider
        </button>
        {onClose && (
          <button className="btn ghost sm icon-btn sm" onClick={onClose} aria-label="Close AI fix">
            <X size={14} />
          </button>
        )}
      </div>
    );
  }

  return (
    <>
      <div className="aifix">
        <Sparkles size={15} color="var(--accent)" />
        <ModelSelect
          small
          models={textModels}
          value={model}
          onChange={setPicked}
          placeholder={defaultRef ? `Default: ${modelLabel(models, defaultRef).split(" · ")[0]}` : "Pick a model"}
          title="Model for AI fix"
        />
        <input
          className="input"
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), void run())}
          placeholder="Optional: how to fix it (e.g. make a checklist, formal, translate to English)"
          aria-label="Instruction for AI fix"
        />
        <button className="btn sm primary" onClick={() => void run()} disabled={!text.trim() || busy || !online || !effective}
          title={!online ? "AI fix needs the network" : !effective ? "Pick a model" : "Fix the text with AI"}>
          {busy ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
          {busy ? "Fixing…" : "Fix"}
        </button>
        {onClose && (
          <button className="btn ghost sm icon-btn sm" onClick={onClose} aria-label="Close AI fix">
            <X size={14} />
          </button>
        )}
      </div>
      {error && <div className="aifix small" style={{ color: "var(--danger)", borderTop: 0 }}>{error}</div>}
      {before && (
        <div className="aifix-undo">
          <Sparkles size={13} /> Fixed with {modelLabel(models, before.model) || "AI"}. Check it before saving.
          <span className="spacer" />
          <button
            className="btn ghost sm"
            onClick={() => {
              setText(before.text);
              setBefore(null);
            }}
          >
            <Undo2 size={13} /> Undo
          </button>
          <button className="btn ghost sm icon-btn sm" onClick={() => setBefore(null)} aria-label="Dismiss">
            <X size={13} />
          </button>
        </div>
      )}
    </>
  );
}
