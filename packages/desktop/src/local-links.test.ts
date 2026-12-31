import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openLocalLink, revealLocalLink } from "./local-links.js";

it("opens documents and folders, revealing apps and scripts even behind symlinks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "local-links-"));
  const shell = { openPath: vi.fn(async () => ""), showItemInFolder: vi.fn() };
  try {
    for (const name of ["Mockup (1).html", "a.PDF", "a.png", "a.docx"]) {
      const file = join(dir, name);
      await writeFile(file, "");
      await openLocalLink(file, shell);
      expect(shell.openPath).toHaveBeenLastCalledWith(expect.stringContaining(name));
    }
    await openLocalLink(dir, shell);
    await mkdir(join(dir, "App.app"));
    await openLocalLink(join(dir, "App.app"), shell);
    await writeFile(join(dir, "run.command"), "");
    await symlink("run.command", join(dir, "alias.pdf"));
    await openLocalLink(join(dir, "alias.pdf"), shell);
    expect(shell.openPath).toHaveBeenCalledTimes(5);
    expect(shell.showItemInFolder).toHaveBeenCalledTimes(2);
    for (const bad of [null, "//host/file", "file:///tmp/x", "relative", "~", "~other/file", join(dir, "missing")]) {
      await expect(openLocalLink(bad, shell)).rejects.toThrow();
    }
    // Line suffixes (:42, :42:10, #L10-L20) and percent-escapes open the underlying file.
    const report = join(dir, "my report.html");
    await writeFile(report, "<h1>ok</h1>");
    await openLocalLink(`${report}:42`, shell);
    expect(shell.openPath).toHaveBeenLastCalledWith(expect.stringContaining("my report.html"));
    await openLocalLink(`${report}#L10-L20`, shell);
    expect(shell.openPath).toHaveBeenLastCalledWith(expect.stringContaining("my report.html"));
    await openLocalLink(join(dir, "my%20report.html"), shell);
    expect(shell.openPath).toHaveBeenLastCalledWith(expect.stringContaining("my report.html"));
    shell.openPath.mockResolvedValueOnce("No handler");
    await expect(openLocalLink(dir, shell)).rejects.toThrow("No handler");
  } finally {
    await rm(dir, { recursive: true });
  }
});

it("shows a document in Finder without opening it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "local-links-"));
  const shell = { openPath: vi.fn(async () => ""), showItemInFolder: vi.fn() };
  try {
    await writeFile(join(dir, "report.html"), "");
    await revealLocalLink(join(dir, "report.html:42"), shell);
    expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/report\.html$/));
    expect(shell.openPath).not.toHaveBeenCalled();
    for (const bad of [null, "relative", "//host/file", join(dir, "missing")]) {
      await expect(revealLocalLink(bad, shell)).rejects.toThrow();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});
