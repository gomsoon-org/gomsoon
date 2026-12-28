import { randomUUID } from "node:crypto";
import type { ContextUsage } from "@gomsoon/protocol";
import { z } from "zod";

export const ContextDefaultSchema = z.object({
  limit: z.number().int().positive(),
  // Claude can report only the requested window on the next launch.
  measured: z.object({
    model: z.string(),
    account: z.string().nullable(),
    capacity: z.number().int().positive(),
    autoWindow: z.number().int().positive().optional(),
  }).optional(),
});
export type ContextDefault = z.infer<typeof ContextDefaultSchema>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function reading(used: unknown, window: unknown, compact: boolean): ContextUsage | undefined {
  if (!count(used) || !count(window) || window === 0) return;
  return { id: randomUUID(), used, window, choices: [], compact };
}

export function codexUsage(data: unknown) {
  if (!record(data) || !record(data.last)) return;
  // total accumulates the cost of every call. Only last describes the live window.
  const result = reading(data.last.totalTokens, data.modelContextWindow, true);
  if (result) result.choices = thresholds(result.window);
  return result;
}

function thresholds(window: number) {
  return [1000000, 500000, 400000, 300000, 200000, 100000].filter(n => n <= window).slice(0, 4);
}

export function claudeUsage(data: unknown, compact: boolean, capacity?: number, measured?: ContextDefault["measured"]) {
  if (!record(data)) return;
  const result = reading(data.totalTokens, data.rawMaxTokens ?? data.maxTokens, compact);
  if (!result) return;
  if (typeof data.model === "string" && data.model.length && data.model.length <= 256) result.sourceModel = data.model;
  if (measured && measured.model === result.sourceModel) {
    capacity = Math.max(capacity ?? 0, measured.capacity);
    result.autoWindow = measured.autoWindow;
  }
  const categories = Array.isArray(data.categories) ? data.categories : [];
  // Never relay the raw report. It includes memory paths, tool names and agent definitions.
  result.categories = categories.flatMap(item =>
    record(item) && item.kind === "used" && typeof item.name === "string" &&
      item.name.length <= 64 && count(item.tokens) && item.tokens
      ? [{ name: item.name, tokens: item.tokens }] : []
  ).slice(0, 24);
  if (data.isAutoCompactEnabled === true && ["auto", "settings", "default", "model-default"].includes(String(data.autocompactSource))) {
    if (count(data.autoCompactThreshold) && data.autoCompactThreshold > 0) result.threshold = data.autoCompactThreshold;
    result.choices = thresholds(Math.max(result.window, capacity ?? 0));
  }
  return result;
}

/** Earlier agy versions accept the override in the terminal but ignore it over ACP. */
export function supportsAgyWindow(info: unknown): boolean {
  if (!record(info) || typeof info.version !== "string") return false;
  const version = /^(\d+)\.(\d+)\.(\d+)/.exec(info.version);
  if (!version) return false;
  const major = Number(version[1]), minor = Number(version[2]), patch = Number(version[3]);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 32)));
}

export function acpUsage(data: unknown, adjustable: boolean, compact: boolean) {
  if (!record(data)) return;
  const result = reading(data.used, data.size, compact);
  if (result && adjustable) result.choices = thresholds(result.window);
  return result;
}
