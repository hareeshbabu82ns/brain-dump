"use client";
import { useEffect } from "react";

/** Register the service worker (offline app shell, notifications). Needs HTTPS or localhost. */
export function ServiceWorker() {
  useEffect(() => {
    if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
    navigator.serviceWorker.register("/sw.js").catch(() => {});
    // A notification was clicked: open the app.
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data?.type === "open") window.focus();
    });
  }, []);
  return null;
}
