// Dates for reminders and due dates, and the repeat presets (RRULE).

export const DEFAULT_REMIND_HOUR = 9; // a date alone reminds that morning

export function startOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export function addDays(d: Date, n: number) {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

function at(d: Date, h: number, m = 0) {
  const x = new Date(d);
  x.setHours(h, m, 0, 0);
  return x;
}

/** Quick picks for "remind me": later today, this evening, tomorrow, this weekend, next week. */
export function quickPicks(now = new Date()): { label: string; at: Date; hasTime: boolean }[] {
  const picks: { label: string; at: Date; hasTime: boolean }[] = [];
  const later = new Date(now.getTime() + 3 * 3600_000);
  later.setMinutes(0, 0, 0);
  if (later.getDate() === now.getDate() && later.getHours() < 21) picks.push({ label: "Later today", at: later, hasTime: true });
  if (now.getHours() < 18) picks.push({ label: "This evening", at: at(now, 18), hasTime: true });
  picks.push({ label: "Tomorrow", at: at(addDays(now, 1), DEFAULT_REMIND_HOUR), hasTime: true });
  const toSat = (6 - now.getDay() + 7) % 7 || 7;
  if (toSat > 1) picks.push({ label: "This weekend", at: at(addDays(now, toSat), DEFAULT_REMIND_HOUR), hasTime: true });
  const toMon = (1 - now.getDay() + 7) % 7 || 7;
  picks.push({ label: "Next week", at: at(addDays(now, toMon), DEFAULT_REMIND_HOUR), hasTime: true });
  return picks;
}

const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** "Today 5:00 PM", "Tomorrow", "Mon, Dec 21", "Yesterday 9:00 AM". */
export function friendly(iso: string, hasTime: boolean, now = new Date()): string {
  const d = new Date(iso);
  const diff = Math.round((startOfDay(d).getTime() - startOfDay(now).getTime()) / 86400_000);
  const day =
    diff === 0 ? "Today" : diff === 1 ? "Tomorrow" : diff === -1 ? "Yesterday" :
    Math.abs(diff) < 7 && diff > 0 ? new Intl.DateTimeFormat(undefined, { weekday: "long" }).format(d) : dayFmt.format(d);
  return hasTime ? `${day} ${timeFmt.format(d)}` : day;
}

export function relative(iso: string, now = new Date()): string {
  const s = Math.round((now.getTime() - new Date(iso).getTime()) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.round(s / 86400)}d ago`;
  return dayFmt.format(new Date(iso));
}

export function isOverdue(iso: string | null, hasTime: boolean, now = new Date()) {
  if (!iso) return false;
  const d = new Date(iso);
  return hasTime ? d < now : d < startOfDay(now);
}

/** Value for <input type="datetime-local"> / "date" in local time. */
export function toLocalInput(iso: string | null, withTime: boolean): string {
  if (!iso) return "";
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return withTime ? `${date}T${p(d.getHours())}:${p(d.getMinutes())}` : date;
}

export function fromLocalInput(v: string, withTime: boolean): string | null {
  if (!v) return null;
  if (withTime) return new Date(v).toISOString();
  const [y, m, d] = v.split("-").map(Number);
  return new Date(y, m - 1, d, DEFAULT_REMIND_HOUR).toISOString();
}

export const REPEATS: { label: string; rule: string | null }[] = [
  { label: "Never", rule: null },
  { label: "Daily", rule: "FREQ=DAILY" },
  { label: "Weekdays", rule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" },
  { label: "Weekly", rule: "FREQ=WEEKLY" },
  { label: "Every 2 weeks", rule: "FREQ=WEEKLY;INTERVAL=2" },
  { label: "Monthly", rule: "FREQ=MONTHLY" },
  { label: "Every 3 months", rule: "FREQ=MONTHLY;INTERVAL=3" },
  { label: "Yearly", rule: "FREQ=YEARLY" },
];

const UNITS: Record<string, string> = { DAILY: "day", WEEKLY: "week", MONTHLY: "month", YEARLY: "year" };
const DAYS: Record<string, string> = { MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat", SU: "Sun" };

export function describeRule(rule: string | null): string {
  if (!rule) return "";
  const preset = REPEATS.find((r) => r.rule === rule);
  if (preset) return preset.label;
  const parts = Object.fromEntries(rule.split(";").map((p) => p.split("=") as [string, string]));
  const n = Number(parts.INTERVAL ?? 1);
  const unit = UNITS[parts.FREQ] ?? "time";
  let s = n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
  if (parts.BYDAY) s += ` on ${parts.BYDAY.split(",").map((d) => DAYS[d.slice(-2)] ? (d.length > 2 ? `${d.slice(0, -2)} ` : "") + DAYS[d.slice(-2)] : d).join(", ")}`;
  if (parts.COUNT) s += `, ${parts.COUNT} times`;
  if (parts.UNTIL) s += `, until ${parts.UNTIL.slice(0, 4)}-${parts.UNTIL.slice(4, 6)}-${parts.UNTIL.slice(6, 8)}`;
  return s;
}

export function formatBytes(n: number | null): string {
  if (!n) return "";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 && i ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}
