import { expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync, strToU8 } from "fflate";
import { ATTACHMENT_CHUNK_BYTES } from "@gomsoon/protocol";
import { readReplyFile } from "./reply-file.js";
import { OfficePreviewCache } from "./office/cache.js";
import { OfficePreviewError } from "./office/errors.js";
import { convertOfficeBuffer } from "./office/render.js";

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

it("converts linked office files to cached HTML and propagates structured errors without affecting other files", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "reply-office-"));
  const cacheDir = await mkdtemp(join(tmpdir(), "reply-office-cache-"));
  try {
    const docx = Buffer.from(
      zipSync({
        "[Content_Types].xml": strToU8(
          `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
        ),
        "_rels/.rels": strToU8(
          `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
        ),
        "word/document.xml": strToU8(
          `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Reply Office V1</w:t></w:r></w:p></w:body></w:document>`,
        ),
      }),
    );
    const docxPath = join(cwd, "brief.docx");
    const txtPath = join(cwd, "plain.txt");
    await writeFile(docxPath, docx);
    await writeFile(txtPath, "hello");
    const messages = [{ id: "m", role: "assistant", text: `[brief](<${docxPath}>) [plain](<${txtPath}>)` }];
    const hasRealSandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
    const officeCache = new OfficePreviewCache({
      cacheDir,
      ...(hasRealSandbox ? {} : { converter: convertOfficeBuffer }),
    });

    const first = await readReplyFile({ cwd, messages }, { messageId: "m", path: docxPath, offset: 0 }, { officeCache });
    expect(first?.mime).toBe("text/html");
    expect(first?.version).toMatch(/^office:[a-f0-9]{64}$/);
    const decoded = Buffer.from(first!.data, "base64").toString("utf8");
    expect(decoded).toContain("Reply Office V1");

    // Unavailable runtime fails with structured OfficePreviewError while plain.txt still works.
    const brokenCache = new OfficePreviewCache({
      cacheDir,
      converter: async () => {
        throw new OfficePreviewError("office_runtime_unavailable", "Sandbox runtime unavailable");
      },
    });
    const missingDocx = join(cwd, "other.docx");
    await writeFile(missingDocx, Buffer.from("different"));
    const messages2 = [{ id: "m", role: "assistant", text: `[other](<${missingDocx}>) [plain](<${txtPath}>)` }];
    await expect(
      readReplyFile({ cwd, messages: messages2 }, { messageId: "m", path: missingDocx, offset: 0 }, { officeCache: brokenCache }),
    ).rejects.toMatchObject({ code: "office_runtime_unavailable", status: 503 });
    expect((await readReplyFile({ cwd, messages: messages2 }, { messageId: "m", path: txtPath, offset: 0 }, { officeCache: brokenCache }))?.mime).toBe("text/plain");
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(cacheDir, { recursive: true, force: true });
  }
});
