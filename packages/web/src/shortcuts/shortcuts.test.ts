import { describe, expect, it } from "vitest";
import { capturedCombo, comboLabel, createShortcuts, parseCombo, suggestedCombo, type Shortcut } from "./shortcuts.js";

const press = (key: string, mods: Partial<Record<"meta" | "ctrl" | "alt" | "shift", boolean>> = {}, code = "") => ({
  key,
  code,
  metaKey: mods.meta ?? false,
  ctrlKey: mods.ctrl ?? false,
  altKey: mods.alt ?? false,
  shiftKey: mods.shift ?? false,
});

const memory = () => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
};

const app = (id: string, combo: string, yieldsToTerminal = false): Shortcut => ({
  id,
  title: id,
  group: "Gomsoon",
  combo,
  yieldsToTerminal,
});

describe("reading keys", () => {
  it("accepts what plugins write, in any order and case, and nothing else", () => {
    expect(parseCombo("shift+mod+i")).toBe("Mod+Shift+I");
    expect(parseCombo("Mod+Enter")).toBe("Mod+Enter");
    expect(parseCombo("Alt+,")).toBe("Alt+,");
    for (const bad of ["", "Mod+", "I", "Shift+I", "Mod+Mod+I", "Hyper+I", "Mod+Nope"]) expect(parseCombo(bad)).toBeNull();
  });

  it("records the key on the keyboard, also while another input method is on", () => {
    expect(capturedCombo(press("\u3151", { meta: true }, "KeyI"), true)).toEqual({ combo: "Mod+I" });
    expect(capturedCombo(press("ˆ", { alt: true }, "KeyI"), true)).toEqual({ combo: "Alt+I" });
    expect(capturedCombo(press("<", { ctrl: true, shift: true }, "Comma"), false)).toEqual({ combo: "Mod+Shift+," });
    expect(capturedCombo(press("x", { ctrl: true }, "KeyX"), true)).toEqual({ combo: "Ctrl+X" });
  });

  it("reads the comma where a layout puts it on a letter's key", () => {
    for (const code of ["KeyM", "KeyW"]) {
      expect(capturedCombo(press(",", { meta: true }, code), true)).toEqual({ combo: "Mod+," });
    }
  });

  it("waits out a modifier and refuses keys that typing or the system needs", () => {
    expect(capturedCombo(press("Meta", { meta: true }), true)).toBeNull();
    expect(capturedCombo(press("i", {}, "KeyI"), true)).toEqual({ refused: expect.stringContaining("⌘") });
    expect(capturedCombo(press("c", { meta: true }, "KeyC"), true)).toEqual({ refused: expect.stringContaining("⌘C") });
    expect(capturedCombo(press("F5"), true)).toEqual({ combo: "F5" });
  });

  it("does not let a plugin's suggestion take editing or system keys", () => {
    for (const taken of ["Mod+V", "mod+c", "Ctrl+C", "Mod+W", "Mod+Shift+Z", "nonsense", undefined]) {
      expect(suggestedCombo(taken)).toBe("");
    }
    for (const editing of ["Mod+ArrowLeft", "Mod+Shift+ArrowUp", "Alt+ArrowRight", "Mod+Backspace", "Alt+Delete", "Mod+Home"]) {
      expect(suggestedCombo(editing)).toBe("");
    }
    // Redo and plain paste, and keys that type a character on a Mac.
    for (const typing of ["Mod+Y", "Mod+Shift+V", "Alt+A", "Alt+Shift+2", "Alt+,"]) expect(suggestedCombo(typing)).toBe("");
    for (const free of ["Mod+Alt+A", "Ctrl+Alt+P", "Mod+Enter", "F5"]) expect(suggestedCombo(free)).toBe(free);
    expect(suggestedCombo("shift+mod+i")).toBe("Mod+Shift+I");
  });

  it("writes a combination the way the computer shows it", () => {
    expect(comboLabel("Mod+Shift+I", true)).toBe("⇧⌘I");
    expect(comboLabel("Mod+Enter", false)).toBe("Ctrl+Enter");
  });
});

describe("which shortcut a key press runs", () => {
  const list = [
    app("sidebar", "Mod+B", true),
    app("center", "Mod+K"),
    app("plugin:a/one", "Mod+K"),
    app("plugin:a/two", "Mod+Shift+I"),
    app("plugin:b/three", "Mod+Shift+I"),
  ];
  const run = (event: ReturnType<typeof press>, shortcuts = createShortcuts(memory()), terminal = false) =>
    shortcuts.match(list, event, terminal)?.id ?? null;

  it("lets the app's command center and settings still take their keys with Shift or Option held", () => {
    const loose = [
      { ...app("center", "Mod+K"), loose: true },
      app("sidebar", "Mod+B", true),
      app("plugin:a/one", "Mod+Shift+K"),
    ];
    const keys = createShortcuts(memory());
    const hit = (event: ReturnType<typeof press>) => keys.match(loose, event, false)?.id ?? null;
    expect(hit(press("k", { meta: true, alt: true }, "KeyK"))).toBe("center");
    // Someone who has exactly those keys comes first.
    expect(hit(press("K", { meta: true, shift: true }, "KeyK"))).toBe("plugin:a/one");
    expect(hit(press("B", { meta: true, shift: true }, "KeyB"))).toBeNull();
    keys.set("center", "Mod+J");
    expect(hit(press("J", { meta: true, shift: true }, "KeyJ"))).toBeNull();
  });

  it("gives it to Gomsoon first, then to the plugin installed earlier", () => {
    expect(run(press("k", { meta: true }, "KeyK"))).toBe("center");
    expect(run(press("I", { meta: true, shift: true }, "KeyI"))).toBe("plugin:a/two");
    expect(run(press("j", { meta: true }, "KeyJ"))).toBeNull();
  });

  it("keeps the app's Mod shortcuts on Control too, and leaves Control keys to a terminal", () => {
    expect(run(press("b", { ctrl: true }, "KeyB"))).toBe("sidebar");
    expect(run(press("b", { ctrl: true }, "KeyB"), undefined, true)).toBeNull();
    expect(run(press("b", { meta: true }, "KeyB"), undefined, true)).toBe("sidebar");
    expect(run(press("k", { ctrl: true }, "KeyK"), undefined, true)).toBe("center");
  });

  it("puts what the user set ahead of every default, and keeps it", () => {
    const storage = memory();
    const shortcuts = createShortcuts(storage);
    shortcuts.set("plugin:b/three", "Mod+K");
    expect(run(press("k", { meta: true }, "KeyK"), createShortcuts(storage))).toBe("plugin:b/three");
    shortcuts.set("center", "");
    shortcuts.set("plugin:b/three", null);
    expect(run(press("k", { meta: true }, "KeyK"), createShortcuts(storage))).toBe("plugin:a/one");
  });

  it("says who else has a combination, and who gets it", () => {
    const shortcuts = createShortcuts(memory());
    const rows = shortcuts.rows(list);
    expect(rows.find((row) => row.id === "plugin:b/three")).toMatchObject({
      current: "Mod+Shift+I",
      changed: false,
      others: ["plugin:a/two"],
      shadowedBy: "plugin:a/two",
    });
    expect(rows.find((row) => row.id === "center")).toMatchObject({ others: ["plugin:a/one"], shadowedBy: null });
  });
});
