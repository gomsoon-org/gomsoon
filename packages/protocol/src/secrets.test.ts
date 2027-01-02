import { describe, expect, it } from "vitest";
import { detectSecrets, maskSecrets, segmentSecrets } from "./secrets.js";

// Build synthetic test tokens dynamically so static secret scanners do not flag test fixtures.
const fakeOpenAiKey = () => ["sk", "proj", "AbCdEf1234567890GhIjKlMnOpQr"].join("-");
const fakeAnthropicKey = () => ["sk", "ant", "api03", "Demo", "987654", "3210", "AbCdEf"].join("-");
const fakeGithubPat = () => ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
const fakeSlackToken = () => ["xoxb", "1234567890", "0987654321", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-");
const fakeAwsKey = () => ["AKIA", "IOSFODNN7EXAMPL1"].join("");
const fakeGoogleKey = () => ["AIza", "SyAbCdEfGhIjKlMnOpQrStUvWxYz1234567"].join("");
const fakeJwt = () =>
  [
    ["eyJ", "hbGciOiJIUzI1NiJ9"].join(""),
    ["eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0"].join(""),
    "DemoSig0123456789abcdef",
  ].join(".");
const fakePem = () =>
  [
    ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" "),
    "A".repeat(64),
    "B".repeat(64),
    ["-----END", "OPENSSH PRIVATE KEY-----"].join(" "),
  ].join("\n");

describe("secret detection and masking", () => {
  it("detects prefixed API keys and tokens", () => {
    const samples = [
      fakeOpenAiKey(),
      fakeAnthropicKey(),
      fakeGithubPat(),
      fakeSlackToken(),
      fakeAwsKey(),
      fakeGoogleKey(),
      fakeJwt(),
    ];
    for (const token of samples) {
      const matches = detectSecrets(`Use ${token} to connect.`);
      expect(matches).toHaveLength(1);
      expect(matches[0]!.value).toBe(token);
    }
  });

  it("masks Bearer and Basic auth tokens while preserving the scheme prefix", () => {
    const authValue = ["Demo", "Bearer", "Value", "1234567890"].join("");
    const basicValue = Buffer.from("user:demo-pass-123").toString("base64");
    const text = `Authorization: Bearer ${authValue}\nProxy-Authorization: Basic ${basicValue}`;
    const masked = maskSecrets(text);
    expect(masked).toContain("Authorization: Bearer [REDACTED]");
    expect(masked).toContain("Proxy-Authorization: Basic [REDACTED]");
    expect(masked).not.toContain(authValue);
    expect(masked).not.toContain(basicValue);
  });

  it("detects and masks multiline private key blocks with line count", () => {
    const pem = fakePem();
    const matches = detectSecrets(`Key:\n${pem}\nDone`);
    expect(matches).toHaveLength(1);
    expect(matches[0]!.kind).toBe("private_key");
    expect(matches[0]!.lineCount).toBe(4);
    expect(maskSecrets(`Key:\n${pem}\nDone`)).toBe("Key:\n[REDACTED PRIVATE KEY (4 lines)]\nDone");
  });

  it("masks *_API_KEY, *_TOKEN, *_SECRET, *_PASSWORD assignments in env and JSON", () => {
    const assigned = ["demo", "val", "987654321"].join("_");
    const text = [
      `export CUSTOM_API_KEY="${assigned}"`,
      `GITHUB_TOKEN=${assigned}`,
      `{"webhook_secret": "${assigned}", "normal": "hello"}`,
    ].join("\n");
    const masked = maskSecrets(text);
    expect(masked).toContain('export CUSTOM_API_KEY="[REDACTED]"');
    expect(masked).toContain("GITHUB_TOKEN=[REDACTED]");
    expect(masked).toContain('"webhook_secret": "[REDACTED]"');
    expect(masked).toContain('"normal": "hello"');
    expect(masked).not.toContain(assigned);
  });

  it("masks URL userinfo passwords while keeping host readable", () => {
    const host = "db.example.com:5432/app";
    const text = `DATABASE_URL=${["postgres://admin:SuperSecretPass99", host].join("@")}`;
    const masked = maskSecrets(text);
    expect(masked).toContain(["postgres://admin:[REDACTED]", host].join("@"));
    expect(masked).not.toContain("SuperSecretPass99");
  });

  it("masks high-entropy credential assignments", () => {
    const highEntropy = "k9Lm2Np4Qr7St0Vw3Xy6Za8Bc1De5Fg";
    const text = `SIGNING_VALUE=${highEntropy}`;
    const masked = maskSecrets(text);
    expect(masked).toBe("SIGNING_VALUE=[REDACTED]");
  });

  it("supports selective reveal by segment id for copy behavior", () => {
    const key1 = fakeOpenAiKey();
    const key2 = fakeGithubPat();
    const text = `first=${key1} second=${key2}`;
    const segments = segmentSecrets(text, "msg1");
    const secretIds = segments.filter((s) => s.kind === "secret").map((s) => s.id);
    expect(secretIds).toHaveLength(2);

    expect(maskSecrets(text, { idPrefix: "msg1" })).toBe("first=[REDACTED] second=[REDACTED]");
    expect(maskSecrets(text, { idPrefix: "msg1", revealedIds: new Set([secretIds[0]!]) })).toBe(
      `first=${key1} second=[REDACTED]`,
    );
  });

  it("avoids false positives on hashes, UUIDs, paths, URLs, placeholders, and normal code", () => {
    const safeInputs = [
      "commit f8188a509c457c23bfb45bb5bceea18e6e2292ef",
      "sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "sessionId: 550e8400-e29b-41d4-a716-446655440000",
      "SSH_AUTH_SOCK=/private/tmp/com.apple.launchd.1234/Listeners",
      "NODE_ENV=production",
      "API_URL=https://api.example.com/v1/projects/list",
      "OPENAI_API_KEY=${OPENAI_API_KEY}",
      "GITHUB_TOKEN=$GITHUB_TOKEN",
      'API_KEY="your_api_key_here"',
      "SECRET_TOKEN=placeholder_value",
      "TOKEN_ENABLED=true",
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "const myVariableName = someHelperFunctionCall(argOne, argTwo);",
      "const accessToken = getAccessToken();",
      "GITHUB_TOKEN: process.env.GITHUB_TOKEN",
      "accessToken: config.accessToken",
      'integrity: "sha512-AbCdEf1234567890GhIjKlMnOpQrStUvWxYz=="',
      'className="sk-loading-spinner-box"',
    ];
    for (const input of safeInputs) {
      expect(detectSecrets(input), `False positive on: ${input}`).toEqual([]);
    }
  });

  it("handles bare secret keys, escaped JSON, slash-prefixed passwords, and truncated PEM blocks", () => {
    const val = "s3cr3tValu3_987654";
    expect(maskSecrets(`PASSWORD=${val}`)).toBe("PASSWORD=[REDACTED]");
    expect(maskSecrets(`TOKEN=${val}`)).toBe("TOKEN=[REDACTED]");
    expect(maskSecrets(`PASSWORD=/abcd1234XYZ`)).toBe("PASSWORD=[REDACTED]");
    expect(maskSecrets(`\\"MY_API_TOKEN\\":\\"${val}\\"`)).toContain("[REDACTED]");
    expect(maskSecrets(`\\"MY_API_TOKEN\\":\\"${val}\\"`)).not.toContain(val);

    const truncatedPem = [
      ["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" "),
      "A".repeat(64),
    ].join("\n");
    expect(maskSecrets(truncatedPem)).toBe("[REDACTED PRIVATE KEY (2 lines)]");
  });

  it("runs in linear time on long unbroken identifier runs (no quadratic backtracking)", () => {
    const longInput = "a".repeat(50_000);
    const start = performance.now();
    expect(detectSecrets(longInput)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(200);
  });
});
