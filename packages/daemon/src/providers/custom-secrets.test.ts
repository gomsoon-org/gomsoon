import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CustomAgents } from "./custom.js";
import {
  createMemorySecretStore,
  MacOsKeychainSecretStore,
  type CustomAgentSecretStore,
  type SecurityRunner,
} from "./custom-secrets.js";
import { ProviderRegistry } from "./registry.js";

const fakeSecret = () => ["sk", "proj", "AbCdEf1234567890GhIjKlMn"].join("-");
const fakeRegistry = (identityDirectory: string) =>
  new ProviderRegistry(() => ({}) as never, { identityDirectory });

describe("MacOsKeychainSecretStore", () => {
  it("writes via stdin (security -i) with hex encoding so secrets stay out of argv and survive newlines", () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    let storedHex = "";
    const runner: SecurityRunner = (args, input) => {
      calls.push({ args, input });
      if (args[0] === "-i" && input) {
        const match = /-w\s+(\S+)/.exec(input);
        storedHex = match?.[1] ?? "";
        return "";
      }
      if (args[0] === "find-generic-password") {
        return storedHex + "\n";
      }
      if (args[0] === "delete-generic-password") {
        storedHex = "";
        return "";
      }
      return "";
    };

    const store = new MacOsKeychainSecretStore({ platform: "darwin", run: runner });
    expect(store.available).toBe(true);
    const multilineSecret = `line1=${fakeSecret()}\nline2="quoted"`;
    store.set("acp-1234:OPENAI_API_KEY", multilineSecret);

    // Secret must never appear in CLI args.
    expect(calls[0]!.args).toEqual(["-i"]);
    expect(calls[0]!.input).toContain("add-generic-password -U -s com.gomsoon.custom-agent -a acp-1234:OPENAI_API_KEY -w v1:");
    expect(calls[0]!.input).not.toContain(multilineSecret);

    expect(store.get("acp-1234:OPENAI_API_KEY")).toBe(multilineSecret);
    store.delete("acp-1234:OPENAI_API_KEY");
    expect(storedHex).toBe("");
  });

  it("returns null when Keychain item is not found (exit code 44)", () => {
    const runner: SecurityRunner = () => {
      const err = new Error("item not found") as Error & { status?: number };
      err.status = 44;
      throw err;
    };
    const store = new MacOsKeychainSecretStore({ platform: "darwin", run: runner });
    expect(store.get("acp-1234:MISSING_KEY")).toBeNull();
  });

  it("reports unavailable on non-macOS platforms and rejects writes", () => {
    const store = new MacOsKeychainSecretStore({ platform: "linux" });
    expect(store.available).toBe(false);
    expect(() => store.set("acp-1234:API_KEY", fakeSecret())).toThrow(/Keychain/i);
  });

  it("throws when security -i exits 0 but read-back verification fails or truncates", () => {
    const runner: SecurityRunner = (args) => {
      if (args[0] === "-i") return "";
      if (args[0] === "find-generic-password") return "v1:7472756e6361746564\n";
      return "";
    };
    const store = new MacOsKeychainSecretStore({ platform: "darwin", run: runner });
    expect(() => store.set("acp-1234:LONG_KEY", fakeSecret())).toThrow(/verify secret/i);
  });
});

describe("CustomAgents Keychain storage and migration", () => {
  it("stores only sensitive env vars in Keychain and keeps non-sensitive vars in JSON", async () => {
    const home = await mkdtemp(join(tmpdir(), "custom-kc-save-"));
    try {
      const store = createMemorySecretStore();
      const agents = new CustomAgents(home, store);
      const secret = fakeSecret();
      const res = agents.save(
        {
          name: "MyAgent",
          executable: "node",
          args: [],
          enabled: true,
          env: {
            NODE_ENV: "production",
            OPENAI_API_KEY: secret,
          },
        },
        fakeRegistry(home),
      );
      expect(res.status).toBe(200);
      if (res.status !== 200) return;

      const onDisk = JSON.parse(await readFile(join(home, "custom-agents.json"), "utf8"));
      expect(onDisk[0].env.NODE_ENV).toBe("production");
      expect(onDisk[0].env.OPENAI_API_KEY).toEqual({
        $keychain: `${res.agent.id}:OPENAI_API_KEY`,
      });
      expect(JSON.stringify(onDisk)).not.toContain(secret);
      expect(store.get(`${res.agent.id}:OPENAI_API_KEY`)).toBe(secret);

      // Reloading resolves the secret back into the launch environment.
      const reloaded = new CustomAgents(home, store);
      const adapter = reloaded.registrations()[0]!.adapter;
      const spec = adapter.buildLaunchSpec({ config: {} as never });
      expect(spec.env.OPENAI_API_KEY).toBe(secret);
      expect(spec.env.NODE_ENV).toBe("production");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("automatically migrates existing plain-text secrets on startup non-destructively", async () => {
    const home = await mkdtemp(join(tmpdir(), "custom-kc-migrate-"));
    try {
      const secret = fakeSecret();
      const id = "acp-00000000-0000-4000-8000-000000000001";
      await writeFile(
        join(home, "custom-agents.json"),
        JSON.stringify([
          {
            id,
            commandVersion: "00000000-0000-4000-8000-000000000002",
            revision: 1,
            name: "Legacy",
            executable: "node",
            args: [],
            env: { NODE_ENV: "staging", API_TOKEN: secret },
            enabled: true,
          },
        ]),
        { mode: 0o600 },
      );

      // First: locked Keychain during startup must keep plain-text intact (non-destructive) and not crash.
      const lockedStore: CustomAgentSecretStore = {
        available: true,
        get: () => {
          throw new Error("Keychain is locked");
        },
        set: () => {
          throw new Error("Keychain is locked");
        },
        delete: () => {},
      };
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const firstLoad = new CustomAgents(home, lockedStore);
      warn.mockRestore();

      const afterLocked = JSON.parse(await readFile(join(home, "custom-agents.json"), "utf8"));
      expect(afterLocked[0].env.API_TOKEN).toBe(secret);
      expect(firstLoad.registrations()[0]!.adapter.buildLaunchSpec({ config: {} as never }).env.API_TOKEN).toBe(secret);

      // Next startup with unlocked Keychain migrates the secret cleanly.
      const store = createMemorySecretStore();
      const migrated = new CustomAgents(home, store);
      const afterMigrate = JSON.parse(await readFile(join(home, "custom-agents.json"), "utf8"));
      expect(afterMigrate[0].env.NODE_ENV).toBe("staging");
      expect(afterMigrate[0].env.API_TOKEN).toEqual({ $keychain: `${id}:API_TOKEN` });
      expect(JSON.stringify(afterMigrate)).not.toContain(secret);
      expect(store.get(`${id}:API_TOKEN`)).toBe(secret);
      expect(migrated.registrations()[0]!.adapter.buildLaunchSpec({ config: {} as never }).env.API_TOKEN).toBe(secret);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("blocks saving sensitive values when Keychain is locked or unavailable instead of writing plain text", async () => {
    const home = await mkdtemp(join(tmpdir(), "custom-kc-locked-"));
    try {
      const unavailableStore: CustomAgentSecretStore = {
        available: false,
        get: () => null,
        set: () => {
          throw new Error("Keychain unavailable");
        },
        delete: () => {},
      };
      const agents = new CustomAgents(home, unavailableStore);
      const res = agents.save(
        {
          name: "Blocked",
          executable: "node",
          args: [],
          enabled: true,
          env: { OPENAI_API_KEY: fakeSecret() },
        },
        fakeRegistry(home),
      );
      expect(res.status).toBe(503);
      if (res.status === 503) {
        expect(res.message).toMatch(/Keychain/i);
      }
      // Non-sensitive env var save still succeeds without Keychain.
      const ok = agents.save(
        {
          name: "NonSecret",
          executable: "node",
          args: [],
          enabled: true,
          env: { NODE_ENV: "development" },
        },
        fakeRegistry(home),
      );
      expect(ok.status).toBe(200);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("deletes Keychain entry when a sensitive env var is removed", async () => {
    const home = await mkdtemp(join(tmpdir(), "custom-kc-del-"));
    try {
      const store = createMemorySecretStore();
      const agents = new CustomAgents(home, store);
      const registry = fakeRegistry(home);
      const created = agents.save(
        {
          name: "Removable",
          executable: "node",
          args: [],
          enabled: true,
          env: { API_KEY: fakeSecret(), MODE: "fast" },
        },
        registry,
      );
      expect(created.status).toBe(200);
      if (created.status !== 200) return;
      const refKey = `${created.agent.id}:API_KEY`;
      expect(store.get(refKey)).toBeTruthy();

      const updated = agents.save(
        {
          id: created.agent.id,
          revision: created.agent.revision,
          name: "Removable",
          executable: "node",
          args: [],
          enabled: true,
          env: { MODE: "fast" },
        },
        registry,
      );
      expect(updated.status).toBe(200);
      expect(store.get(refKey)).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
