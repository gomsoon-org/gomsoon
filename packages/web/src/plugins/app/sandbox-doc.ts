/**
 * Builds the self-contained srcDoc HTML loaded inside each sandboxed plugin iframe.
 */
import type { PluginThemeSnapshot } from "./sandbox-protocol.js";

/**
 * Strict sandbox CSP: blocks all network access, form submissions, and base URI overrides while
 * allowing the inline bootstrap script and plugin CommonJS evaluation inside the opaque-origin frame.
 */
export const SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'";

/** Escapes sequences that could close an inline <script> tag or start an HTML comment inside srcDoc. */
export function escapeInlineScript(code: string): string {
  return code.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
}

function escapeInlineStyle(css: string): string {
  return css.replace(/<\/style/gi, "<\\/style");
}

const SAFE_CSS_VALUE = /^[#(),.%\s\w+-]+$/;

function themeCssBlock(theme: PluginThemeSnapshot): string {
  const vars = Object.entries(theme.tokens)
    .filter(([key, value]) => /^--gm-[a-z0-9-]+$/i.test(key) && SAFE_CSS_VALUE.test(value))
    .map(([key, value]) => `  ${key}: ${value};`)
    .join("\n");
  const scheme = theme.scheme === "light" ? "light" : "dark";
  return `:root {\n  color-scheme: ${scheme};\n${vars}\n}`;
}

export function buildSandboxSrcDoc(params: {
  token: string;
  guestScript: string;
  guestStyles: string;
  theme: PluginThemeSnapshot;
}): string {
  const scheme = params.theme.scheme === "light" ? "light" : "dark";
  const narrowAttr = params.theme.narrow ? ' data-narrow="true"' : "";
  const boot = `window.__GOMSOON_SANDBOX_TOKEN__=${JSON.stringify(params.token)};\n${params.guestScript}`;
  return [
    "<!doctype html>",
    `<html lang="en" data-theme="${scheme}"${narrowAttr}>`,
    "<head>",
    '<meta charset="UTF-8" />',
    `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}" />`,
    `<style id="gm-theme">${escapeInlineStyle(themeCssBlock(params.theme))}</style>`,
    `<style id="gm-plugin-base">${escapeInlineStyle(params.guestStyles)}</style>`,
    "</head>",
    "<body>",
    '<div id="plugin-root"></div>',
    `<script>${escapeInlineScript(boot)}</script>`,
    "</body>",
    "</html>",
  ].join("\n");
}
