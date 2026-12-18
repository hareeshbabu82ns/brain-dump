// Sign-in state shared by the API client, the outbox and the lock screen.
//
// A device with a PIN locks after `lock_after_minutes` without use. "Use" means the app is on
// screen and was touched in the last minute: only then do requests carry `x-bd-active: 1`, which
// is what the server counts. So the app locks whether it sits idle on screen or in the background.

export type AuthCode = "login_required" | "locked";

let lastInteraction = Date.now();

if (typeof window !== "undefined") {
  const mark = () => (lastInteraction = Date.now());
  for (const ev of ["pointerdown", "keydown", "touchstart", "wheel"]) window.addEventListener(ev, mark, { passive: true });
}

export function idleMs() {
  return Date.now() - lastInteraction;
}

export function markActive() {
  lastInteraction = Date.now();
}

/** Headers every API request carries. */
export function activityHeaders(): Record<string, string> {
  const on = typeof document !== "undefined" && document.visibilityState === "visible" && idleMs() < 60_000;
  return on ? { "x-bd-active": "1" } : {};
}

/** The server said the device is signed out or locked: tell the app (AuthGate shows the screen). */
export function announceAuth(code: AuthCode) {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent<AuthCode>("bd-auth", { detail: code }));
}

export function onAuth(fn: (code: AuthCode) => void): () => void {
  const h = (e: Event) => fn((e as CustomEvent<AuthCode>).detail);
  window.addEventListener("bd-auth", h);
  return () => window.removeEventListener("bd-auth", h);
}

/** Sign-in settings changed (PIN set or removed, lock time): AuthGate reloads its status. */
export function announceAuthChanged() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("bd-auth-changed"));
}

/** Read a 401 answer: which screen it asks for, if any. */
export async function authCodeOf(res: Response): Promise<AuthCode | null> {
  if (res.status !== 401) return null;
  try {
    const j = await res.clone().json();
    const code = j?.detail?.code;
    return code === "locked" ? "locked" : "login_required";
  } catch {
    return "login_required";
  }
}

// ---- offline PIN check ----
// So a locked device can still be unlocked to capture offline, it keeps a salted PBKDF2 of its
// PIN. Online, the server's check is what counts; this only opens the app's screen.

const LOCAL_PIN = "pin_verifier";

async function derive(pin: string, salt: Uint8Array<ArrayBuffer>): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 310_000 }, key, 256);
  return btoa(String.fromCharCode(...new Uint8Array(bits)));
}

export async function rememberPin(pin: string) {
  if (!crypto?.subtle) return;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  localStorage.setItem(LOCAL_PIN, JSON.stringify({ salt: btoa(String.fromCharCode(...salt)), hash: await derive(pin, salt), len: pin.length }));
}

export function forgetPin() {
  localStorage.removeItem(LOCAL_PIN);
}

export function localPinLength(): number | null {
  try {
    return JSON.parse(localStorage.getItem(LOCAL_PIN) ?? "null")?.len ?? null;
  } catch {
    return null;
  }
}

export async function checkPinLocally(pin: string): Promise<boolean> {
  try {
    const v = JSON.parse(localStorage.getItem(LOCAL_PIN) ?? "null");
    if (!v || !crypto?.subtle) return false;
    const salt = Uint8Array.from(atob(v.salt), (c) => c.charCodeAt(0));
    return (await derive(pin, salt)) === v.hash;
  } catch {
    return false;
  }
}
