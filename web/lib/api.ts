// Typed calls to the API (/api/*, routed to FastAPI by the gateway or the Next.js rewrite).
import { activityHeaders, announceAuth, authCodeOf } from "./session";

export type Space = {
  id: string;
  name: string;
  kind: "normal" | "secured";
  color: string | null;
  icon: string | null;
  sort_order: number;
};

export type Status = "inbox" | "todo" | "in_progress" | "waiting" | "done" | "archived";
export type Kind = "voice" | "text" | "link" | "image" | "file";
export type View = "all" | "inbox" | "today" | "upcoming" | "overdue" | "flagged" | "done" | "archived" | "trash";

export type LinkMeta = {
  title: string | null;
  description: string | null;
  image: string | null;
  icon: string | null;
  site: string | null;
  url: string;
};

export type Item = {
  id: string;
  space_id: string;
  kind: Kind;
  title: string | null;
  body: string | null;
  source_url: string | null;
  file_key: string | null;
  file_name: string | null;
  file_type: string | null;
  file_size: number | null;
  link_meta: LinkMeta | null;
  transcript: string | null;
  language: string | null;
  tags: string[];
  status: Status;
  flag: string | null;
  priority: number | null;
  remind_at: string | null;
  remind_has_time: boolean;
  due_at: string | null;
  due_has_time: boolean;
  rrule: string | null;
  repeat_from: "schedule" | "completion" | null;
  processing_state: "pending" | "uploading" | "processing" | "ready" | "failed";
  completed_at: string | null;
  asr_model: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  space_kind?: "normal" | "secured";
  completions?: { done_at: string; due_was: string | null }[];
};

export type Overview = {
  views: Record<View, number>;
  spaces: Record<string, { open: number; total: number }>;
  tags: { tag: string; n: number }[];
};

export type ProviderKind = "openai" | "ollama" | "anthropic" | "indic-speak";
export type ModelPick = { id: string; kind: "text" | "speech" };
export type Provider = {
  id: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  has_key: boolean;
  models: ModelPick[];
  enabled: boolean;
};
export type UsableModel = {
  ref: string;
  provider: string;
  provider_kind: ProviderKind;
  model: string;
  kind: "text" | "speech";
  live: boolean;
};
export type DefaultModels = { fix: string | null; record: string | null; live: string | null };

export class ApiError extends Error {
  constructor(public status: number, message: string, public info?: Record<string, unknown>) {
    super(message);
  }
}

export const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

async function call<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  const res = await fetch(`/api${path}`, {
    ...rest,
    headers: { ...activityHeaders(), ...(json !== undefined ? { "content-type": "application/json" } : {}), ...(rest.headers as Record<string, string>) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  const authCode = path.startsWith("/auth/") ? null : await authCodeOf(res);
  if (authCode) announceAuth(authCode);
  if (!res.ok) {
    let detail = res.statusText;
    let info: Record<string, unknown> | undefined;
    try {
      const j = await res.json();
      if (j.detail && typeof j.detail === "object" && !Array.isArray(j.detail)) info = j.detail;
      detail = typeof j.detail === "string" ? j.detail : j.detail?.message ?? JSON.stringify(j.detail);
    } catch {}
    throw new ApiError(res.status, detail || `HTTP ${res.status}`, info);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

export const api = {
  spaces: () => call<Space[]>("/spaces"),
  createSpace: (s: { name: string; kind?: string; color?: string | null; icon?: string | null }) =>
    call<Space>("/spaces", { method: "POST", json: s }),
  updateSpace: (id: string, s: Partial<Space>) => call<Space>(`/spaces/${id}`, { method: "PATCH", json: s }),
  deleteSpace: (id: string) => call<void>(`/spaces/${id}`, { method: "DELETE" }),

  items: (p: { view: View; space_id?: string; q?: string; tag?: string; flag?: string; kind?: string; limit?: number; offset?: number }) => {
    const qs = new URLSearchParams({ tz: tz() });
    for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== "") qs.set(k, String(v));
    return call<{ items: Item[]; more: boolean }>(`/items?${qs}`);
  },
  reminders: () => call<{ items: Item[] }>(`/items?view=reminders&tz=${encodeURIComponent(tz())}&limit=200`),
  overview: () => call<Overview>(`/overview?tz=${encodeURIComponent(tz())}`),
  item: (id: string) => call<Item>(`/items/${id}`),
  update: (id: string, patch: Partial<Item>) =>
    call<Item>(`/items/${id}`, { method: "PATCH", json: { ...patch, tz: tz() } }),
  remove: (id: string, forever = false) => call<void>(`/items/${id}${forever ? "?forever=true" : ""}`, { method: "DELETE" }),
  restore: (id: string) => call<{ id: string }>(`/items/${id}/restore`, { method: "POST" }),
  retry: (id: string) => call<{ id: string }>(`/items/${id}/retry`, { method: "POST" }),

  providers: () => call<Provider[]>("/ai/providers"),
  createProvider: (p: { name: string; kind: ProviderKind; base_url?: string; api_key?: string; models?: ModelPick[] }) =>
    call<Provider>("/ai/providers", { method: "POST", json: p }),
  updateProvider: (id: string, p: Partial<Provider> & { api_key?: string }) =>
    call<Provider>(`/ai/providers/${id}`, { method: "PATCH", json: p }),
  deleteProvider: (id: string) => call<void>(`/ai/providers/${id}`, { method: "DELETE" }),
  available: (id: string) => call<ModelPick[]>(`/ai/providers/${id}/available`),
  models: () => call<{ models: UsableModel[]; defaults: DefaultModels }>("/ai/models"),
  setDefaults: (d: DefaultModels) => call<DefaultModels>("/ai/defaults", { method: "PUT", json: d }),
  fix: (b: { text: string; model?: string; instruction?: string; language?: string }) =>
    call<{ text: string; model: string }>("/ai/fix", { method: "POST", json: b }),
};

export type AuthStatus = {
  setup_needed: boolean;
  authenticated: boolean;
  locked: boolean;
  has_pin?: boolean;
  username?: string;
  lock_after_minutes?: number;
  device?: string;
  pin_tries_left?: number;
};
export type DeviceSession = { id: string; device: string; ip: string; created_at: string; last_seen: string; has_pin: boolean; current: boolean };

export const auth = {
  status: () => call<AuthStatus>("/auth/status"),
  setupStart: (b: { setup_code: string; username: string; password: string }) =>
    call<{ secret: string; otpauth_uri: string; qr_svg: string }>("/auth/setup/start", { method: "POST", json: b }),
  setupConfirm: (b: { setup_code: string; code: string }) =>
    call<{ recovery_codes: string[]; username: string }>("/auth/setup/confirm", { method: "POST", json: b }),
  login: (b: { username: string; password: string }) => call<{ mfa_token: string }>("/auth/login", { method: "POST", json: b }),
  mfa: (b: { mfa_token: string; code: string }) => call<{ ok: boolean; recovery_codes_left: number }>("/auth/mfa", { method: "POST", json: b }),
  logout: () => call<{ ok: boolean }>("/auth/logout", { method: "POST" }),
  lock: () => call<{ locked: boolean }>("/auth/lock", { method: "POST" }),
  unlock: (pin: string) => call<{ locked: boolean }>("/auth/unlock", { method: "POST", json: { pin } }),
  setPin: (pin: string) => call<{ has_pin: boolean }>("/auth/pin", { method: "PUT", json: { pin } }),
  removePin: () => call<{ has_pin: boolean }>("/auth/pin", { method: "DELETE" }),
  sessions: () => call<DeviceSession[]>("/auth/sessions"),
  revoke: (id: string) => call<{ ok: boolean }>(`/auth/sessions/${id}`, { method: "DELETE" }),
  changePassword: (b: { current: string; new: string }) => call<{ ok: boolean }>("/auth/password", { method: "POST", json: b }),
  recoveryCodes: (code: string) => call<{ recovery_codes: string[] }>("/auth/recovery-codes", { method: "POST", json: { code } }),
  settings: (b: { lock_after_minutes: number }) => call<{ lock_after_minutes: number }>("/auth/settings", { method: "PATCH", json: b }),
};

export const fileUrl = (id: string, download = false) => `/api/items/${id}/file${download ? "?download=true" : ""}`;
