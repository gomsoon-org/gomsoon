/** What one plugin printed lately. Kept in memory only, so that a secret is not written to disk. */
import type { PluginLogEntry } from "@gomsoon/protocol";

export const MAX_LINE_CHARS = 4000;
export const MAX_LOG_ENTRIES = 500;

type Stream = "stdout" | "stderr";

export class PluginLog {
  private readonly kept: PluginLogEntry[] = [];
  private readonly partial: Record<Stream, string> = { stdout: "", stderr: "" };

  write(stream: Stream, chunk: string): void {
    const lines = (this.partial[stream] + chunk).split("\n");
    let rest = lines.pop()!;
    // Only the last ones are kept, so a flood of lines costs no more than that.
    for (const line of lines.slice(-MAX_LOG_ENTRIES)) this.add(stream, line);
    // A line that never ends must not grow without bound.
    while (rest.length > MAX_LINE_CHARS) {
      this.add(stream, rest.slice(0, MAX_LINE_CHARS));
      rest = rest.slice(MAX_LINE_CHARS);
    }
    this.partial[stream] = rest;
  }

  system(text: string): void {
    this.add("system", text);
  }

  /** Keeps what was printed without a line end, when the plugin is gone. */
  flush(): void {
    for (const stream of ["stdout", "stderr"] as const) {
      if (this.partial[stream]) this.add(stream, this.partial[stream]);
      this.partial[stream] = "";
    }
  }

  entries(): PluginLogEntry[] {
    return this.kept.slice();
  }

  private add(stream: PluginLogEntry["stream"], text: string): void {
    this.kept.push({ at: new Date().toISOString(), stream, text: text.slice(0, MAX_LINE_CHARS) });
    if (this.kept.length > MAX_LOG_ENTRIES) this.kept.splice(0, this.kept.length - MAX_LOG_ENTRIES);
  }
}
