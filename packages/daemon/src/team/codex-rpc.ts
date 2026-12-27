/**
 * The JSON lines protocol of the official `codex app-server`, over the streams
 * relayed from its provider VM. It starts no process of its own.
 */
type Listener = (method: string, params: any) => void;
type Handler = (method: string, params: any) => Promise<unknown>;

// A reply is one line; this is far above any this host asks for.
const maxLine = 16 * 1024 * 1024;

export class CodexRpc {
  private buffer = "";
  private nextId = 0;
  private ended = false;
  private readonly pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  private readonly listeners = new Set<Listener>();
  private readonly ends = new Set<() => void>();
  private readonly handlers = new Map<string, Handler>();

  constructor(private readonly write: (text: string) => Promise<void>) {}

  /** The CLI's error text never leaves here: it can name an account. */
  request(method: string, params?: unknown, limit = 60_000): Promise<any> {
    if (this.ended) return Promise.reject(new Error("Provider CLI is closed"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.settle(id)?.reject(new Error("Provider CLI did not answer")), limit);
      timer.unref();
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown) {
    this.send({ method, params });
  }

  onNotification(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onEnd(listener: () => void): () => void {
    this.ends.add(listener);
    return () => this.ends.delete(listener);
  }

  /** Answers the CLI's own requests for one thread. Any other request is refused. */
  onRequest(threadId: string, handler: Handler): () => void {
    this.handlers.set(threadId, handler);
    return () => this.handlers.delete(threadId);
  }

  receive(text: string) {
    if (this.ended) return;
    this.buffer += text;
    let end: number;
    while (!this.ended && (end = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      try {
        this.accept(JSON.parse(line));
      } catch {
        this.end();
      }
    }
    if (this.buffer.length > maxLine) this.end();
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    this.buffer = "";
    for (const id of [...this.pending.keys()]) this.settle(id)?.reject(new Error("Provider CLI is closed"));
    for (const listener of [...this.ends]) listener();
  }

  private send(message: object) {
    if (!this.ended) this.write(JSON.stringify(message) + "\n").catch(() => this.end());
  }

  private settle(id: number) {
    const waiting = this.pending.get(id);
    this.pending.delete(id);
    return waiting;
  }

  private accept(message: { id?: number | string; method?: string; params?: any; result?: unknown; error?: unknown }) {
    if (message.method === undefined) {
      const waiting = this.settle(Number(message.id));
      if (message.error === undefined) waiting?.resolve(message.result);
      else waiting?.reject(new Error("Provider CLI refused the request"));
      return;
    }
    if (message.id === undefined) {
      for (const listener of [...this.listeners]) listener(message.method, message.params);
      return;
    }
    const refuse = () => this.send({ id: message.id, error: { code: -32601, message: "Not permitted" } });
    const handler = this.handlers.get(message.params?.threadId);
    if (!handler) return refuse();
    handler(message.method, message.params).then((result) => this.send({ id: message.id, result }), refuse);
  }
}
