import type { ChatSessionProvider } from "@gomsoon/protocol";
import {
  SETTINGS_CATALOG,
  SETTINGS_SECTIONS,
  type SettingsCatalogEntry,
  type SettingsSectionId,
} from "./catalog";

/** Every query token matched visible text on the row. */
const VISIBLE_FIELD_RANK = 0;
/** At least one token matched only through a hidden keyword. */
const KEYWORD_FIELD_RANK = 1;

/** Left-edge match tiers (avoids mid-word rank flipping). */
const FIELD_START_RANK = 0;
const WORD_START_RANK = 1;
const INSIDE_WORD_RANK = 2;
const SCATTERED_IN_WORD_RANK = 3;

export interface SearchScore {
  fieldRank: number;
  matchRank: number;
}

export interface SearchFields {
  visible: readonly string[];
  hidden: readonly string[];
}

export interface SettingsSearchItem {
  id: string;
  section: SettingsSectionId;
  title: string;
  /** The section title for a control row, or null for a section page itself. */
  sectionLabel: string | null;
  description: string;
  controlId: string | null;
  /** Provider tab that contains the control, when it belongs to one. */
  providerId?: ChatSessionProvider;
  keywords: readonly string[];
}

export function tokenizeQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function isWordBoundaryChar(ch: string): boolean {
  return ch === " " || ch === "/" || ch === "." || ch === "-" || ch === "_" || ch === ":";
}

function matchesSubsequenceInWord(token: string, word: string): boolean {
  if (token.length === 0 || token.length > word.length) return false;
  let ti = 0;
  for (let wi = 0; wi < word.length && ti < token.length; wi++) {
    if (word[wi] === token[ti]) ti++;
  }
  return ti === token.length;
}

function scoreTokenInField(
  token: string,
  field: string,
  allowSubsequence: boolean,
): number | null {
  const lower = field.toLowerCase();
  if (!lower) return null;
  if (lower.startsWith(token)) return FIELD_START_RANK;

  let searchStart = 0;
  let foundInside = false;
  while (searchStart <= lower.length - token.length) {
    const idx = lower.indexOf(token, searchStart);
    if (idx === -1) break;
    if (idx === 0 || isWordBoundaryChar(lower[idx - 1]!)) {
      return WORD_START_RANK;
    }
    foundInside = true;
    searchStart = idx + 1;
  }
  if (foundInside) return INSIDE_WORD_RANK;

  if (allowSubsequence) {
    const words = lower.split(/[\s/._:-]+/).filter(Boolean);
    for (const word of words) {
      if (matchesSubsequenceInWord(token, word)) {
        return SCATTERED_IN_WORD_RANK;
      }
    }
  }
  return null;
}

function bestTokenRank(
  token: string,
  fields: readonly string[],
  allowSubsequence: boolean,
): number | null {
  let best: number | null = null;
  for (const field of fields) {
    const rank = scoreTokenInField(token, field, allowSubsequence);
    if (rank !== null && (best === null || rank < best)) {
      best = rank;
      if (best === FIELD_START_RANK) return best;
    }
  }
  return best;
}

export function scoreSearchFields(query: string, fields: SearchFields): SearchScore | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return null;

  let visibleSum = 0;
  let allVisible = true;
  for (const token of tokens) {
    const rank = bestTokenRank(token, fields.visible, true);
    if (rank === null) {
      allVisible = false;
      break;
    }
    visibleSum += rank;
  }
  if (allVisible) {
    return { fieldRank: VISIBLE_FIELD_RANK, matchRank: visibleSum };
  }

  if (fields.hidden.length === 0) return null;

  let combinedSum = 0;
  for (const token of tokens) {
    const visibleRank = bestTokenRank(token, fields.visible, true);
    // Hidden keywords require contiguous substrings (no scattered character coincidences).
    const hiddenRank =
      visibleRank === FIELD_START_RANK
        ? null
        : bestTokenRank(token, fields.hidden, false);
    const best =
      visibleRank === null
        ? hiddenRank
        : hiddenRank === null
          ? visibleRank
          : Math.min(visibleRank, hiddenRank);
    if (best === null) return null;
    combinedSum += best;
  }

  return { fieldRank: KEYWORD_FIELD_RANK, matchRank: combinedSum };
}

export function compareSearchScores(left: SearchScore, right: SearchScore): number {
  return left.fieldRank - right.fieldRank || left.matchRank - right.matchRank;
}

/** The same item on a phone, whose notifications page is about the phone. */
export function forPhone<T extends { title: string; description: string }>(
  section: SettingsSectionId,
  item: T,
): T {
  if (section !== "notifications") return item;
  const reword = (text: string) => text.replaceAll("this Mac", "this phone");
  return { ...item, title: reword(item.title), description: reword(item.description) };
}

export function buildSettingsSearchItems(
  extraEntries: readonly SettingsCatalogEntry[] = [],
): SettingsSearchItem[] {
  const sectionLabelById = new Map<SettingsSectionId, string>(
    SETTINGS_SECTIONS.map((s) => [s.id, s.label]),
  );
  const allEntries = [...SETTINGS_CATALOG, ...extraEntries];

  return SETTINGS_SECTIONS.flatMap((section) => {
    const pageItem: SettingsSearchItem = {
      id: `section:${section.id}`,
      section: section.id,
      title: section.label,
      sectionLabel: null,
      description: section.description,
      controlId: null,
      keywords: section.keywords,
    };
    const controlItems: SettingsSearchItem[] = allEntries
      .filter((entry) => entry.section === section.id)
      .map((entry) => ({
        id: entry.id,
        section: entry.section,
        title: entry.title,
        sectionLabel: sectionLabelById.get(entry.section) ?? section.label,
        description: entry.description,
        controlId: entry.controlId,
        providerId: entry.providerId,
        keywords: entry.keywords,
      }));
    return [pageItem, ...controlItems];
  });
}

export function searchSettings(
  items: readonly SettingsSearchItem[],
  query: string,
): SettingsSearchItem[] {
  if (!query.trim()) return [];
  const scored: Array<{ item: SettingsSearchItem; score: SearchScore; index: number }> = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    const visible =
      item.sectionLabel === null
        ? [item.title]
        : [item.title, item.sectionLabel];
    const hidden = item.description
      ? [item.description, ...item.keywords]
      : item.keywords;
    const score = scoreSearchFields(query, { visible, hidden });
    if (score) {
      scored.push({ item, score, index });
    }
  }
  scored.sort(
    (a, b) => compareSearchScores(a.score, b.score) || a.index - b.index,
  );
  return scored.map((entry) => entry.item);
}
