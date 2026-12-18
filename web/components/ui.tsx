"use client";
import { createContext, ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { UsableModel } from "../lib/api";

export const COLORS: Record<string, string> = {
  gray: "#8b8b84",
  red: "#e5484d",
  orange: "#f76b15",
  yellow: "#e2a336",
  green: "#30a46c",
  teal: "#12a594",
  blue: "#3e8bdb",
  indigo: "#5b5bd6",
  purple: "#8e4ec6",
  pink: "#d6409f",
};
export const FLAG_COLORS = ["red", "orange", "yellow", "green", "blue", "purple"];
export const colorOf = (name: string | null | undefined) => (name && COLORS[name]) || COLORS.gray;

// ---------- toasts ----------

type Toast = { id: number; text: string; error?: boolean; action?: { label: string; run: () => void } };
const ToastCtx = createContext<(t: Omit<Toast, "id">) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((t: Omit<Toast, "id">) => {
    const id = Date.now() + Math.random();
    setToasts((all) => [...all.slice(-2), { ...t, id }]);
    setTimeout(() => setToasts((all) => all.filter((x) => x.id !== id)), t.action ? 6000 : 3600);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast${t.error ? " error" : ""}`}>
            <span>{t.text}</span>
            {t.action && (
              <button
                onClick={() => {
                  t.action!.run();
                  setToasts((all) => all.filter((x) => x.id !== t.id));
                }}
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

// ---------- popover ----------

/** A button that opens a small floating panel; closes on outside click or Escape. */
export function Popover({
  trigger,
  children,
  align = "left",
  up = false,
}: {
  trigger: (open: boolean, toggle: () => void) => ReactNode;
  children: (close: () => void) => ReactNode;
  align?: "left" | "right";
  up?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div ref={ref} style={{ position: "relative", display: "inline-flex" }}>
      {trigger(open, () => setOpen((o) => !o))}
      {open && (
        <div
          className="popover"
          style={{ [align]: 0, ...(up ? { bottom: "calc(100% + 6px)" } : { top: "calc(100% + 6px)" }) }}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

// ---------- model menus ----------

export function ModelSelect({
  models,
  value,
  onChange,
  placeholder = "Default model",
  small,
  title,
  wide,
}: {
  models: UsableModel[];
  value: string;
  onChange: (ref: string) => void;
  placeholder?: string;
  small?: boolean;
  title?: string;
  wide?: boolean;
}) {
  const byProvider = new Map<string, UsableModel[]>();
  for (const m of models) byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), m]);
  return (
    <select
      className={`select${small ? " sm" : ""}`}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      title={title}
      aria-label={title ?? placeholder}
      style={wide ? { width: "100%" } : { width: "auto", maxWidth: 220 }}
    >
      <option value="">{placeholder}</option>
      {[...byProvider].map(([provider, ms]) => (
        <optgroup key={provider} label={provider}>
          {ms.map((m) => (
            <option key={m.ref} value={m.ref}>
              {m.model}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

export function modelLabel(models: UsableModel[], ref: string | null | undefined) {
  const m = models.find((x) => x.ref === ref);
  return m ? `${m.model} · ${m.provider}` : "";
}

/** Hold a value in localStorage (device preferences such as the last picked models). */
export function useStored<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(initial);
  useEffect(() => {
    try {
      const s = localStorage.getItem(key);
      if (s !== null) setV(JSON.parse(s));
    } catch {}
  }, [key]);
  const set = useCallback(
    (x: T) => {
      setV(x);
      try {
        localStorage.setItem(key, JSON.stringify(x));
      } catch {}
    },
    [key],
  );
  return [v, set];
}
