import { readFile, writeFile } from "node:fs/promises";
import { MAX_ATTACHMENT_BYTES } from "@gomsoon/protocol";
import { isOfficeExtension, OfficePreviewError } from "./errors.js";
import { convertOfficeBuffer } from "./render.js";

const MAX_OUTPUT_HTML_BYTES = Math.min(MAX_ATTACHMENT_BYTES, 16 * 1024 * 1024);

async function main() {
  const [, , inputPath, outputPath, ext, fileName] = process.argv;
  if (!inputPath || !outputPath || !ext || !fileName || !isOfficeExtension(ext)) {
    process.stderr.write("OFFICE_ERR:office_conversion_failed:Invalid worker arguments.\n");
    process.exit(2);
  }
  try {
    const input = await readFile(inputPath);
    const html = await convertOfficeBuffer(input, ext, fileName);
    const outBytes = Buffer.from(html, "utf8");
    if (outBytes.byteLength > MAX_OUTPUT_HTML_BYTES) {
      throw new OfficePreviewError(
        "office_conversion_failed",
        "Converted Office preview exceeds the maximum preview size.",
      );
    }
    await writeFile(outputPath, outBytes, { mode: 0o600 });
  } catch (err) {
    if (err instanceof OfficePreviewError) {
      process.stderr.write(`OFFICE_ERR:${err.code}:${err.message}\n`);
      process.exit(1);
    }
    const msg = err instanceof Error ? err.message : "Failed to convert Office document.";
    process.stderr.write(`OFFICE_ERR:office_conversion_failed:${msg.replace(/\r?\n/g, " ").slice(0, 300)}\n`);
    process.exit(1);
  }
}

void main();
