/**
 * Reads Gomsoon's CSS theme tokens and light/dark scheme from the host document and notifies
 * sandboxed plugin iframes whenever the host theme changes.
 */
import type { PluginThemeSnapshot, ThemeScheme } from "./sandbox-protocol.js";

export const THEME_TOKEN_NAMES = [
  "--gm-bg",
  "--gm-canvas",
  "--gm-panel",
  "--gm-surface",
  "--gm-elevated",
  "--gm-surface-deep",
  "--gm-border",
  "--gm-border-strong",
  "--gm-ink",
  "--gm-ink-soft",
  "--gm-muted",
  "--gm-accent",
  "--gm-accent-ink",
  "--gm-accent-soft",
  "--gm-amber",
  "--gm-amber-soft",
  "--gm-success",
  "--gm-success-soft",
  "--gm-danger",
  "--gm-danger-soft",
  "--gm-blue",
] as const;

export const DARK_THEME_TOKENS: Record<string, string> = {
  "--gm-bg": "#171717",
  "--gm-canvas": "#212121",
  "--gm-panel": "#171717",
  "--gm-surface": "#1b1b1d",
  "--gm-elevated": "#262629",
  "--gm-surface-deep": "#121214",
  "--gm-border": "#2e2e32",
  "--gm-border-strong": "#3f3f46",
  "--gm-ink": "#f3f4f6",
  "--gm-ink-soft": "#d4d4d8",
  "--gm-muted": "#9ca3af",
  "--gm-accent": "#10a37f",
  "--gm-accent-ink": "#a7f3d0",
  "--gm-accent-soft": "rgba(16, 163, 127, 0.16)",
  "--gm-amber": "#e09f3e",
  "--gm-amber-soft": "rgba(224, 159, 62, 0.14)",
  "--gm-success": "#34d399",
  "--gm-success-soft": "rgba(52, 211, 153, 0.12)",
  "--gm-danger": "#ef4444",
  "--gm-danger-soft": "rgba(239, 68, 68, 0.14)",
  "--gm-blue": "#60a5fa",
};

export const LIGHT_THEME_TOKENS: Record<string, string> = {
  "--gm-bg": "#f5f5f5",
  "--gm-canvas": "#ffffff",
  "--gm-panel": "#f5f5f5",
  "--gm-surface": "#fafafa",
  "--gm-elevated": "#f0f0f2",
  "--gm-surface-deep": "#ebebee",
  "--gm-border": "#e4e4e7",
  "--gm-border-strong": "#d4d4d8",
  "--gm-ink": "#18181b",
  "--gm-ink-soft": "#3f3f46",
  "--gm-muted": "#71717a",
  "--gm-accent": "#0d9470",
  "--gm-accent-ink": "#065f46",
  "--gm-accent-soft": "rgba(13, 148, 112, 0.14)",
  "--gm-amber": "#b45309",
  "--gm-amber-soft": "rgba(180, 83, 9, 0.12)",
  "--gm-success": "#059669",
  "--gm-success-soft": "rgba(5, 150, 105, 0.12)",
  "--gm-danger": "#dc2626",
  "--gm-danger-soft": "rgba(220, 38, 38, 0.12)",
  "--gm-blue": "#2563eb",
};

function detectScheme(doc: Document): ThemeScheme {
  const root = doc.documentElement;
  const attr = root.getAttribute("data-theme")?.trim().toLowerCase();
  if (attr === "light" || attr === "dark") return attr;
  if (root.classList.contains("light") || root.classList.contains("theme-light")) return "light";
  if (root.classList.contains("dark") || root.classList.contains("theme-dark")) return "dark";

  const view = doc.defaultView;
  if (view && typeof view.getComputedStyle === "function") {
    const computed = view.getComputedStyle(root);
    const scheme = computed.colorScheme?.trim().toLowerCase();
    if (scheme === "light") return "light";
    if (scheme === "dark") return "dark";
  }

  return "dark";
}

export function readHostTheme(doc: Document | undefined = typeof document !== "undefined" ? document : undefined): PluginThemeSnapshot {
  if (!doc) {
    return { scheme: "dark", narrow: false, tokens: { ...DARK_THEME_TOKENS } };
  }
  const scheme = detectScheme(doc);
  const fallback = scheme === "light" ? LIGHT_THEME_TOKENS : DARK_THEME_TOKENS;
  const tokens: Record<string, string> = { ...fallback };
  const view = doc.defaultView;
  const narrow = typeof view?.innerWidth === "number" && view.innerWidth > 0 ? view.innerWidth <= 860 : false;
  if (view && typeof view.getComputedStyle === "function") {
    const computed = view.getComputedStyle(doc.documentElement);
    for (const name of THEME_TOKEN_NAMES) {
      const value = computed.getPropertyValue(name).trim();
      if (value) tokens[name] = value;
    }
  }
  return { scheme, narrow, tokens };
}

export function subscribeHostTheme(
  onChange: (theme: PluginThemeSnapshot) => void,
  win: Window | undefined = typeof window !== "undefined" ? window : undefined,
): () => void {
  if (!win || !win.document) return () => {};
  let last = JSON.stringify(readHostTheme(win.document));
  const check = () => {
    const next = readHostTheme(win.document);
    const serialized = JSON.stringify(next);
    if (serialized === last) return;
    last = serialized;
    onChange(next);
  };

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(check);
    observer.observe(win.document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
  }

  const media = typeof win.matchMedia === "function" ? win.matchMedia("(prefers-color-scheme: dark)") : null;
  media?.addEventListener?.("change", check);
  win.addEventListener("resize", check);

  return () => {
    observer?.disconnect();
    media?.removeEventListener?.("change", check);
    win.removeEventListener("resize", check);
  };
}
