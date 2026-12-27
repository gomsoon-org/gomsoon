import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Many tests here drive real processes and sockets. On slower CI runners the default 5 s is too short.
    testTimeout: 30_000,
    // The default is 1 s, and there a plugin's process alone can take longer than that to start.
    expect: { poll: { timeout: 10_000 } },
  },
});
