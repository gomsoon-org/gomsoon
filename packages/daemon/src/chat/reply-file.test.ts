import { expect, it } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATTACHMENT_CHUNK_BYTES } from "@gomsoon/protocol";
import { readReplyFile } from "./reply-file.js";

it("reads only documents linked by this private assistant reply in bounded chunks", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "reply-"));
  try {
    const path = join(cwd, "Example (1).html");
    const alias = join(cwd, "alias.html");
    const hidden = join(cwd, ".private.txt");
    const data = Buffer.alloc(ATTACHMENT_CHUNK_BYTES + 2, 65);
    await writeFile(path, data);
    await writeFile(hidden, "private");
    await symlink(path, alias);
    const msg = { id: "m", role: "assistant", text: `**[View](<${path}>)** [alias](<${alias}>) [hidden](<${hidden}>)` };
    const read = (file: string, offset = 0) => readReplyFile({cwd, messages: [msg]}, {messageId:"m", path:file, offset});
    const first = await read(path);
    expect(first?.mime).toBe("text/html");
    expect(Buffer.from(first!.data, "base64").length).toBe(ATTACHMENT_CHUNK_BYTES);
    expect((await read(path, ATTACHMENT_CHUNK_BYTES))?.data).toBe("QUE=");
    expect(await read(alias)).toBeNull();
    expect(await read(hidden)).toBeNull();
    const nested = join(cwd, ".worktrees", "project");
    await mkdir(nested, { recursive: true });
    const source = join(nested, "main.ts");
    await writeFile(source, "example");
    msg.text = `[file](<${source}>)`;
    expect(await readReplyFile({cwd: nested, messages: [msg]}, {messageId: "m", path: source, offset: 0})).toMatchObject({mime:"text/plain"});
    msg.text = "unrelated";
    expect(await read(path)).toBeNull();
    msg.text = `[x](<${path}>)`;
    msg.role = "user";
    expect(await read(path)).toBeNull();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it("opens encoded filenames, line references and common extensionless sources", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "reply-"));
  try {
    for (const [file, href] of [["main.ts","main.ts:42"], ["main.ts","main.ts#L2"], ["a b.html","a%20b.html"], ["Dockerfile","Dockerfile"], ["a.svg","a.svg"]] as const) {
      await writeFile(join(cwd, file), "content");
      const path = join(cwd, href);
      const messages = [{id:"m", role:"assistant", text:`[Open](<${path}>)`}];
      expect((await readReplyFile({cwd,messages}, {messageId:"m",path,offset:0}))?.size, href).toBe(7);
    }
    const fileUrlPath = join(cwd, "round-1.html");
    await writeFile(fileUrlPath, "<h1>hi</h1>");
    const fileUrlMessages = [{id:"m", role:"assistant", text:`[round-1.html](file://${fileUrlPath}#L1)`}];
    expect((await readReplyFile({cwd, messages: fileUrlMessages}, {messageId:"m", path: fileUrlPath, offset: 0}))?.mime).toBe("text/html");
    // Bare paths and inline-code paths are also linked for paired devices.
    const bareMessages = [{id:"m", role:"assistant", text:`\`HTML: ${fileUrlPath}\``}];
    expect((await readReplyFile({cwd, messages: bareMessages}, {messageId:"m", path: fileUrlPath, offset: 0}))?.mime).toBe("text/html");
    const relMessages = [{id:"m", role:"assistant", text:"See `round-1.html`"}];
    expect((await readReplyFile({cwd, messages: relMessages}, {messageId:"m", path: fileUrlPath, offset: 0}))?.mime).toBe("text/html");
  } finally {
    await rm(cwd, {recursive:true,force:true});
  }
});

it("withholds unsupported and hidden files even when linked beside a readable document", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "reply-"));
  try {
    const paths = ["note.txt", "payload.exe", ".hidden.txt"].map(name => join(cwd, name));
    for (const path of paths) await writeFile(path, "sample");
    const messages = [{ id: "m", role: "assistant", text: paths.map(path => `[open](<${path}>)`).join(" ") }];
    const results = await Promise.all(paths.map(path =>
      readReplyFile({ cwd, messages }, { messageId: "m", path, offset: 0 }),
    ));
    expect(results).toEqual([expect.objectContaining({ mime: "text/plain" }), null, null]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it("returns structured text MIME types for markdown, csv, and tsv files", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "reply-"));
  try {
    const cases = [
      ["notes.md", "text/markdown"],
      ["guide.markdown", "text/markdown"],
      ["metrics.csv", "text/csv"],
      ["metrics.tsv", "text/tab-separated-values"],
    ] as const;
    for (const [name, expectedMime] of cases) {
      const file = join(cwd, name);
      await writeFile(file, "sample");
      const messages = [{ id: "m", role: "assistant", text: `[open](<${file}>)` }];
      expect((await readReplyFile({ cwd, messages }, { messageId: "m", path: file, offset: 0 }))?.mime).toBe(expectedMime);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
