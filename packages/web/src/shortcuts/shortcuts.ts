/**
 * Keyboard shortcuts: Gomsoon's own and the ones plugins suggest. What the user sets wins; after
 * that the order of the list does, which puts Gomsoon first and then plugins as installed.
 */
export interface Shortcut {
  id: string;
  title: string;
  /** "Gomsoon", or the plugin's name. */
  group: string;
  /** The default, such as `Mod+Shift+I`; empty for a command that has none. */
  combo: string;
  /** Control keys are left to a focused terminal. */
  yieldsToTerminal: boolean;
  /** Its default also answers with Shift or Option held, when nothing else has those keys. */
  loose?: boolean;
}

export interface ShortcutRow extends Shortcut {
  current: string;
  /** The user set it. */
  changed: boolean;
  /** Titles of the others with the same keys. */
  others: string[];
  /** The one that gets the keys instead of this one. */
  shadowedBy: string | null;
}

export type KeyPress = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

const STORAGE_KEY = "gomsoon.shortcuts.v1";
const MODIFIERS = ["Mod", "Ctrl", "Alt", "Shift"] as const;
const NAMED_KEYS = ["Enter", "Space", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"];
const PUNCTUATION: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
};
/** Copying, pasting, undoing and closing stay what they are. */
const RESERVED = new Set([
  "Mod+A", "Mod+C", "Mod+Q", "Mod+R", "Mod+V", "Mod+W", "Mod+X", "Mod+Y", "Mod+Z", "Mod+Shift+V", "Mod+Shift+Z",
]);
const FUNCTION_KEY = /^F([1-9]|1[0-2])$/;
/** With a modifier these move or delete by word and line. */
const EDITING_KEY = /\+(Backspace|Delete|Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/;

function knownKey(key: string): string | null {
  if (/^[a-zA-Z0-9]$/.test(key)) return key.toUpperCase();
  if (Object.values(PUNCTUATION).includes(key)) return key;
  if (FUNCTION_KEY.test(key.toUpperCase())) return key.toUpperCase();
  return NAMED_KEYS.find((name) => name.toLowerCase() === key.toLowerCase()) ?? null;
}

/** A combination as written, or null when it cannot be a shortcut. */
export function parseCombo(text: string): string | null {
  const parts = text.split("+");
  const key = knownKey(parts.pop() ?? "");
  const found = parts.map((part) => MODIFIERS.find((name) => name.toLowerCase() === part.toLowerCase()));
  if (!key || found.some((name) => !name) || new Set(found).size !== found.length) return null;
  const mods = MODIFIERS.filter((name) => found.includes(name));
  if (!FUNCTION_KEY.test(key) && !mods.some((name) => name !== "Shift")) return null;
  return [...mods, key].join("+");
}

/** The keys a plugin suggests for a command; empty when they cannot or may not be taken. */
export function suggestedCombo(text: string | undefined): string {
  const combo = typeof text === "string" ? parseCombo(text) : null;
  if (!combo || EDITING_KEY.test(combo)) return "";
  // With Option alone a Mac types a character.
  if (!/(Mod|Ctrl)\+/.test(combo) && !FUNCTION_KEY.test(combo.split("+").pop()!)) return "";
  // Control is what Mod stands for away from a Mac, so it is reserved alike.
  return RESERVED.has(combo.replace("Ctrl+", "Mod+")) ? "" : combo;
}

/** The key as it is on the keyboard, whatever Shift, Option or an input method made of it. */
function keyOf(event: KeyPress): string | null {
  const letter = /^Key([A-Z])$/.exec(event.code);
  // Not where the layout puts a key that can be a shortcut on a letter's place, such as the comma.
  if (letter && !/^[a-zA-Z]$/.test(event.key) && !knownKey(event.key)) return letter[1]!;
  const digit = /^(?:Digit|Numpad)([0-9])$/.exec(event.code);
  if (digit) return digit[1]!;
  if (PUNCTUATION[event.code] && (event.shiftKey || event.altKey || !knownKey(event.key))) return PUNCTUATION[event.code]!;
  if (event.key === " ") return "Space";
  return knownKey(event.key);
}

export const isMacKeyboard = () =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

export function comboLabel(combo: string, mac = isMacKeyboard()): string {
  if (!combo) return "";
  const parts = combo.split("+");
  const key = parts.pop()!;
  if (!mac) return [...parts.map((part) => (part === "Mod" ? "Ctrl" : part)), key].join("+");
  const symbols = { Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Mod: "⌘" } as const;
  return Object.entries(symbols)
    .filter(([name]) => parts.includes(name))
    .map(([, symbol]) => symbol)
    .join("") + key;
}

/** What a key press would set as a shortcut; null while only modifiers are down. */
export function capturedCombo(event: KeyPress, mac = isMacKeyboard()): { combo: string } | { refused: string } | null {
  if (["Meta", "Control", "Alt", "Shift", "CapsLock"].includes(event.key)) return null;
  const key = keyOf(event);
  const mods: string[] = [];
  if (mac ? event.metaKey : event.ctrlKey) mods.push("Mod");
  if (mac && event.ctrlKey) mods.push("Ctrl");
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  const combo = key ? parseCombo([...mods, key].join("+")) : null;
  if (!combo) return { refused: `Hold ${mac ? "⌘, ⌃ or ⌥" : "Ctrl or Alt"} with a key, or press F1–F12` };
  if (RESERVED.has(combo)) return { refused: `${comboLabel(combo, mac)} is used for editing or by the system` };
  return { combo };
}

function matches(combo: string, event: KeyPress): boolean {
  const parts = combo.split("+");
  const key = parts.pop();
  if (keyOf(event) !== key) return false;
  if (event.altKey !== parts.includes("Alt") || event.shiftKey !== parts.includes("Shift")) return false;
  // `Mod` is either of the two, so that the app's shortcuts keep working with Control on a Mac.
  if (parts.includes("Mod")) {
    return parts.includes("Ctrl") ? event.metaKey && event.ctrlKey : event.metaKey !== event.ctrlKey;
  }
  return !event.metaKey && event.ctrlKey === parts.includes("Ctrl");
}

export function createShortcuts(storage: Pick<Storage, "getItem" | "setItem">) {
  const listeners = new Set<() => void>();
  const read = (): Record<string, string> => {
    try {
      const value: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}");
      return value && typeof value === "object" ? (value as Record<string, string>) : {};
    } catch {
      return {};
    }
  };
  let overrides = read();

  const current = (shortcut: Shortcut) => overrides[shortcut.id] ?? shortcut.combo;
  /** The user's first, otherwise as listed. */
  const ranked = <Item extends Shortcut>(list: readonly Item[]) => [
    ...list.filter((item) => item.id in overrides),
    ...list.filter((item) => !(item.id in overrides)),
  ];

  return {
    /** A new object whenever the user changes a shortcut. */
    overrides: () => overrides,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** An empty text takes the keys away; null goes back to the default. */
    set(id: string, combo: string | null) {
      const next = { ...overrides };
      if (combo === null) delete next[id];
      else next[id] = combo;
      overrides = next;
      try {
        storage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Kept for this run only.
      }
      for (const listener of listeners) listener();
    },
    match<Item extends Shortcut>(list: readonly Item[], event: KeyPress, inTerminal: boolean): Item | null {
      const order = ranked(list);
      const has = (item: Item, press: KeyPress) => Boolean(current(item)) && matches(current(item), press);
      const plain = { key: event.key, code: event.code, metaKey: event.metaKey, ctrlKey: event.ctrlKey, altKey: false, shiftKey: false };
      const found =
        order.find((item) => has(item, event)) ??
        order.find((item) => item.loose && !(item.id in overrides) && has(item, plain));
      if (!found) return null;
      return inTerminal && found.yieldsToTerminal && event.ctrlKey && !event.metaKey ? null : found;
    },
    rows(list: readonly Shortcut[]): ShortcutRow[] {
      const order = ranked(list);
      return list.map((item) => {
        const keys = current(item);
        const same = keys ? order.filter((other) => current(other) === keys) : [];
        const winner = same[0];
        return {
          ...item,
          current: keys,
          changed: item.id in overrides,
          others: same.filter((other) => other.id !== item.id).map((other) => other.title),
          shadowedBy: winner && winner.id !== item.id ? winner.title : null,
        };
      });
    },
  };
}
