"use client";
import {
  AlertTriangle, Archive, Brain, CalendarClock, CalendarDays, CheckCircle2, CloudOff, Flag, Hash, Inbox, Layers, Lock, LogOut, Menu, Plus,
  Search, Settings as SettingsIcon, Sparkles, Trash2, UploadCloud,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, auth, DefaultModels, Item, Overview, Space, UsableModel, View } from "../lib/api";
import { friendly, startOfDay } from "../lib/dates";
import { cacheGet, cachePut, discard, Dump, flush, onOutboxChange, pending } from "../lib/outbox";
import { Composer } from "./Composer";
import { ItemCard } from "./ItemCard";
import { ItemDetail } from "./ItemDetail";
import { Settings, Tab } from "./Settings";
import { colorOf, ToastProvider, useToast } from "./ui";

type Where = { view: View; space?: string; tag?: string };

const VIEWS: { id: View; label: string; icon: typeof Inbox; empty: string }[] = [
  { id: "inbox", label: "Inbox", icon: Inbox, empty: "New dumps land here. Give them a status, a date or a flag to file them." },
  { id: "today", label: "Today", icon: CalendarDays, empty: "Nothing due or to be reminded of today." },
  { id: "upcoming", label: "Upcoming", icon: CalendarClock, empty: "No reminders or due dates ahead." },
  { id: "overdue", label: "Overdue", icon: AlertTriangle, empty: "Nothing overdue. Nice." },
  { id: "flagged", label: "Flagged", icon: Flag, empty: "Flag what matters and it shows here." },
  { id: "all", label: "Everything", icon: Layers, empty: "Nothing here yet. Dump your first thought above." },
];
const MORE_VIEWS: { id: View; label: string; icon: typeof Inbox; empty: string }[] = [
  { id: "done", label: "Done", icon: CheckCircle2, empty: "Things you finish show here." },
  { id: "archived", label: "Archive", icon: Archive, empty: "Archived items rest here." },
  { id: "trash", label: "Trash", icon: Trash2, empty: "The trash is empty." },
];
const ALL_VIEWS = [...VIEWS, ...MORE_VIEWS];
const NO_DEFAULTS: DefaultModels = { fix: null, record: null, live: null };

export default function App() {
  return (
    <ToastProvider>
      <Shell />
    </ToastProvider>
  );
}

function Shell() {
  const toast = useToast();
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [models, setModels] = useState<UsableModel[]>([]);
  const [defaults, setDefaults] = useState<DefaultModels>(NO_DEFAULTS);
  const [where, setWhere] = useState<Where>({ view: "inbox" });
  const [q, setQ] = useState("");
  const [items, setItems] = useState<Item[] | null>(null);
  const [more, setMore] = useState(false);
  const [stale, setStale] = useState(false); // showing cached items because the server is unreachable
  const [outbox, setOutbox] = useState<Dump[]>([]);
  const [selected, setSelected] = useState<Item | null>(null);
  const [settings, setSettings] = useState<null | Tab>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [online, setOnline] = useState(true);
  const [install, setInstall] = useState<{ prompt: () => Promise<void> } | null>(null);
  const [shared, setShared] = useState<string>("");
  const searchRef = useRef<HTMLInputElement>(null);
  const loadSeq = useRef(0);

  const space = where.space ? spaces.find((s) => s.id === where.space) ?? null : null;
  const viewInfo = ALL_VIEWS.find((v) => v.id === where.view)!;

  // ---------- loading ----------

  const loadMeta = useCallback(async () => {
    try {
      const [s, o] = await Promise.all([api.spaces(), api.overview()]);
      setSpaces(s);
      setOverview(o);
      void cachePut("spaces", s);
      void cachePut("overview", o);
    } catch {
      const [s, o] = await Promise.all([cacheGet<Space[]>("spaces"), cacheGet<Overview>("overview")]);
      if (s) setSpaces(s);
      if (o) setOverview(o);
    }
  }, []);

  const loadModels = useCallback(() => {
    api.models().then((r) => (setModels(r.models), setDefaults(r.defaults), void cachePut("models", r)))
      .catch(() => cacheGet<{ models: UsableModel[]; defaults: DefaultModels }>("models").then((r) => r && (setModels(r.models), setDefaults(r.defaults))));
  }, []);

  const loadItems = useCallback(async (extra = 0) => {
    const seq = ++loadSeq.current;
    const params = { view: where.space ? ("all" as View) : where.view, space_id: where.space, tag: where.tag, q: q.trim() || undefined };
    const key = `items:${JSON.stringify(params)}`;
    try {
      const res = await api.items({ ...params, limit: 60 + extra });
      if (seq !== loadSeq.current) return;
      setItems(res.items);
      setMore(res.more);
      setStale(false);
      if (!q) void cachePut(key, res.items);
    } catch {
      if (seq !== loadSeq.current) return;
      const cached = await cacheGet<Item[]>(key);
      setItems((cur) => cur ?? cached ?? []);
      setStale(true);
    }
  }, [where, q]);

  const refresh = useCallback(() => {
    void loadItems(items && items.length > 60 ? items.length - 60 : 0);
    void loadMeta();
  }, [loadItems, loadMeta, items]);

  useEffect(() => {
    void loadMeta();
    loadModels();
    const theme = localStorage.getItem("theme");
    if (theme && theme !== '"system"') document.documentElement.setAttribute("data-theme", JSON.parse(theme));
    setOnline(navigator.onLine);
    const on = () => (setOnline(true), void flush());
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    const onInstall = (e: Event) => {
      e.preventDefault();
      const ev = e as Event & { prompt: () => Promise<void> };
      setInstall({ prompt: () => ev.prompt().then(() => setInstall(null)) });
    };
    window.addEventListener("beforeinstallprompt", onInstall);
    // Shared from another app (manifest share_target) or a ?text= link.
    const sp = new URLSearchParams(location.search);
    const sharedText = [sp.get("title"), sp.get("text"), sp.get("url")].filter(Boolean).join("\n").trim();
    if (sharedText) setShared(sharedText);
    const v = sp.get("view") as View | null;
    if (v && ALL_VIEWS.some((x) => x.id === v)) setWhere({ view: v });
    if (location.search) history.replaceState(null, "", "/");
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
      window.removeEventListener("beforeinstallprompt", onInstall);
    };
  }, [loadMeta, loadModels]);

  useEffect(() => {
    setItems(null);
    void loadItems();
  }, [where, q]); // eslint-disable-line react-hooks/exhaustive-deps

  // Outbox: show what waits, and refresh the list when something got sent.
  useEffect(() => {
    let prev = 0;
    const update = () =>
      void pending().then((p) => {
        setOutbox(p);
        if (p.length < prev) refresh();
        prev = p.length;
      });
    update();
    return onOutboxChange(update);
  }, [refresh]);

  // Keep fresh while visible: transcripts and link previews arrive in the background.
  useEffect(() => {
    const tick = () => document.visibilityState === "visible" && refresh();
    const busy = items?.some((i) => i.processing_state === "processing" || i.processing_state === "uploading");
    const t = setInterval(tick, busy ? 4000 : 20000);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [refresh, items]);

  useReminders(online);

  // ---------- keyboard ----------
  useEffect(() => {
    let g = false;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("input, textarea, select, [contenteditable]") || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "n") {
        e.preventDefault();
        (document.querySelector(".composer textarea") as HTMLTextAreaElement | null)?.focus();
      } else if (e.key === "g") {
        g = true;
        setTimeout(() => (g = false), 900);
      } else if (g) {
        const map: Record<string, View> = { i: "inbox", t: "today", u: "upcoming", o: "overdue", f: "flagged", a: "all", d: "done" };
        if (map[e.key]) setWhere({ view: map[e.key] });
        g = false;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ---------- actions ----------

  function go(w: Where) {
    setWhere(w);
    setQ("");
    setNavOpen(false);
    setSelected(null);
  }

  function replace(updated: Item) {
    setItems((all) => all?.map((i) => (i.id === updated.id ? { ...i, ...updated } : i)) ?? all);
    setSelected((s) => (s && s.id === updated.id ? { ...s, ...updated } : s));
  }

  async function toggleDone(i: Item) {
    const to = i.status === "done" ? "todo" : "done";
    try {
      const u = await api.update(i.id, { status: to });
      replace(u);
      if (to === "done" && u.status !== "done") {
        toast({ text: `Done. Repeats ${u.due_at ? friendly(u.due_at, u.due_has_time) : u.remind_at ? friendly(u.remind_at, u.remind_has_time) : ""}` });
      } else if (to === "done") {
        toast({ text: "Marked done", action: { label: "Undo", run: () => void api.update(i.id, { status: i.status }).then(refresh) } });
      }
      setTimeout(refresh, 900);
    } catch (e) {
      toast({ text: String(e instanceof Error ? e.message : e), error: true });
    }
  }

  async function archive(i: Item) {
    const to = i.status === "archived" ? "inbox" : "archived";
    await api.update(i.id, { status: to }).then(replace).catch(() => {});
    toast({ text: to === "archived" ? "Archived" : "Back in the inbox", action: { label: "Undo", run: () => void api.update(i.id, { status: i.status }).then(refresh) } });
    refresh();
  }

  async function remove(i: Item) {
    try {
      if (i.deleted_at) {
        if (!confirm("Erase this for good? This can't be undone.")) return;
        await api.remove(i.id, true);
        toast({ text: "Erased" });
      } else {
        await api.remove(i.id);
        toast({ text: "Moved to trash", action: { label: "Undo", run: () => void api.restore(i.id).then(refresh) } });
      }
      setItems((all) => all?.filter((x) => x.id !== i.id) ?? all);
      setSelected(null);
      void loadMeta();
    } catch (e) {
      toast({ text: String(e instanceof Error ? e.message : e), error: true });
    }
  }

  // ---------- render ----------

  const groups = useMemo(() => group(items ?? [], where.view), [items, where.view]);
  const waiting = outbox.filter((d) => !d.error && (!where.space || d.space_id === where.space));
  const parked = outbox.filter((d) => d.error);
  const count = (v: View) => overview?.views[v] ?? 0;
  const title = q ? `Search` : where.tag ? `#${where.tag}` : space ? space.name : viewInfo.label;
  const showComposer = !q && !["done", "archived", "trash"].includes(where.view);

  return (
    <div className="shell">
      {navOpen && <div className="backdrop mobile-only" onClick={() => setNavOpen(false)} style={{ zIndex: 44 }} />}
      <nav className={`sidebar${navOpen ? " open" : ""}`} aria-label="Views and spaces">
        <div className="brand">
          <span className="brand-mark"><Brain size={16} /></span> Brain dump
        </div>
        {VIEWS.map((v) => (
          <button key={v.id} className={`nav-item${!where.space && !where.tag && where.view === v.id ? " active" : ""}`} onClick={() => go({ view: v.id })}>
            <v.icon size={16} /> {v.label}
            {count(v.id) > 0 && <span className={`count${v.id === "overdue" ? " alert" : ""}`}>{count(v.id)}</span>}
          </button>
        ))}

        <div className="nav-section">
          <div className="nav-title">
            Spaces
            <button className="btn ghost icon-btn sm" onClick={() => setSettings("spaces")} aria-label="New space" title="New space"><Plus size={14} /></button>
          </div>
          {spaces.map((s) => (
            <button key={s.id} className={`nav-item${where.space === s.id ? " active" : ""}`} onClick={() => go({ view: "all", space: s.id })}>
              <span className="dot" style={{ background: colorOf(s.color) }} />
              {s.name}
              {s.kind === "secured" && <Lock size={12} className="muted" />}
              {(overview?.spaces[s.id]?.open ?? 0) > 0 && <span className="count">{overview!.spaces[s.id].open}</span>}
            </button>
          ))}
        </div>

        {overview && overview.tags.length > 0 && (
          <div className="nav-section">
            <div className="nav-title">Tags</div>
            {overview.tags.slice(0, 12).map((t) => (
              <button key={t.tag} className={`nav-item${where.tag === t.tag ? " active" : ""}`} onClick={() => go({ view: "all", tag: t.tag })}>
                <Hash size={14} /> {t.tag} <span className="count">{t.n}</span>
              </button>
            ))}
          </div>
        )}

        <div className="nav-section">
          {MORE_VIEWS.map((v) => (
            <button key={v.id} className={`nav-item${!where.space && !where.tag && where.view === v.id ? " active" : ""}`} onClick={() => go({ view: v.id })}>
              <v.icon size={16} /> {v.label}
              {v.id === "trash" && count("trash") > 0 && <span className="count">{count("trash")}</span>}
            </button>
          ))}
        </div>

        <div className="sidebar-foot">
          {!online && <div className="banner warn small"><CloudOff size={14} /> Offline. Dumps are kept here and sent later.</div>}
          <button className="nav-item" onClick={() => setSettings("spaces")}><SettingsIcon size={16} /> Settings</button>
          <button className="nav-item" onClick={() => void auth.lock().then(() => window.dispatchEvent(new CustomEvent("bd-auth", { detail: "locked" })))
            .catch(() => setSettings("security"))} title="Lock this device (needs a PIN)">
            <Lock size={16} /> Lock
          </button>
          <button className="nav-item" onClick={() => setSettings(models.length ? "models" : "providers")}>
            <Sparkles size={16} /> AI models <span className="count">{models.length || ""}</span>
          </button>
        </div>
      </nav>

      <main className="main">
        <header className="topbar">
          <button className="btn ghost icon-btn mobile-only" onClick={() => setNavOpen(true)} aria-label="Open menu"><Menu size={18} /></button>
          <h1>
            {space && <span className="dot" style={{ width: 12, height: 12, background: colorOf(space.color) }} />}
            {title}
            {stale && <span className="chip" title="Showing what was saved on this device"><CloudOff size={11} /> offline copy</span>}
          </h1>
          <div className="search">
            <Search size={15} />
            <input ref={searchRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search everything"
              onKeyDown={(e) => e.key === "Escape" && (setQ(""), (e.target as HTMLInputElement).blur())} aria-label="Search" />
            <kbd>/</kbd>
          </div>
        </header>

        <div className="scroll">
          <div className="content">
            {showComposer && (
              <Composer key={shared || "composer"} space={space} spaces={spaces} models={models} defaults={defaults} online={online}
                onQueued={() => void pending().then(setOutbox)} onSettings={() => setSettings("providers")} initialText={shared} />
            )}

            {parked.map((d) => (
              <div key={d.client_id} className="banner error">
                <AlertTriangle size={14} /> {d.title ?? d.kind} was refused: {d.error}
                <span className="spacer" />
                <button className="btn sm" onClick={() => void discard(d.client_id)}>Discard</button>
              </div>
            ))}

            {waiting.length > 0 && (
              <div className="list" style={{ marginBottom: 8 }}>
                {waiting.map((d) => (
                  <div key={d.client_id} className="card pending">
                    <div className="card-kind"><UploadCloud size={15} /></div>
                    <div className="card-body">
                      <div className="card-text">{d.body ?? d.source_url ?? d.transcript ?? d.title ?? d.audio?.name ?? d.kind}</div>
                      <div className="card-meta">{online ? "Sending…" : "Waiting for the network"} · saved on this device</div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {items === null ? (
              <div className="list">{[0, 1, 2].map((i) => <div key={i} className="skeleton" />)}</div>
            ) : items.length === 0 && !waiting.length ? (
              <div className="empty">
                {q ? <Search size={40} /> : <viewInfo.icon size={40} />}
                <h3>{q ? `Nothing matches “${q}”` : space ? `${space.name} is empty` : viewInfo.label}</h3>
                <div className="small">{q ? "Search looks at text, transcripts, links, file names and tags." : space ? "Dump something into it above." : viewInfo.empty}</div>
              </div>
            ) : (
              groups.map(([label, list]) => (
                <section key={label}>
                  {label && <div className="group-title">{label}</div>}
                  <div className="list">
                    {list.map((i) => (
                      <ItemCard key={i.id} item={i} space={spaces.find((s) => s.id === i.space_id)} showSpace={!where.space && spaces.length > 1}
                        selected={selected?.id === i.id} onOpen={() => setSelected(i)} onToggleDone={() => void toggleDone(i)}
                        onArchive={() => void archive(i)} onDelete={() => void remove(i)}
                        onRestore={() => void api.restore(i.id).then(refresh)} />
                    ))}
                  </div>
                </section>
              ))
            )}
            {more && (
              <div style={{ textAlign: "center", margin: "18px 0" }}>
                <button className="btn" onClick={() => void loadItems((items?.length ?? 0))}>Show more</button>
              </div>
            )}
          </div>
        </div>
      </main>

      {selected && (
        <ItemDetail item={selected} spaces={spaces} models={models} defaults={defaults} online={online}
          onClose={() => (setSelected(null), refresh())} onChanged={replace} onDelete={(i) => void remove(i)}
          onSettings={() => setSettings("providers")} />
      )}
      {settings && (
        <Settings initialTab={settings} spaces={spaces} overview={overview} onClose={() => setSettings(null)}
          onSpacesChanged={() => void loadMeta()} onModelsChanged={loadModels} installPrompt={install ? () => void install.prompt() : null} />
      )}
    </div>
  );
}

/** Split a list into labelled sections: by date for Today/Upcoming, by day dumped otherwise. */
function group(items: Item[], view: View): [string, Item[]][] {
  const out = new Map<string, Item[]>();
  const now = new Date();
  const today = startOfDay(now).getTime();
  const dayLabel = (d: Date) => {
    const diff = Math.round((startOfDay(d).getTime() - today) / 86400_000);
    if (diff === 0) return "Today";
    if (diff === -1) return "Yesterday";
    if (diff === 1) return "Tomorrow";
    return new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric", year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined }).format(d);
  };
  for (const i of items) {
    let label = "";
    if (view === "upcoming" || view === "today") {
      const soonest = [i.remind_at, i.due_at].filter(Boolean).map((x) => new Date(x!)).sort((a, b) => +a - +b)[0];
      label = soonest ? (view === "today" && soonest.getTime() < today ? "Earlier" : dayLabel(soonest)) : "";
    } else if (view === "overdue" || view === "flagged" || view === "trash") {
      label = "";
    } else {
      label = dayLabel(new Date(view === "done" && i.completed_at ? i.completed_at : i.created_at));
    }
    out.set(label, [...(out.get(label) ?? []), i]);
  }
  return [...out];
}

/** Reminders on this device: check every 30 s and notify once per reminder time. */
function useReminders(online: boolean) {
  const toast = useToast();
  useEffect(() => {
    if (!online) return;
    const started = Date.now() - 15 * 60_000; // catch up on ones that came due shortly before opening
    const check = async () => {
      let res;
      try {
        res = await api.reminders();
      } catch {
        return;
      }
      const fired: string[] = JSON.parse(localStorage.getItem("fired_reminders") ?? "[]");
      const now = Date.now();
      for (const i of res.items) {
        const at = new Date(i.remind_at!).getTime();
        const key = `${i.id}@${i.remind_at}`;
        if (at > now || at < started || fired.includes(key)) continue;
        fired.push(key);
        const secured = i.space_kind === "secured";
        const text = secured ? "Reminder" : (i.title ?? i.transcript ?? i.body ?? i.source_url ?? "Reminder").slice(0, 140);
        toast({
          text: `🔔 ${text}`,
          action: { label: "Snooze 1h", run: () => void api.update(i.id, { remind_at: new Date(Date.now() + 3600_000).toISOString(), remind_has_time: true }) },
        });
        if (typeof Notification !== "undefined" && Notification.permission === "granted") {
          const reg = await navigator.serviceWorker?.getRegistration();
          const opts = { body: secured ? "" : text, tag: key, icon: "/icons/192", badge: "/icons/96", data: { id: i.id } };
          if (reg) void reg.showNotification("Brain dump", opts);
          else new Notification("Brain dump", opts);
        }
      }
      localStorage.setItem("fired_reminders", JSON.stringify(fired.slice(-300)));
    };
    void check();
    const t = setInterval(check, 30_000);
    return () => clearInterval(t);
  }, [online, toast]);
}
