"use client";
import {
  Bell, Bot, Check, Download, KeyRound, Loader2, Lock, LogOut, Monitor, Moon, Palette, Plus, RefreshCw, ShieldCheck, SlidersHorizontal,
  Smartphone, Sun, Trash2, X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api, auth, AuthStatus, DefaultModels, DeviceSession, ModelPick, Overview, Provider, ProviderKind, Space, UsableModel } from "../lib/api";
import { announceAuthChanged, forgetPin } from "../lib/session";
import { PinSetup, RecoveryCodes } from "./AuthGate";
import { COLORS, colorOf, ModelSelect, useStored, useToast } from "./ui";

export type Tab = "spaces" | "providers" | "models" | "security" | "app";

const KINDS: { id: ProviderKind; label: string; url: string; key: boolean; hint: string }[] = [
  { id: "openai", label: "OpenAI-compatible", url: "https://api.openai.com/v1", key: true,
    hint: "OpenAI, Groq (https://api.groq.com/openai/v1), OpenRouter (https://openrouter.ai/api/v1), LM Studio, vLLM. Text and speech models." },
  { id: "ollama", label: "Ollama", url: "http://hstudio25.local:11434", key: false, hint: "Local text models." },
  { id: "anthropic", label: "Anthropic", url: "https://api.anthropic.com", key: true, hint: "Claude text models." },
  { id: "indic-speak", label: "indic-speak", url: "http://hstudio25.local:8100", key: false,
    hint: "The Mac Studio speech server: Indic and English speech to text, recording and live." },
];

export function Settings({
  initialTab = "spaces",
  spaces,
  overview,
  onClose,
  onSpacesChanged,
  onModelsChanged,
  installPrompt,
}: {
  initialTab?: Tab;
  spaces: Space[];
  overview: Overview | null;
  onClose: () => void;
  onSpacesChanged: () => void;
  onModelsChanged: () => void;
  installPrompt: (() => void) | null;
}) {
  const [tab, setTab] = useState<Tab>(initialTab);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const tabs: { id: Tab; label: string; icon: typeof Palette }[] = [
    { id: "spaces", label: "Spaces", icon: Palette },
    { id: "providers", label: "AI providers", icon: Bot },
    { id: "models", label: "Default models", icon: SlidersHorizontal },
    { id: "security", label: "Security", icon: ShieldCheck },
    { id: "app", label: "App", icon: Monitor },
  ];
  return (
    <>
      <div className="backdrop" onClick={onClose} />
      <div className="modal" role="dialog" aria-label="Settings">
        <div className="modal-head">
          <h2>Settings</h2>
          <span className="spacer" />
          <button className="btn ghost icon-btn sm" onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        <div className="modal-body">
          <nav className="tabs">
            {tabs.map((t) => (
              <button key={t.id} className={`nav-item${tab === t.id ? " active" : ""}`} onClick={() => setTab(t.id)}>
                <t.icon size={15} /> {t.label}
              </button>
            ))}
          </nav>
          <div className="tab-body">
            {tab === "spaces" && <SpacesTab spaces={spaces} overview={overview} onChanged={onSpacesChanged} />}
            {tab === "providers" && <ProvidersTab onChanged={onModelsChanged} />}
            {tab === "models" && <DefaultsTab onChanged={onModelsChanged} goProviders={() => setTab("providers")} />}
            {tab === "security" && <SecurityTab />}
            {tab === "app" && <AppTab installPrompt={installPrompt} />}
          </div>
        </div>
      </div>
    </>
  );
}

// ---------- spaces ----------

function SpacesTab({ spaces, overview, onChanged }: { spaces: Space[]; overview: Overview | null; onChanged: () => void }) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [color, setColor] = useState("blue");
  const [secured, setSecured] = useState(false);

  async function run(p: Promise<unknown>, ok?: string) {
    try {
      await p;
      onChanged();
      if (ok) toast({ text: ok });
    } catch (e) {
      toast({ text: e instanceof Error ? e.message : String(e), error: true });
    }
  }

  return (
    <>
      <div className="panel">
        <h3><Plus size={15} /> New space</h3>
        <div className="row">
          <input className="input" style={{ flex: 1, minWidth: 160 }} placeholder="Name, e.g. Work, Ideas, Family" value={name}
            onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && name.trim() && void create()} />
          <ColorPicker value={color} onChange={setColor} />
        </div>
        <label className="row small" style={{ color: "var(--fg-2)" }}>
          <input type="checkbox" checked={secured} onChange={(e) => setSecured(e.target.checked)} />
          <Lock size={13} /> Secured: text and files are encrypted at rest (can't be changed later)
        </label>
        <div><button className="btn primary" disabled={!name.trim()} onClick={() => void create()}>Create space</button></div>
      </div>
      <div className="panel">
        <h3>Your spaces</h3>
        {spaces.map((s) => (
          <SpaceRow key={s.id} space={s} count={overview?.spaces[s.id]?.total ?? 0} onRun={run} />
        ))}
      </div>
    </>
  );

  async function create() {
    await run(api.createSpace({ name: name.trim(), color, kind: secured ? "secured" : "normal" }), `Created ${name.trim()}`);
    setName("");
    setSecured(false);
  }
}

function SpaceRow({ space, count, onRun }: { space: Space; count: number; onRun: (p: Promise<unknown>, ok?: string) => Promise<void> }) {
  const [name, setName] = useState(space.name);
  useEffect(() => setName(space.name), [space.name]);
  return (
    <div className="row" style={{ padding: "4px 0" }}>
      <span className="dot" style={{ background: colorOf(space.color) }} />
      <input className="input" style={{ flex: 1, minWidth: 120, height: 32 }} value={name} onChange={(e) => setName(e.target.value)}
        onBlur={() => name.trim() && name !== space.name && void onRun(api.updateSpace(space.id, { name: name.trim() }))} aria-label="Space name" />
      {space.kind === "secured" && <span className="chip"><Lock size={11} /> secured</span>}
      <ColorPicker value={space.color ?? "gray"} onChange={(c) => void onRun(api.updateSpace(space.id, { color: c }))} />
      <span className="small muted" style={{ width: 64, textAlign: "right" }}>{count} item{count === 1 ? "" : "s"}</span>
      <button className="btn ghost icon-btn sm" title={count ? "Move or delete its items first" : "Delete space"} aria-label="Delete space"
        disabled={count > 0} onClick={() => confirm(`Delete ${space.name}?`) && void onRun(api.deleteSpace(space.id), `Deleted ${space.name}`)}>
        <Trash2 size={14} />
      </button>
    </div>
  );
}

function ColorPicker({ value, onChange }: { value: string; onChange: (c: string) => void }) {
  return (
    <div className="flags" role="radiogroup" aria-label="Color">
      {Object.keys(COLORS).map((c) => (
        <button key={c} role="radio" aria-checked={value === c} aria-label={c} className={`flag-btn${value === c ? " on" : ""}`}
          style={{ background: COLORS[c], width: 18, height: 18 }} onClick={() => onChange(c)} />
      ))}
    </div>
  );
}

// ---------- providers ----------

function ProvidersTab({ onChanged }: { onChanged: () => void }) {
  const toast = useToast();
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [adding, setAdding] = useState<ProviderKind | null>(null);

  const load = () => api.providers().then(setProviders).catch((e) => toast({ text: String(e), error: true }));
  useEffect(() => void load(), []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <p className="small muted" style={{ margin: 0 }}>
        Add the AI services you use and pick which of their models the app offers. Text models power AI fix; speech models
        transcribe recordings (indic-speak models also do live text). API keys are stored encrypted on your server and never shown again.
      </p>
      {providers === null && <div className="skeleton" />}
      {providers?.map((p) => (
        <ProviderPanel key={p.id} provider={p} onSaved={(np) => (setProviders((all) => all!.map((x) => (x.id === np.id ? np : x))), onChanged())}
          onDeleted={() => (setProviders((all) => all!.filter((x) => x.id !== p.id)), onChanged())} />
      ))}
      {adding ? (
        <NewProvider kind={adding} onCancel={() => setAdding(null)}
          onCreated={(p) => (setProviders((all) => [...(all ?? []), p]), setAdding(null), onChanged(), toast({ text: `Added ${p.name}. Now pick its models.` }))} />
      ) : (
        <div className="row">
          {KINDS.map((k) => (
            <button key={k.id} className="btn" onClick={() => setAdding(k.id)}><Plus size={14} /> {k.label}</button>
          ))}
        </div>
      )}
    </>
  );
}

function NewProvider({ kind, onCancel, onCreated }: { kind: ProviderKind; onCancel: () => void; onCreated: (p: Provider) => void }) {
  const toast = useToast();
  const k = KINDS.find((x) => x.id === kind)!;
  const [name, setName] = useState(k.label);
  const [url, setUrl] = useState(k.url);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <div className="panel">
      <h3><Plus size={15} /> {k.label}</h3>
      <p className="small muted" style={{ margin: 0 }}>{k.hint}</p>
      <label className="field">Name<input className="input" value={name} onChange={(e) => setName(e.target.value)} /></label>
      <label className="field">Address (base URL)<input className="input" value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false} /></label>
      {(k.key || kind === "openai") && (
        <label className="field">API key {kind === "openai" && <span className="muted">(optional for local servers)</span>}
          <input className="input" type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} />
        </label>
      )}
      <div className="row">
        <button className="btn primary" disabled={!name.trim() || !url.trim() || busy} onClick={async () => {
          setBusy(true);
          try {
            onCreated(await api.createProvider({ name: name.trim(), kind, base_url: url.trim(), api_key: key.trim() || undefined }));
          } catch (e) {
            toast({ text: e instanceof Error ? e.message : String(e), error: true });
          } finally {
            setBusy(false);
          }
        }}>{busy && <Loader2 size={14} className="spin" />} Add</button>
        <button className="btn ghost" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function ProviderPanel({ provider: p, onSaved, onDeleted }: { provider: Provider; onSaved: (p: Provider) => void; onDeleted: () => void }) {
  const toast = useToast();
  const [available, setAvailable] = useState<ModelPick[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [manual, setManual] = useState("");
  const [editKey, setEditKey] = useState(false);
  const [key, setKey] = useState("");
  const [url, setUrl] = useState(p.base_url);
  const kindInfo = KINDS.find((k) => k.id === p.kind)!;

  async function fetchModels() {
    setLoading(true);
    setError("");
    try {
      setAvailable(await api.available(p.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  async function save(patch: Partial<Provider> & { api_key?: string }, ok?: string) {
    try {
      onSaved(await api.updateProvider(p.id, patch));
      if (ok) toast({ text: ok });
    } catch (e) {
      toast({ text: e instanceof Error ? e.message : String(e), error: true });
    }
  }

  const picked = (id: string, kind: string) => p.models.some((m) => m.id === id && m.kind === kind);
  const toggle = (m: ModelPick) =>
    void save({ models: picked(m.id, m.kind) ? p.models.filter((x) => !(x.id === m.id && x.kind === m.kind)) : [...p.models, m] });
  const list = [...p.models.filter((m) => !available?.some((a) => a.id === m.id && a.kind === m.kind)), ...(available ?? [])]
    .filter((m) => !filter || m.id.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div className="panel" style={{ opacity: p.enabled ? 1 : 0.6 }}>
      <h3>
        <Bot size={15} /> {p.name} <span className="badge">{kindInfo.label}</span>
        <span className="spacer" />
        <label className="row small" style={{ fontWeight: 450 }}>
          <input type="checkbox" checked={p.enabled} onChange={(e) => void save({ enabled: e.target.checked })} /> On
        </label>
        <button className="btn ghost icon-btn sm" aria-label="Remove provider"
          onClick={() => confirm(`Remove ${p.name}? Its models leave every menu.`) && void api.deleteProvider(p.id).then(onDeleted)}>
          <Trash2 size={14} />
        </button>
      </h3>
      <div className="row">
        <input className="input" style={{ flex: 1, minWidth: 200, height: 32 }} value={url} onChange={(e) => setUrl(e.target.value)}
          onBlur={() => url.trim() !== p.base_url && void save({ base_url: url.trim() }, "Address saved")} aria-label="Address" spellCheck={false} />
        {(kindInfo.key || p.kind === "openai") && (editKey ? (
          <>
            <input className="input" type="password" style={{ width: 200, height: 32 }} placeholder="New API key" value={key}
              onChange={(e) => setKey(e.target.value)} autoComplete="off" />
            <button className="btn sm" onClick={() => void save({ api_key: key }, key ? "Key saved" : "Key removed").then(() => (setEditKey(false), setKey("")))}>Save</button>
          </>
        ) : (
          <button className="btn sm" onClick={() => setEditKey(true)}><KeyRound size={13} /> {p.has_key ? "Key saved · change" : "Add key"}</button>
        ))}
      </div>
      <div className="row">
        <span className="small" style={{ fontWeight: 550 }}>Models in use: {p.models.length}</span>
        <span className="spacer" />
        <button className="btn sm" onClick={() => void fetchModels()} disabled={loading}>
          {loading ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} {available ? "Refresh" : "Load available models"}
        </button>
      </div>
      {error && <div className="banner error">{error}</div>}
      {(available || p.models.length > 0) && (
        <>
          {available && available.length > 8 && (
            <input className="input" style={{ height: 30 }} placeholder="Filter models" value={filter} onChange={(e) => setFilter(e.target.value)} />
          )}
          <div className="model-list">
            {list.map((m) => (
              <label key={`${m.kind}:${m.id}`} className="model-row">
                <input type="checkbox" checked={picked(m.id, m.kind)} onChange={() => toggle(m)} />
                <code>{m.id}</code>
                <span className="spacer" />
                {p.kind === "openai" ? (
                  <button className={`badge ${m.kind}`} style={{ border: 0, cursor: "pointer" }} title="Switch between text and speech"
                    onClick={(e) => {
                      e.preventDefault();
                      const other = { id: m.id, kind: m.kind === "text" ? "speech" : "text" } as ModelPick;
                      if (picked(m.id, m.kind)) void save({ models: p.models.map((x) => (x.id === m.id && x.kind === m.kind ? other : x)) });
                      else setAvailable((a) => a?.map((x) => (x.id === m.id && x.kind === m.kind ? other : x)) ?? null);
                    }}>{m.kind}</button>
                ) : (
                  <span className={`badge ${m.kind}`}>{m.kind}</span>
                )}
              </label>
            ))}
          </div>
        </>
      )}
      <div className="row">
        <input className="input" style={{ flex: 1, height: 30 }} placeholder="Or type a model id to add" value={manual}
          onChange={(e) => setManual(e.target.value)} spellCheck={false}
          onKeyDown={(e) => e.key === "Enter" && manual.trim() && (toggle({ id: manual.trim(), kind: p.kind === "indic-speak" ? "speech" : "text" }), setManual(""))} />
        {p.kind === "openai" && manual.trim() && (
          <button className="btn sm" onClick={() => (toggle({ id: manual.trim(), kind: "speech" }), setManual(""))}>Add as speech</button>
        )}
        <button className="btn sm" disabled={!manual.trim()}
          onClick={() => (toggle({ id: manual.trim(), kind: p.kind === "indic-speak" ? "speech" : "text" }), setManual(""))}>Add</button>
      </div>
    </div>
  );
}

// ---------- default models ----------

function DefaultsTab({ onChanged, goProviders }: { onChanged: () => void; goProviders: () => void }) {
  const toast = useToast();
  const [models, setModels] = useState<UsableModel[] | null>(null);
  const [d, setD] = useState<DefaultModels>({ fix: null, record: null, live: null });
  useEffect(() => {
    api.models().then((r) => (setModels(r.models), setD(r.defaults))).catch((e) => toast({ text: String(e), error: true }));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function set(use: keyof DefaultModels, ref: string) {
    const next = { ...d, [use]: ref || null };
    try {
      setD(await api.setDefaults(next));
      onChanged();
      toast({ text: "Saved" });
    } catch (e) {
      toast({ text: e instanceof Error ? e.message : String(e), error: true });
    }
  }

  if (!models) return <div className="skeleton" />;
  const text = models.filter((m) => m.kind === "text");
  const speech = models.filter((m) => m.kind === "speech");
  const rows: { use: keyof DefaultModels; label: string; hint: string; list: UsableModel[] }[] = [
    { use: "fix", label: "AI fix", hint: "The text model the ✨ AI fix button uses unless you pick another.", list: text },
    { use: "record", label: "Recordings", hint: "Transcribes voice notes and audio files after they upload.", list: speech },
    { use: "live", label: "Live text", hint: "Streams text while you speak (indic-speak models).", list: speech.filter((m) => m.live) },
  ];
  return (
    <>
      <p className="small muted" style={{ margin: 0 }}>
        Defaults for everyone using this server. Each device can still pick another model from the menus next to the input.
      </p>
      {rows.map((r) => (
        <div key={r.use} className="panel">
          <h3>{r.label} {d[r.use] && <Check size={14} color="var(--ok)" />}</h3>
          <p className="small muted" style={{ margin: 0 }}>{r.hint}</p>
          {r.list.length ? (
            <ModelSelect wide models={r.list} value={d[r.use] ?? ""} onChange={(ref) => void set(r.use, ref)}
              placeholder={r.use === "fix" ? "None" : "Server default (ASR_WORKER_URL, auto)"} />
          ) : (
            <div className="row small muted">No {r.use === "fix" ? "text" : "speech"} models picked yet.
              <button className="btn sm" onClick={goProviders}>Pick models</button></div>
          )}
        </div>
      ))}
    </>
  );
}

// ---------- security ----------

function SecurityTab() {
  const toast = useToast();
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [devices, setDevices] = useState<DeviceSession[] | null>(null);
  const [settingPin, setSettingPin] = useState(false);
  const [pw, setPw] = useState({ current: "", new: "", again: "" });
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);

  const load = () => {
    auth.status().then(setStatus).catch(() => {});
    auth.sessions().then(setDevices).catch(() => {});
    announceAuthChanged();
  };
  useEffect(load, []);

  async function run<T>(p: Promise<T>, ok?: string) {
    try {
      const r = await p;
      if (ok) toast({ text: ok });
      load();
      return r;
    } catch (e) {
      toast({ text: e instanceof Error ? e.message : String(e), error: true });
      return null;
    }
  }

  return (
    <>
      <div className="panel">
        <h3><Smartphone size={15} /> This device {status?.device && <span className="badge">{status.device}</span>}</h3>
        {status?.has_pin ? (
          <>
            <p className="small muted" style={{ margin: 0 }}>A PIN unlocks this device after it locks.</p>
            <div className="row">
              <button className="btn" onClick={() => void auth.lock().then(() => window.dispatchEvent(new CustomEvent("bd-auth", { detail: "locked" })))}>
                <Lock size={14} /> Lock now
              </button>
              <button className="btn" onClick={() => setSettingPin(true)}>Change PIN</button>
              <button className="btn ghost danger" onClick={() => confirm("Remove the PIN from this device? It will stay unlocked until it signs out.")
                && void run(auth.removePin(), "PIN removed").then(() => forgetPin())}>Remove PIN</button>
            </div>
          </>
        ) : (
          <>
            <p className="small muted" style={{ margin: 0 }}>Set a PIN and this device locks itself when you leave it, and opens with the PIN.</p>
            <div><button className="btn primary" onClick={() => setSettingPin(true)}>Set a PIN</button></div>
          </>
        )}
        <label className="field" style={{ maxWidth: 260 }}>
          Lock after
          <select className="select" value={status?.lock_after_minutes ?? 5}
            onChange={(e) => void run(auth.settings({ lock_after_minutes: Number(e.target.value) }), "Saved")}>
            {[1, 2, 5, 10, 15, 30, 60, 240].map((m) => <option key={m} value={m}>{m < 60 ? `${m} minute${m > 1 ? "s" : ""}` : `${m / 60} hour${m > 60 ? "s" : ""}`} without use</option>)}
          </select>
        </label>
      </div>

      <div className="panel">
        <h3>Signed-in devices</h3>
        {devices === null && <div className="skeleton" style={{ height: 40 }} />}
        {devices?.map((d) => (
          <div key={d.id} className="row" style={{ padding: "2px 0" }}>
            <Smartphone size={15} className="muted" />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="small" style={{ fontWeight: 550 }}>{d.device} {d.current && <span className="badge text">this device</span>} {d.has_pin && <Lock size={11} />}</div>
              <div className="small muted">Last used {new Date(d.last_seen).toLocaleString()} · {d.ip}</div>
            </div>
            {d.current ? (
              <button className="btn sm" onClick={() => void auth.logout().then(() => (forgetPin(), location.reload()))}><LogOut size={13} /> Sign out</button>
            ) : (
              <button className="btn sm danger" onClick={() => void run(auth.revoke(d.id), "Signed out")}>Sign out</button>
            )}
          </div>
        ))}
      </div>

      <div className="panel">
        <h3><KeyRound size={15} /> Password</h3>
        <p className="small muted" style={{ margin: 0 }}>Changing it signs out every other device.</p>
        <input className="input" type="password" placeholder="Current password" autoComplete="current-password" value={pw.current}
          onChange={(e) => setPw({ ...pw, current: e.target.value })} />
        <div className="row">
          <input className="input" style={{ flex: 1, minWidth: 160 }} type="password" placeholder="New password (10+ characters)" autoComplete="new-password"
            value={pw.new} onChange={(e) => setPw({ ...pw, new: e.target.value })} />
          <input className="input" style={{ flex: 1, minWidth: 160 }} type="password" placeholder="New password again" autoComplete="new-password"
            value={pw.again} onChange={(e) => setPw({ ...pw, again: e.target.value })} />
        </div>
        <div>
          <button className="btn" disabled={!pw.current || pw.new.length < 10 || pw.new !== pw.again}
            onClick={() => void run(auth.changePassword({ current: pw.current, new: pw.new }), "Password changed").then((r) => r && setPw({ current: "", new: "", again: "" }))}>
            Change password
          </button>
        </div>
      </div>

      <div className="panel">
        <h3><ShieldCheck size={15} /> Recovery codes</h3>
        {codes ? (
          <RecoveryCodes codes={codes} />
        ) : (
          <>
            <p className="small muted" style={{ margin: 0 }}>Make a new set (the old ones stop working). Enter a code from your authenticator app to confirm.</p>
            <div className="row">
              <input className="input" style={{ width: 140 }} inputMode="numeric" placeholder="123456" value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} maxLength={6} />
              <button className="btn" disabled={code.length !== 6}
                onClick={() => void run(auth.recoveryCodes(code)).then((r) => (r && setCodes(r.recovery_codes), setCode("")))}>New recovery codes</button>
            </div>
          </>
        )}
      </div>

      {settingPin && <PinSetup onDone={() => (setSettingPin(false), load(), toast({ text: "PIN set" }))} onSkip={() => setSettingPin(false)} />}
    </>
  );
}

// ---------- app ----------

function AppTab({ installPrompt }: { installPrompt: (() => void) | null }) {
  const [theme, setTheme] = useStored<"system" | "light" | "dark">("theme", "system");
  const [perm, setPerm] = useState<NotificationPermission | "unsupported">("default");
  useEffect(() => setPerm(typeof Notification === "undefined" ? "unsupported" : Notification.permission), []);
  useEffect(() => {
    if (theme === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);
  const standalone = typeof window !== "undefined" && window.matchMedia?.("(display-mode: standalone)").matches;
  return (
    <>
      <div className="panel">
        <h3>Appearance</h3>
        <div className="seg">
          {([["system", Monitor, "System"], ["light", Sun, "Light"], ["dark", Moon, "Dark"]] as const).map(([id, Icon, label]) => (
            <button key={id} className={theme === id ? "on" : ""} onClick={() => setTheme(id)}>
              <span className="row" style={{ gap: 6 }}><Icon size={13} /> {label}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="panel">
        <h3><Bell size={15} /> Reminders</h3>
        <p className="small muted" style={{ margin: 0 }}>
          While the app is open (or installed and running), reminders show as notifications on this device.
        </p>
        {perm === "granted" ? <div className="small" style={{ color: "var(--ok)" }}>Notifications are on.</div>
          : perm === "denied" ? <div className="small muted">Notifications are blocked in this browser's site settings.</div>
          : perm === "unsupported" ? <div className="small muted">This browser has no notifications{/iPhone|iPad/.test(navigator.userAgent) ? "; add the app to your Home Screen first" : ""}.</div>
          : <div><button className="btn" onClick={() => Notification.requestPermission().then(setPerm)}>Turn on notifications</button></div>}
      </div>
      <div className="panel">
        <h3><Download size={15} /> Install</h3>
        {standalone ? <div className="small" style={{ color: "var(--ok)" }}>Installed. You're using the app.</div>
          : installPrompt ? <div><button className="btn primary" onClick={installPrompt}>Install Brain dump</button></div>
          : <p className="small muted" style={{ margin: 0 }}>
              iPhone and iPad: Share → Add to Home Screen. Chrome and Edge: the install icon in the address bar. Once installed, it opens
              in its own window, works offline, and Android can share links and files into it.
            </p>}
      </div>
      <div className="panel">
        <h3>Keyboard</h3>
        <div className="small" style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "6px 14px" }}>
          <kbd>N</kbd><span>New dump (focus the input)</span>
          <kbd>⌘ ↵</kbd><span>Dump it</span>
          <kbd>/</kbd><span>Search</span>
          <kbd>G</kbd><span>then I, T, U, O, F, A, D: go to Inbox, Today, Upcoming, Overdue, Flagged, All, Done</span>
          <kbd>Esc</kbd><span>Close a panel</span>
        </div>
      </div>
    </>
  );
}
