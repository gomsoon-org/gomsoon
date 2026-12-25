import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Many tests here drive real processes and sockets. The release build runs them on an Intel Mac
    // runner that is several times slower than a laptop, where the default 5 s is too short.
    testTimeout: 30_000,
    // The default is 1 s, and there a plugin's process alone can take longer than that to start.
    expect: { poll: { timeout: 10_000 } },
  },
});
