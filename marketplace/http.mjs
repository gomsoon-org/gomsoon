import { check } from "./catalog.mjs";

/** Never log source files, issue bodies, credentials or model output, even for an HTTP error. */
export async function json(url, token, data, method = data === undefined ? "GET" : "POST") {
  check(token && new URL(url).protocol === "https:");
  const response = await fetch(url, {
    redirect: "error",
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(data === undefined ? 20_000 : 90_000),
  });
  if (!response.ok) throw new Error(`Marketplace request failed (${response.status})`);
  return response.json();
}

export const github = (token) => (path, data, method) => json("https://api.github.com" + path, token, data, method);
