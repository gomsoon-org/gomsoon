import type { CliUpdates as Snapshot } from "@gomsoon/protocol";
import { gt, valid } from "semver";
import { z } from "zod";

type Row = Snapshot["items"][number];
export type Agent = Pick<Row, "provider" | "name"> & { binary?: string; catalogId?: string };
export type Installation = {
  identity: string;
  installed: string;
  check: () => Promise<string>;
  exact?: boolean;
  verify: () => Promise<string | undefined>;
  install: (version: string) => Promise<void>;
};
type Inspect = (agent: Agent) => Promise<Installation | string | null>;
const updateRequest = z.strictObject({ version: z.string().min(1).max(100) });
const hour = 3600000;

export class CliUpdates {
  private records = new Map<string, { row: Row; identity?: string }>();
  private checkedAt: number | null = null;
  private checking?: Promise<void>;
  private signature = "";
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(
    private agents: () => Agent[],
    private inspect: Inspect,
    private invalidate: (id: string) => void,
  ) {}

  start() {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => void this.refresh(true), hour).unref();
    void this.refresh();
  }

  private refresh(force = false) {
    if (this.checking) return this.checking;
    const agents = this.agents();
    const signature = JSON.stringify(agents);
    const retry = [...this.records.values()].some(({ row }) => row.status === "error");
    if (
      !force &&
      signature === this.signature &&
      this.checkedAt &&
      Date.now() - this.checkedAt < (retry ? 60000 : hour)
    )
      return;
    this.checking = Promise.all(
      agents.map(async (agent) => {
        const id = agent.provider;
        const old = this.records.get(id);
        if (old?.row.status === "updating") return;
        const row: Row = {
          provider: id,
          name: agent.name,
          installed: null,
          latest: null,
          message: null,
          status: "missing",
        };
        let identity: string | undefined;
        try {
          const found = await this.inspect(agent);
          if (typeof found === "string") {
            row.status = "unsupported";
            row.message = found;
          } else if (found) {
            identity = found.identity;
            row.installed = found.installed;
            const latest = await found.check();
            if (!valid(latest) || !valid(row.installed)) throw Error();
            row.latest = latest;
            row.status = gt(latest, row.installed) ? "available" : "current";
          }
        } catch {
          row.status = "error";
          row.message = "Could not check the version. Check again.";
        }
        if (this.records.get(id) === old) this.records.set(id, { row, identity });
      }),
    )
      .then(() => {
        for (const [id, record] of this.records) {
          if (!agents.some((a) => a.provider === id) && record.row.status !== "updating")
            this.records.delete(id);
        }
        this.signature = signature;
        this.checkedAt = Date.now();
      })
      .finally(() => {
        this.checking = undefined;
      });
    return this.checking;
  }

  private async install(agent: Agent, row: Row, identity: string, version: string) {
    try {
      const target = await this.inspect(agent);
      if (
        this.closed ||
        !target ||
        typeof target === "string" ||
        target.identity !== identity ||
        target.installed !== row.installed
      ) {
        row.status = "error";
        row.message = "Installation changed. Check again before updating.";
        return;
      }
      await target.install(version);
      this.invalidate(agent.provider);
      const after = await this.inspect(agent);
      if (!after || typeof after === "string" || after.identity !== identity || !valid(after.installed)) {
        row.status = "error";
        row.message = "Installation changed. Check again to verify.";
        return;
      }
      row.installed = after.installed;
      if (gt(version, after.installed) || (target.exact && version !== after.installed)) throw Error();
      if ((await after.verify()) !== after.installed) {
        row.status = "error";
        row.message = "Could not verify the CLI. Check it on the Mac.";
        return;
      }
      row.status = "updated";
      row.latest = after.installed;
    } catch {
      row.status = "failed";
      row.message = "Update not verified. Check again or retry on the Mac.";
    }
  }

  async request(method: string, url: URL, body?: unknown) {
    const agents = this.agents();
    if (method === "GET" && url.pathname === "/api/cli-updates") {
      await this.refresh(url.searchParams.get("refresh") === "1");
    } else {
      const id = /^\/api\/cli-updates\/([^/]+)$/.exec(url.pathname)?.[1];
      const agent = agents.find((a) => a.provider === id);
      const data = updateRequest.safeParse(body);
      if (method !== "POST" || !agent || !data.success)
        return { status: 400, body: { error: "invalid_update" } };
      const record = this.records.get(agent.provider);
      if (
        !record?.identity ||
        [...this.records.values()].some(
          (r) => r.identity === record.identity && r.row.status === "updating",
        ) ||
        !["available", "failed"].includes(record.row.status) ||
        record.row.latest !== data.data.version
      )
        return { status: 409, body: { error: "stale_or_busy_update" } };
      // Replace the record synchronously so overlapping checks cannot overwrite a running job.
      const row: Row = { ...record.row, status: "updating", message: null };
      this.records.set(agent.provider, { ...record, row });
      void this.install(agent, row, record.identity, data.data.version);
    }
    const snapshot: Snapshot = {
      items: agents.flatMap((a) => {
        const found = this.records.get(a.provider);
        return found ? [{ ...found.row }] : [];
      }),
      checkedAt: this.checkedAt === null ? null : new Date(this.checkedAt).toISOString(),
    };
    return { status: 200, body: snapshot };
  }

  dispose() {
    this.closed = true;
    clearInterval(this.timer);
  }
}
