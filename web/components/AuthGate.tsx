"use client";
import { Brain, Copy, Delete, KeyRound, Loader2, Lock, LogOut, ShieldCheck, Smartphone } from "lucide-react";
import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, auth, AuthStatus } from "../lib/api";
import { flush } from "../lib/outbox";
import { checkPinLocally, forgetPin, idleMs, localPinLength, markActive, onAuth, rememberPin } from "../lib/session";

type Screen = "loading" | "setup" | "login" | "locked" | "app" | "offline";

/** Shows account setup, sign-in, or the PIN lock in front of the app. The app stays mounted
 * (hidden) while locked, so a half-typed dump survives locking. */
export function AuthGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [screen, setScreen] = useState<Screen>("loading");
  const [pinPrompt, setPinPrompt] = useState(false);
  const [everIn, setEverIn] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const s = await auth.status();
      setStatus(s);
      if (s.setup_needed) setScreen("setup");
      else if (!s.authenticated) {
        forgetPin();
        setScreen("login");
      } else if (s.locked) setScreen("locked");
      else {
        setScreen("app");
        setEverIn(true);
      }
      return s;
    } catch {
      // Offline: open the app if this device was signed in before (its outbox works offline),
      // behind the PIN if it has one.
      setScreen(localStorage.getItem("signed_in") ? (localPinLength() ? "locked" : "app") : "offline");
      if (localStorage.getItem("signed_in")) setEverIn(true);
      return null;
    }
  }, []);

  useEffect(() => void refresh(), [refresh]);
  useEffect(() => {
    if (screen === "app") localStorage.setItem("signed_in", "1");
    if (screen === "login" || screen === "setup") localStorage.removeItem("signed_in");
  }, [screen]);

  // The server said "sign in" or "locked" (in the middle of using the app).
  useEffect(() => onAuth((code) => setScreen(code === "locked" ? "locked" : "login")), []);
  useEffect(() => {
    const h = () => void refresh();
    window.addEventListener("bd-auth-changed", h);
    return () => window.removeEventListener("bd-auth-changed", h);
  }, [refresh]);

  // Lock on this device too, without waiting for a request: after the idle time with a PIN set.
  useEffect(() => {
    if (screen !== "app" || !status?.has_pin) return;
    const limit = (status.lock_after_minutes ?? 5) * 60_000;
    let hiddenAt = 0;
    const check = () => {
      if (idleMs() > limit || (hiddenAt && Date.now() - hiddenAt > limit)) setScreen("locked");
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") hiddenAt = Date.now();
      else {
        check();
        hiddenAt = 0;
      }
    };
    const t = setInterval(check, 10_000);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [screen, status]);

  // After signing in on a phone or tablet, offer a PIN for this device.
  useEffect(() => {
    if (screen === "app" && status && !status.has_pin && localStorage.getItem("pin_prompt") !== "skip"
        && (matchMedia("(pointer: coarse)").matches || matchMedia("(display-mode: standalone)").matches)) {
      setPinPrompt(true);
    }
  }, [screen, status]);

  const enter = async () => {
    markActive();
    const s = await refresh();
    if (s?.authenticated && !s.locked) void flush();
  };

  return (
    <>
      {everIn && <div style={{ display: screen === "app" ? "contents" : "none" }}>{children}</div>}
      {screen === "loading" && <Splash />}
      {screen === "offline" && (
        <Card title="You're offline" icon={<Lock size={20} />}>
          <p className="muted small">Sign in needs the network the first time on a device. Try again once you're connected.</p>
          <button className="btn primary" onClick={() => void refresh()}>Try again</button>
        </Card>
      )}
      {screen === "setup" && <Setup onDone={enter} />}
      {screen === "login" && <Login onDone={enter} />}
      {screen === "locked" && (
        <LockScreen status={status} onUnlocked={enter} onSignOut={async () => {
          await auth.logout().catch(() => {});
          forgetPin();
          setScreen("login");
        }} />
      )}
      {pinPrompt && screen === "app" && (
        <PinSetup
          onDone={async () => {
            setPinPrompt(false);
            await refresh();
          }}
          onSkip={() => {
            localStorage.setItem("pin_prompt", "skip");
            setPinPrompt(false);
          }}
        />
      )}
    </>
  );
}

// ---------- pieces ----------

function Splash() {
  return (
    <div className="auth-page">
      <span className="brand-mark big"><Brain size={28} /></span>
    </div>
  );
}

function Card({ title, icon, children, wide }: { title: string; icon?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <div className="auth-page">
      <div className={`auth-card${wide ? " wide" : ""}`}>
        <div className="auth-head">
          <span className="brand-mark big">{icon ?? <Brain size={24} />}</span>
          <h1>{title}</h1>
        </div>
        {children}
      </div>
    </div>
  );
}

function Err({ text }: { text: string }) {
  return text ? <div className="banner error small">{text}</div> : null;
}

function msg(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

function CodeInput({ value, onChange, autoFocus, recovery }: { value: string; onChange: (v: string) => void; autoFocus?: boolean; recovery?: boolean }) {
  return (
    <input className="input code-input" value={value} autoFocus={autoFocus} spellCheck={false}
      inputMode={recovery ? "text" : "numeric"} autoComplete="one-time-code" maxLength={recovery ? 12 : 7}
      placeholder={recovery ? "abcd-efgh" : "123 456"} aria-label={recovery ? "Recovery code" : "6-digit code"}
      onChange={(e) => onChange(recovery ? e.target.value : e.target.value.replace(/[^\d ]/g, ""))} />
  );
}

// ---------- first run ----------

function Setup({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState<"account" | "app" | "codes">("account");
  const [setupCode, setSetupCode] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [qr, setQr] = useState<{ secret: string; otpauth_uri: string; qr_svg: string } | null>(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  async function start(e: FormEvent) {
    e.preventDefault();
    if (password !== password2) return setError("The passwords don't match");
    setBusy(true);
    setError("");
    try {
      setQr(await auth.setupStart({ setup_code: setupCode, username, password }));
      setStep("app");
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  }

  async function confirm(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      setCodes((await auth.setupConfirm({ setup_code: setupCode, code })).recovery_codes);
      setStep("codes");
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  }

  if (step === "account") {
    return (
      <Card title="Create your account">
        <p className="muted small">
          Brain dump has one account: yours. To prove you run this server, enter the setup code from the API&apos;s log
          (in Coolify: the api service&apos;s logs, a line saying &ldquo;setup code&rdquo;).
        </p>
        <form className="auth-form" onSubmit={start}>
          <label className="field">Setup code<input className="input" value={setupCode} onChange={(e) => setSetupCode(e.target.value)} autoFocus
            placeholder="ABCD-EFGH-JKLM" spellCheck={false} autoCapitalize="characters" /></label>
          <label className="field">Username<input className="input" value={username} onChange={(e) => setUsername(e.target.value)}
            autoComplete="username" autoCapitalize="none" spellCheck={false} /></label>
          <label className="field">Password <span className="muted">(10 characters or more)</span>
            <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" minLength={10} /></label>
          <label className="field">Password again<input className="input" type="password" value={password2} onChange={(e) => setPassword2(e.target.value)} autoComplete="new-password" /></label>
          <Err text={error} />
          <button className="btn primary" disabled={busy || !setupCode || !username || password.length < 10}>
            {busy && <Loader2 size={14} className="spin" />} Continue
          </button>
        </form>
      </Card>
    );
  }
  if (step === "app") {
    return (
      <Card title="Set up two-step sign-in" icon={<Smartphone size={22} />}>
        <p className="muted small">
          Scan this with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Bitwarden, Authy),
          then enter the 6-digit code it shows.
        </p>
        {qr && (
          <>
            <a href={qr.otpauth_uri} className="qr" dangerouslySetInnerHTML={{ __html: qr.qr_svg }} aria-label="Open in authenticator app" />
            <details className="small muted">
              <summary>Can&apos;t scan? Enter this key instead</summary>
              <code className="secret">{qr.secret.match(/.{1,4}/g)?.join(" ")}</code>
            </details>
          </>
        )}
        <form className="auth-form" onSubmit={confirm}>
          <CodeInput value={code} onChange={setCode} autoFocus />
          <Err text={error} />
          <button className="btn primary" disabled={busy || code.replace(/\D/g, "").length !== 6}>
            {busy && <Loader2 size={14} className="spin" />} Verify
          </button>
        </form>
      </Card>
    );
  }
  return (
    <Card title="Save your recovery codes" icon={<KeyRound size={22} />} wide>
      <p className="muted small">
        If you lose your phone, each of these signs you in once instead of a code. Keep them somewhere safe, such as your
        password manager. They won&apos;t be shown again.
      </p>
      <RecoveryCodes codes={codes} />
      <label className="row small"><input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I&apos;ve saved them</label>
      <button className="btn primary" disabled={!saved} onClick={onDone}>Open Brain dump</button>
    </Card>
  );
}

export function RecoveryCodes({ codes }: { codes: string[] }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="recovery">
      <div className="recovery-grid">{codes.map((c) => <code key={c}>{c}</code>)}</div>
      <button className="btn sm" onClick={() => void navigator.clipboard?.writeText(codes.join("\n")).then(() => setCopied(true))}>
        <Copy size={13} /> {copied ? "Copied" : "Copy all"}
      </button>
    </div>
  );
}

// ---------- sign in ----------

function Login({ onDone }: { onDone: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState("");
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submitPassword(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      setToken((await auth.login({ username, password })).mfa_token);
      setPassword("");
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  }

  async function submitCode(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r = await auth.mfa({ mfa_token: token, code });
      if (recovery) alert(`Signed in with a recovery code. ${r.recovery_codes_left} left: make new ones in Settings > Security.`);
      onDone();
    } catch (e) {
      const m = msg(e);
      setError(m);
      if (/too long|sign in again/.test(m)) setToken("");
    } finally {
      setBusy(false);
    }
  }

  if (!token) {
    return (
      <Card title="Sign in">
        <form className="auth-form" onSubmit={submitPassword}>
          <label className="field">Username<input className="input" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus
            autoComplete="username" autoCapitalize="none" spellCheck={false} /></label>
          <label className="field">Password<input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password" /></label>
          <Err text={error} />
          <button className="btn primary" disabled={busy || !username || !password}>{busy && <Loader2 size={14} className="spin" />} Continue</button>
        </form>
      </Card>
    );
  }
  return (
    <Card title="Two-step sign-in" icon={<ShieldCheck size={22} />}>
      <p className="muted small">{recovery ? "Enter one of your recovery codes." : "Enter the 6-digit code from your authenticator app."}</p>
      <form className="auth-form" onSubmit={submitCode}>
        <CodeInput key={String(recovery)} value={code} onChange={setCode} autoFocus recovery={recovery} />
        <Err text={error} />
        <button className="btn primary" disabled={busy || !code.trim()}>{busy && <Loader2 size={14} className="spin" />} Sign in</button>
      </form>
      <button className="btn ghost sm" onClick={() => (setRecovery(!recovery), setCode(""), setError(""))}>
        {recovery ? "Use the authenticator app" : "Lost your phone? Use a recovery code"}
      </button>
    </Card>
  );
}

// ---------- PIN ----------

function PinPad({ length, onSubmit, busy, error, shake }: {
  length: number | null; onSubmit: (pin: string) => void; busy: boolean; error: string; shake: number;
}) {
  const [pin, setPin] = useState("");
  const submitted = useRef("");
  useEffect(() => setPin(""), [shake]);
  useEffect(() => {
    if (length && pin.length === length && submitted.current !== pin + shake) {
      submitted.current = pin + shake;
      onSubmit(pin);
    }
  }, [pin, length, onSubmit, shake]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key)) setPin((p) => (p.length < 8 ? p + e.key : p));
      else if (e.key === "Backspace") setPin((p) => p.slice(0, -1));
      else if (e.key === "Enter" && pin.length >= 4) onSubmit(pin);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pin, onSubmit]);
  const dots = length ?? Math.max(4, pin.length);
  return (
    <div className="pinpad">
      <div className={`pin-dots${shake ? " shake" : ""}`} key={shake} aria-label={`${pin.length} digits entered`}>
        {Array.from({ length: dots }, (_, i) => <span key={i} className={i < pin.length ? "on" : ""} />)}
      </div>
      <div className="pin-error">{busy ? <Loader2 size={14} className="spin" /> : error}</div>
      <div className="pin-keys">
        {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => (
          <button key={d} onClick={() => setPin((p) => (p.length < 8 ? p + d : p))} disabled={busy}>{d}</button>
        ))}
        {length ? <span /> : <button className="ok" disabled={pin.length < 4 || busy} onClick={() => onSubmit(pin)}>OK</button>}
        <button onClick={() => setPin((p) => (p.length < 8 ? p + "0" : p))} disabled={busy}>0</button>
        <button className="del" onClick={() => setPin((p) => p.slice(0, -1))} aria-label="Delete" disabled={busy}><Delete size={20} /></button>
      </div>
    </div>
  );
}

function LockScreen({ status, onUnlocked, onSignOut }: { status: AuthStatus | null; onUnlocked: () => void; onSignOut: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [shake, setShake] = useState(0);
  const length = localPinLength();

  const submit = useCallback(async (pin: string) => {
    setBusy(true);
    setError("");
    try {
      await auth.unlock(pin);
      await rememberPin(pin);
      onUnlocked();
    } catch (e) {
      const m = msg(e);
      if (/fetch|network|Failed/i.test(m) && !navigator.onLine) {
        // Offline: check on the device, so capture keeps working; the server unlocks once online.
        if (await checkPinLocally(pin)) return onUnlocked();
        setError("Wrong PIN");
      } else if (/sign in again|Sign in/i.test(m)) {
        onSignOut();
        return;
      } else {
        const left = e instanceof ApiError ? (e.info?.tries_left as number | undefined) : undefined;
        setError(left !== undefined ? `Wrong PIN · ${left} ${left === 1 ? "try" : "tries"} left` : m);
      }
      setShake((s) => s + 1);
    } finally {
      setBusy(false);
    }
  }, [onUnlocked, onSignOut]);

  return (
    <div className="auth-page lock">
      <div className="auth-card lock-card">
        <div className="auth-head">
          <span className="brand-mark big"><Lock size={22} /></span>
          <h1>Locked</h1>
          <p className="muted small">{status?.username ? `${status.username} · ` : ""}Enter this device&apos;s PIN</p>
        </div>
        <PinPad length={length} onSubmit={(p) => void submit(p)} busy={busy} error={error} shake={shake} />
        <button className="btn ghost sm" onClick={onSignOut}><LogOut size={13} /> Forgot it? Sign in again</button>
      </div>
    </div>
  );
}

export function PinSetup({ onDone, onSkip }: { onDone: () => void; onSkip?: () => void }) {
  const [first, setFirst] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [shake, setShake] = useState(0);

  const submit = useCallback(async (pin: string) => {
    if (!first) {
      setFirst(pin);
      setShake((s) => s + 1);
      return;
    }
    if (pin !== first) {
      setError("They don't match. Start again.");
      setFirst("");
      setShake((s) => s + 1);
      return;
    }
    setBusy(true);
    try {
      await auth.setPin(pin);
      await rememberPin(pin);
      onDone();
    } catch (e) {
      setError(msg(e));
      setFirst("");
      setShake((s) => s + 1);
    } finally {
      setBusy(false);
    }
  }, [first, onDone]);

  return (
    <>
      <div className="backdrop" style={{ zIndex: 70 }} />
      <div className="auth-page overlay">
        <div className="auth-card lock-card">
          <div className="auth-head">
            <span className="brand-mark big"><KeyRound size={22} /></span>
            <h1>{first ? "Enter it again" : "Set a PIN for this device"}</h1>
            <p className="muted small">
              {first ? "To make sure." : "4 to 8 digits. The app locks when you leave it for a few minutes, and the PIN opens it again."}
            </p>
          </div>
          <PinPad length={first ? first.length : null} onSubmit={(p) => void submit(p)} busy={busy} error={error} shake={shake} />
          {onSkip && <button className="btn ghost sm" onClick={onSkip}>Not now</button>}
        </div>
      </div>
    </>
  );
}
