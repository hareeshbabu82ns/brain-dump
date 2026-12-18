"use client";
import {
  AlertCircle, Archive, Bell, CalendarClock, Check, FileText, Flag, Globe, Image as ImageIcon, Link2, Loader2, Lock, Mic,
  Repeat, RotateCcw, StickyNote, Trash2,
} from "lucide-react";
import { fileUrl, Item, Space } from "../lib/api";
import { describeRule, formatBytes, friendly, isOverdue, relative } from "../lib/dates";
import { colorOf } from "./ui";

const KIND_ICON = { voice: Mic, text: StickyNote, link: Link2, image: ImageIcon, file: FileText };

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export function itemText(i: Item): string {
  if (i.kind === "voice") return i.transcript ?? "";
  return i.body ?? "";
}

export function ItemCard({
  item: i,
  space,
  showSpace,
  selected,
  onOpen,
  onToggleDone,
  onArchive,
  onDelete,
  onRestore,
}: {
  item: Item;
  space?: Space;
  showSpace: boolean;
  selected: boolean;
  onOpen: () => void;
  onToggleDone: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onRestore?: () => void;
}) {
  const Icon = KIND_ICON[i.kind] ?? StickyNote;
  const secured = (i.space_kind ?? space?.kind) === "secured";
  const text = itemText(i);
  const done = i.status === "done";
  const trashed = !!i.deleted_at;
  const overdue = !done && isOverdue(i.due_at, i.due_has_time);
  const title = i.title && !(i.kind === "voice" && i.title.startsWith("Recording ")) ? i.title : null;

  return (
    <article
      className={`card${selected ? " selected" : ""}${done ? " done" : ""}`}
      onClick={onOpen}
      onKeyDown={(e) => e.key === "Enter" && e.target === e.currentTarget && onOpen()}
      tabIndex={0}
      aria-label={secured ? `Encrypted ${i.kind}` : title ?? (text.slice(0, 60) || i.kind)}
    >
      {trashed ? (
        <div className="card-kind"><Trash2 size={15} /></div>
      ) : (i.remind_at || i.due_at || i.status !== "inbox") ? (
        <button
          className={`check${done ? " on" : ""}${i.priority ? ` p${i.priority}` : ""}`}
          onClick={(e) => (e.stopPropagation(), onToggleDone())}
          aria-label={done ? "Mark not done" : "Mark done"}
        >
          {done && <Check size={13} strokeWidth={3} />}
        </button>
      ) : (
        <div className="card-kind"><Icon size={15} /></div>
      )}

      <div className="card-body">
        {title && <div className="card-title">{title}</div>}

        {secured && text ? (
          <div className="card-text muted"><Lock size={13} /> Encrypted. Unlocking secured spaces comes in a later update.</div>
        ) : i.kind === "voice" && !text ? (
          <div className="card-text muted">
            {i.processing_state === "failed" ? "Transcription failed." : i.processing_state === "uploading" ? "Uploading…" : "Transcribing…"}
          </div>
        ) : text ? (
          <div className="card-text">{text}</div>
        ) : null}

        {i.kind === "link" && i.source_url && (
          <a className="link-card" href={i.source_url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
            {i.link_meta?.image && <img className="og" src={i.link_meta.image} alt="" loading="lazy" referrerPolicy="no-referrer" />}
            <div className="lc">
              <div className="lc-title">{i.link_meta?.title ?? i.source_url}</div>
              {i.link_meta?.description && <div className="lc-desc">{i.link_meta.description}</div>}
              <div className="lc-site">
                {i.link_meta?.icon ? <img src={i.link_meta.icon} alt="" referrerPolicy="no-referrer" onError={(e) => (e.currentTarget.style.display = "none")} /> : <Globe size={11} />}
                {i.link_meta?.site ?? hostOf(i.source_url)}
                {i.processing_state === "processing" && <Loader2 size={11} className="spin" />}
              </div>
            </div>
          </a>
        )}

        {i.kind === "image" && i.file_key && (
          <img src={fileUrl(i.id)} alt={i.file_name ?? ""} loading="lazy"
            style={{ display: "block", maxWidth: "100%", maxHeight: 260, borderRadius: 10, marginTop: text ? 8 : 0, objectFit: "cover" }} />
        )}
        {i.kind === "file" && i.file_key && (
          <a className="chip btnlike" style={{ marginTop: 8 }} href={fileUrl(i.id, true)} onClick={(e) => e.stopPropagation()}>
            <FileText size={12} /> {i.file_name ?? "Download"} <span className="muted">{formatBytes(i.file_size)}</span>
          </a>
        )}

        <div className="card-meta">
          {showSpace && space && (
            <span className="chip"><span className="dot" style={{ width: 7, height: 7, background: colorOf(space.color) }} />{space.name}</span>
          )}
          {i.flag && <span className="chip" style={{ color: colorOf(i.flag) }}><Flag size={11} fill="currentColor" /></span>}
          {i.remind_at && (
            <span className={`chip${isOverdue(i.remind_at, true) && !done ? " accent" : ""}`}>
              <Bell size={11} /> {friendly(i.remind_at, i.remind_has_time)}
            </span>
          )}
          {i.due_at && (
            <span className={`chip${overdue ? " danger" : ""}`}>
              <CalendarClock size={11} /> Due {friendly(i.due_at, i.due_has_time)}
            </span>
          )}
          {i.rrule && <span className="chip" title={describeRule(i.rrule)}><Repeat size={11} /> {describeRule(i.rrule)}</span>}
          {i.status !== "inbox" && i.status !== "done" && <span className="chip">{i.status.replace("_", " ")}</span>}
          {i.tags.map((t) => <span key={t} className="chip tag">#{t}</span>)}
          {i.processing_state === "failed" && i.kind !== "voice" && <span className="chip danger"><AlertCircle size={11} /> failed</span>}
          {i.kind === "voice" && i.processing_state === "processing" && <Loader2 size={12} className="spin" />}
          {i.language && i.kind === "voice" && <span className="chip">{i.language}</span>}
          <span className="spacer" />
          <span title={new Date(i.created_at).toLocaleString()}>{relative(i.created_at)}</span>
        </div>
      </div>

      <div className="card-actions" onClick={(e) => e.stopPropagation()}>
        {trashed ? (
          onRestore && <button className="btn ghost icon-btn sm" onClick={onRestore} title="Restore" aria-label="Restore"><RotateCcw size={14} /></button>
        ) : (
          <>
            <button className="btn ghost icon-btn sm" onClick={onToggleDone} title={done ? "Not done" : "Done"} aria-label="Toggle done"><Check size={14} /></button>
            <button className="btn ghost icon-btn sm" onClick={onArchive} title="Archive" aria-label="Archive"><Archive size={14} /></button>
            <button className="btn ghost icon-btn sm" onClick={onDelete} title="Move to trash" aria-label="Move to trash"><Trash2 size={14} /></button>
          </>
        )}
      </div>
    </article>
  );
}
