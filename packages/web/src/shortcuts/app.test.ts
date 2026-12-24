import { describe, expect, it } from "vitest";
import { runCommand, type PluginCommand } from "./app.js";

describe("running a plugin's command", () => {
  it("does not start it again while the last run of it is still at work", async () => {
    let runs = 0;
    let finish!: () => void;
    const entry = {
      id: "plugin:a/start",
      group: "A",
      command: {
        id: "start",
        title: "Start",
        run: () => {
          runs += 1;
          return new Promise<void>((resolve) => (finish = resolve));
        },
      },
    } as unknown as PluginCommand;
    const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
    runCommand(entry);
    runCommand(entry);
    await settled();
    expect(runs).toBe(1);
    finish();
    await settled();
    runCommand(entry);
    await settled();
    expect(runs).toBe(2);
    finish();
  });

  it("runs the command of a plugin loaded again, though the old one never finished", async () => {
    let runs = 0;
    const load = () =>
      ({
        id: "plugin:a/hang",
        group: "A",
        command: { id: "hang", title: "Hang", run: () => ((runs += 1), new Promise<void>(() => {})) },
      }) as unknown as PluginCommand;
    runCommand(load());
    runCommand(load());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runs).toBe(2);
  });
});
