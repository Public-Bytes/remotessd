// Turnstile, Cloudflare's human check, on the sign-in form. The server asks for a passing token only when
// the address has no account yet, so people who already have one sign in even when the widget can't load.
// The widget stays hidden unless Cloudflare wants a click ("interaction-only").
import { useEffect, useRef, useState } from "react";
import { api } from "./api";

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, o: Record<string, unknown>) => string;
      reset: (id?: string) => void;
      remove: (id?: string) => void;
      getResponse: (id?: string) => string | undefined;
    };
  }
}

const SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let loading: Promise<void> | null = null;
function load(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  loading ||= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = SRC; s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { loading = null; reject(new Error("turnstile did not load")); };
    document.head.appendChild(s);
  });
  return loading;
}

// Renders the widget into the returned ref when the deployment has a sitekey. token() waits up to
// `waitMs` for a token (the check runs in the background) and gives "" if there is none; reset() gets a
// fresh one after each use, since a token is good for one check only.
export function useTurnstile() {
  const el = useRef<HTMLDivElement>(null);
  const id = useRef<string | null>(null);
  const tok = useRef("");
  const [shown, setShown] = useState(false); // true while the widget shows a challenge
  useEffect(() => {
    let gone = false;
    api.config().then((c) => c.turnstileSiteKey ? load().then(() => {
      if (gone || !el.current || !window.turnstile) return;
      id.current = window.turnstile.render(el.current, {
        sitekey: c.turnstileSiteKey, action: "signin", size: "flexible", appearance: "interaction-only",
        theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
        callback: (t: string) => { tok.current = t; },
        "expired-callback": () => { tok.current = ""; },
        "error-callback": () => { tok.current = ""; },
        "before-interactive-callback": () => setShown(true),
        "after-interactive-callback": () => setShown(false),
      });
    }) : undefined).catch(() => { /* no widget: existing accounts still sign in */ });
    return () => { gone = true; if (id.current && window.turnstile) window.turnstile.remove(id.current); id.current = null; };
  }, []);
  return {
    el, shown,
    async token(waitMs = 5000) {
      const end = Date.now() + waitMs;
      while (!tok.current && id.current && Date.now() < end) await new Promise((r) => setTimeout(r, 150));
      return tok.current;
    },
    reset() { tok.current = ""; if (id.current && window.turnstile) window.turnstile.reset(id.current); },
  };
}
