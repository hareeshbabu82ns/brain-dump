"use client";
import {
  Archive, Bell, CalendarClock, Download, ExternalLink, Flag, Folder, Hash, ListChecks, Loader2, Lock, Repeat, RotateCcw,
  Sparkles, Trash2, X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api, DefaultModels, fileUrl, Item, Space, Status, UsableModel } from "../lib/api";
import { describeRule, formatBytes, friendly, fromLocalInput, quickPicks, REPEATS, toLocalInput } from "../lib/dates";
import { AiFix } from "./AiFix";
import { itemText } from "./ItemCard";
import { colorOf, FLAG_COLORS, Popover, useToast } from "./ui";

const STATUSES: { id: Status; label: string }[] = [
  { id: "inbox", label: "Inbox" },
  { id: "todo", label: "To do" },
  { id: "in_progress", label: "Doing" },
  { id: "waiting", label: "Waiting" },
  { id: "done", label: "Done" },
  { id: "archived", label: "Archived" },
];

export function ItemDetail({
  item,
  spaces,
  models,
  defaults,
  online,
  onClose,
  onChanged,
  onDelete,
  onSettings,
}: {
  item: Item;
  spaces: Space[];
  models: UsableModel[];
  defaults: DefaultModels;
  online: boolean;
  onClose: () => void;
  onChanged: (i: Item) => void;
  onDelete: (i: Item) => void;
  onSettings: () => void;
}) {
  const toast = useToast();
  const [full, setFull] = useState<Item>(item);
  const [title, setTitle] = useState(item.title ?? "");
  const [text, setText] = useState(itemText(item));
  const [tagInput, setTagInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [showFix, setShowFix] = useState(false);
  const secured = (item.space_kind ?? spaces.find((s) => s.id === item.space_id)?.kind) === "secured";
  const field = item.kind === "voice" ? "transcript" : "body";
  const textDirty = text !== (secured ? "" : itemText(full));
  const titleDirty = title !== (full.title ?? "");

  useEffect(() => {
    setFull(item);
    setTitle(item.title ?? "");
    setText(secured ? "" : itemText(item));
    setShowFix(false);
    api.item(item.id).then(setFull).catch(() => {});
  }, [item.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fresh server text (a transcript arriving) shows unless the user is editing.
  useEffect(() => {
    if (!textDirty && !secured) setText(itemText(item));
    setFull((f) => ({ ...f, ...item, completions: f.completions }));
  }, [item]); // eslint-disable-line react-hooks/exhaustive-deps

  async function patch(p: Partial<Item>, quiet = false) {
    if (!online) {
      toast({ text: "Changes need the network", error: true });
      return;
    }
    setSaving(true);
    try {
      const updated = await api.update(item.id, p);
      setFull((f) => ({ ...f, ...updated }));
      onChanged({ ...item, ...updated });
      if (!quiet && p.status === "done" && updated.status !== "done") {
        toast({ text: `Done. Next: ${updated.due_at ? friendly(updated.due_at, updated.due_has_time) : updated.remind_at ? friendly(updated.remind_at, updated.remind_has_time) : "—"}` });
      }
    } catch (e) {
      toast({ text: `Not saved: ${e instanceof Error ? e.message : e}`, error: true });
    } finally {
      setSaving(false);
    }
  }

  async function saveText() {
    const p: Partial<Item> = {};
    if (titleDirty) p.title = title.trim() || null;
    if (textDirty && (item.kind === "voice" || item.kind === "text" || text.trim())) p[field] = text;
    if (Object.keys(p).length) await patch(p, true);
  }

  function addTag() {
    const t = tagInput.trim().replace(/^#/, "");
    if (!t) return;
    setTagInput("");
    if (!full.tags.includes(t)) void patch({ tags: [...full.tags, t] });
  }

  const space = spaces.find((s) => s.id === full.space_id);

  return (
    <>
      <div className="backdrop" onClick={() => (textDirty || titleDirty ? void saveText().then(onClose) : onClose())} />
      <aside className="drawer" role="dialog" aria-label="Item">
        <div className="drawer-head">
          <span className="chip"><span className="dot" style={{ width: 7, height: 7, background: colorOf(space?.color) }} />{space?.name}</span>
          <span className="chip">{full.kind}</span>
          {saving && <Loader2 size={14} className="spin muted" />}
          <span className="spacer" />
          {full.deleted_at ? (
            <>
              <button className="btn sm" onClick={() => void api.restore(item.id).then(() => (onChanged({ ...full, deleted_at: null }), onClose()))}>
                <RotateCcw size={13} /> Restore
              </button>
              <button className="btn sm danger" onClick={() => onDelete(full)}><Trash2 size={13} /> Erase</button>
            </>
          ) : (
            <>
              <button className="btn ghost icon-btn sm" title="Archive" aria-label="Archive"
                onClick={() => void patch({ status: full.status === "archived" ? "inbox" : "archived" })}><Archive size={15} /></button>
              <button className="btn ghost icon-btn sm" title="Move to trash" aria-label="Move to trash" onClick={() => onDelete(full)}>
                <Trash2 size={15} />
              </button>
            </>
          )}
          <button className="btn ghost icon-btn sm" onClick={() => (textDirty || titleDirty ? void saveText().then(onClose) : onClose())} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className="drawer-body">
          <input className="title-input" value={title} onChange={(e) => setTitle(e.target.value)} onBlur={() => titleDirty && void saveText()}
            placeholder="Untitled" aria-label="Title" />

          {full.kind === "voice" && full.file_key && <audio controls preload="metadata" src={fileUrl(full.id)} />}
          {full.kind === "image" && full.file_key && (
            <a href={fileUrl(full.id)} target="_blank" rel="noreferrer">
              <img src={fileUrl(full.id)} alt={full.file_name ?? ""} style={{ width: "100%", borderRadius: 12, display: "block" }} />
            </a>
          )}
          {full.file_key && full.kind !== "voice" && (
            <div className="row small muted">
              {full.file_name} · {formatBytes(full.file_size)}
              <a className="btn sm" href={fileUrl(full.id, true)}><Download size={13} /> Download</a>
            </div>
          )}
          {full.kind === "link" && full.source_url && (
            <a className="link-card" href={full.source_url} target="_blank" rel="noreferrer">
              {full.link_meta?.image && <img className="og" src={full.link_meta.image} alt="" referrerPolicy="no-referrer" />}
              <div className="lc">
                <div className="lc-title">{full.link_meta?.title ?? full.source_url}</div>
                {full.link_meta?.description && <div className="lc-desc">{full.link_meta.description}</div>}
                <div className="lc-site"><ExternalLink size={11} /> {full.source_url}</div>
              </div>
            </a>
          )}

          <div style={{ border: "1px solid var(--border)", borderRadius: 12, background: "var(--bg)" }}>
            <textarea
              className="textarea"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onBlur={() => textDirty && !showFix && void saveText()}
              placeholder={secured ? "Encrypted: type replacement text" : full.kind === "voice" ? (full.processing_state === "ready" ? "No speech found" : "Transcribing…") : "Add a note"}
              rows={6}
              style={{ border: 0, background: "transparent", boxShadow: "none", minHeight: 140 }}
              aria-label={field === "transcript" ? "Transcript" : "Text"}
            />
            {secured && <div className="small muted row" style={{ padding: "0 12px 8px" }}><Lock size={12} /> Stored encrypted. The current text can't be shown until unlocking arrives.</div>}
            {showFix ? (
              <AiFix text={text} setText={setText} models={models} defaultRef={defaults.fix} language={full.language ?? undefined}
                online={online} onClose={() => setShowFix(false)} onSettings={onSettings} />
            ) : null}
            <div className="row" style={{ padding: "6px 10px 10px" }}>
              {!showFix && (
                <button className="btn ghost sm" onClick={() => setShowFix(true)} disabled={!text.trim()}><Sparkles size={13} /> AI fix</button>
              )}
              {full.kind === "voice" && full.processing_state === "failed" && (
                <button className="btn ghost sm" onClick={() => void api.retry(item.id).then(() => onChanged({ ...full, processing_state: "processing" }))}>
                  <RotateCcw size={13} /> Transcribe again
                </button>
              )}
              <span className="spacer" />
              {(textDirty || titleDirty) && (
                <>
                  <button className="btn ghost sm" onClick={() => (setText(secured ? "" : itemText(full)), setTitle(full.title ?? ""))}>Revert</button>
                  <button className="btn primary sm" onClick={() => void saveText()}>Save</button>
                </>
              )}
            </div>
          </div>

          <div className="prop-grid">
            <span className="k"><ListChecks size={14} /> Status</span>
            <div className="seg">
              {STATUSES.map((s) => (
                <button key={s.id} className={full.status === s.id ? "on" : ""} onClick={() => void patch({ status: s.id })}>{s.label}</button>
              ))}
            </div>

            <span className="k"><Flag size={14} /> Flag</span>
            <div className="row">
              <div className="flags">
                {FLAG_COLORS.map((c) => (
                  <button key={c} className={`flag-btn${full.flag === c ? " on" : ""}`} style={{ background: colorOf(c) }} aria-label={`${c} flag`}
                    onClick={() => void patch({ flag: full.flag === c ? null : c })} />
                ))}
              </div>
              <select className="select sm" style={{ width: "auto" }} value={full.priority ?? ""} aria-label="Priority"
                onChange={(e) => void patch({ priority: e.target.value ? Number(e.target.value) : null })}>
                <option value="">No priority</option>
                <option value="1">High</option>
                <option value="2">Medium</option>
                <option value="3">Low</option>
              </select>
            </div>

            <span className="k"><Bell size={14} /> Remind</span>
            <div className="row">
              <Popover
                trigger={(_, toggle) => (
                  <button className="chip btnlike" onClick={toggle}>
                    {full.remind_at ? friendly(full.remind_at, full.remind_has_time) : "Add reminder"}
                  </button>
                )}
              >
                {(close) => (
                  <div>
                    {quickPicks().map((p) => (
                      <button key={p.label} className="menu-item"
                        onClick={() => (void patch({ remind_at: p.at.toISOString(), remind_has_time: true }), close())}>
                        {p.label} <span className="hint">{friendly(p.at.toISOString(), true)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </Popover>
              <input type="datetime-local" className="input" style={{ width: "auto", height: 28, padding: "0 8px", fontSize: 12.5 }}
                value={toLocalInput(full.remind_at, true)} aria-label="Reminder date and time"
                onChange={(e) => e.target.value && void patch({ remind_at: fromLocalInput(e.target.value, true), remind_has_time: true })} />
              {full.remind_at && <button className="btn ghost icon-btn sm" aria-label="Clear reminder" onClick={() => void patch({ remind_at: null })}><X size={13} /></button>}
            </div>

            <span className="k"><CalendarClock size={14} /> Due</span>
            <div className="row">
              <input type="date" className="input" style={{ width: "auto", height: 28, padding: "0 8px", fontSize: 12.5 }}
                value={toLocalInput(full.due_at, false)} aria-label="Due date"
                onChange={(e) => {
                  if (!e.target.value) return void patch({ due_at: null });
                  const time = full.due_has_time && full.due_at ? toLocalInput(full.due_at, true).slice(11) : "";
                  void patch(time ? { due_at: fromLocalInput(`${e.target.value}T${time}`, true), due_has_time: true }
                    : { due_at: new Date(`${e.target.value}T00:00`).toISOString(), due_has_time: false });
                }} />
              {full.due_at && (
                <input type="time" className="input" style={{ width: "auto", height: 28, padding: "0 8px", fontSize: 12.5 }}
                  value={full.due_has_time ? toLocalInput(full.due_at, true).slice(11) : ""} aria-label="Due time"
                  onChange={(e) => {
                    const day = toLocalInput(full.due_at, false);
                    void patch(e.target.value ? { due_at: fromLocalInput(`${day}T${e.target.value}`, true), due_has_time: true }
                      : { due_at: new Date(`${day}T00:00`).toISOString(), due_has_time: false });
                  }} />
              )}
              {full.due_at && <button className="btn ghost icon-btn sm" aria-label="Clear due date" onClick={() => void patch({ due_at: null })}><X size={13} /></button>}
            </div>

            <span className="k"><Repeat size={14} /> Repeat</span>
            <div className="row">
              <select className="select sm" style={{ width: "auto" }} aria-label="Repeat"
                value={REPEATS.some((r) => r.rule === full.rrule) ? full.rrule ?? "" : "custom"}
                disabled={!full.remind_at && !full.due_at}
                title={!full.remind_at && !full.due_at ? "Set a reminder or due date first" : ""}
                onChange={(e) => {
                  if (e.target.value === "custom") {
                    const r = prompt("Repeat rule (RRULE), e.g. FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH", full.rrule ?? "");
                    if (r) void patch({ rrule: r });
                  } else void patch({ rrule: e.target.value || null });
                }}>
                {REPEATS.map((r) => <option key={r.label} value={r.rule ?? ""}>{r.label}</option>)}
                <option value="custom">{REPEATS.some((r) => r.rule === full.rrule) ? "Custom…" : `Custom: ${describeRule(full.rrule)}`}</option>
              </select>
              {full.rrule && (
                <select className="select sm" style={{ width: "auto" }} value={full.repeat_from ?? "schedule"} aria-label="Repeat counts from"
                  onChange={(e) => void patch({ repeat_from: e.target.value as "schedule" | "completion" })}>
                  <option value="schedule">On schedule</option>
                  <option value="completion">After done</option>
                </select>
              )}
            </div>

            <span className="k"><Hash size={14} /> Tags</span>
            <div className="row">
              {full.tags.map((t) => (
                <span key={t} className="chip tag">#{t}
                  <X size={11} style={{ cursor: "pointer" }} onClick={() => void patch({ tags: full.tags.filter((x) => x !== t) })} />
                </span>
              ))}
              <input className="input" style={{ width: 120, height: 26, padding: "0 8px", fontSize: 12.5 }} placeholder="Add tag" value={tagInput}
                onChange={(e) => setTagInput(e.target.value)} onKeyDown={(e) => (e.key === "Enter" || e.key === ",") && (e.preventDefault(), addTag())}
                onBlur={addTag} aria-label="Add tag" />
            </div>

            <span className="k"><Folder size={14} /> Space</span>
            <select className="select sm" style={{ width: "auto" }} value={full.space_id} aria-label="Space"
              onChange={(e) => void patch({ space_id: e.target.value })}>
              {spaces.map((s) => <option key={s.id} value={s.id}>{s.kind === "secured" ? "🔒 " : ""}{s.name}</option>)}
            </select>
          </div>

          <div className="small muted" style={{ display: "grid", gap: 2 }}>
            <span>Created {new Date(full.created_at).toLocaleString()}{full.language ? ` · language ${full.language}` : ""}</span>
            {full.updated_at !== full.created_at && <span>Updated {new Date(full.updated_at).toLocaleString()}</span>}
            {full.completions && full.completions.length > 0 && (
              <span>Done {full.completions.length} time{full.completions.length > 1 ? "s" : ""}, last {new Date(full.completions[0].done_at).toLocaleString()}</span>
            )}
          </div>
        </div>
      </aside>
    </>
  );
}
