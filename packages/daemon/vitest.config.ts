import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Many tests here drive real processes and sockets. The release build runs them on an Intel Mac
    // runner that is several times slower than a laptop, where the default 5 s is too short.
    testTimeout: 30_000,
  },
});
