import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../server/config.js";
import { passwordHash, verifyPassword } from "../server/auth.js";
import { isAllowedOrigin } from "../server/origin.js";
import path from "node:path";

test("Railway uses production security and its deployment-controlled public origin", () => {
  const base = {
    DATABASE_URL: "test",
    ELEVENLABS_API_KEY: "test-key",
    ADMIN_PASSWORD: "7",
    RAILWAY_PROJECT_ID: "project-test",
    RAILWAY_PUBLIC_DOMAIN: "clonevoz-production.up.railway.app",
  };
  const c = parseConfig({
    ...base,
    NODE_ENV: "development",
    APP_ORIGIN: "http://localhost:5173",
  });
  assert.equal(c.NODE_ENV, "production");
  assert.equal(c.DATA_DIR, path.resolve("/data"));
  assert.equal(
    parseConfig({ ...base, DATA_DIR: "./data" }).DATA_DIR,
    path.resolve("/data"),
  );
  assert.equal(
    parseConfig({
      ...base,
      DATA_DIR: "./data",
      RAILWAY_VOLUME_MOUNT_PATH: "/persistent",
    }).DATA_DIR,
    path.resolve("/persistent"),
  );
  assert.equal(c.TRUST_PROXY_HOPS, 1);
  assert.equal(c.APP_ORIGIN, "https://clonevoz-production.up.railway.app");
  assert.equal(isAllowedOrigin(c, "https://evil.example"), false);
  assert.equal(isAllowedOrigin(c, undefined), false);
  const custom = parseConfig({
    ...base,
    APP_ORIGIN: " https://voz.example.com/ ",
  });
  assert.equal(custom.APP_ORIGIN, "https://voz.example.com");
  assert.equal(
    isAllowedOrigin(custom, "https://clonevoz-production.up.railway.app"),
    true,
  );
  assert.equal(isAllowedOrigin(custom, "https://voz.example.com"), true);
  assert.equal(parseConfig(base).APP_ORIGIN, c.APP_ORIGIN);
  assert.throws(() =>
    parseConfig({ ...base, APP_ORIGIN: "https://voz.example.com/login" }),
  );
  assert.throws(() => parseConfig({ ...base, TRUST_PROXY_HOPS: "true" }));
  const local = parseConfig({
    DATABASE_URL: "test",
    ELEVENLABS_API_KEY: "test-key",
    ADMIN_PASSWORD: "7",
    APP_ORIGIN: "http://localhost:5173/",
  });
  assert.equal(local.TRUST_PROXY_HOPS, 0);
  assert.equal(local.APP_ORIGIN, "http://localhost:5173");
  assert.equal(local.OPENROUTER_MODEL, "openai/gpt-4.1");
  assert.equal(
    parseConfig({ ...base, OPENROUTER_MODEL: "openai/gpt-4.1-nano" })
      .OPENROUTER_MODEL,
    "openai/gpt-4.1-nano",
  );
});

test("admin accepts a chosen password, hashes it internally and preserves legacy configuration", async () => {
  const base = {
    APP_ORIGIN: "http://localhost:5173",
    DATABASE_URL: "test",
    ELEVENLABS_API_KEY: "test-key",
  };
  const direct = parseConfig({ ...base, ADMIN_PASSWORD: "7" });
  assert.equal(await verifyPassword("7", direct.ADMIN_PASSWORD_HASH), true);
  assert.equal("ADMIN_PASSWORD" in direct, false);
  const restarted = parseConfig({ ...base, ADMIN_PASSWORD: '7' });
  assert.notEqual(direct.ADMIN_PASSWORD_HASH, restarted.ADMIN_PASSWORD_HASH);
  assert.equal(direct.ADMIN_SESSION_VERSION, restarted.ADMIN_SESSION_VERSION);
  assert.notEqual(direct.ADMIN_SESSION_VERSION, parseConfig({ ...base, ADMIN_PASSWORD: 'different' }).ADMIN_SESSION_VERSION);
  const special = " minha senha #ç! ";
  assert.equal(
    await verifyPassword(
      special,
      parseConfig({ ...base, ADMIN_PASSWORD: special }).ADMIN_PASSWORD_HASH,
    ),
    true,
  );
  const legacyHash = await passwordHash("senha anterior");
  assert.equal(
    parseConfig({ ...base, ADMIN_PASSWORD_HASH: legacyHash })
      .ADMIN_PASSWORD_HASH,
    legacyHash,
  );
  const both = parseConfig({
    ...base,
    ADMIN_PASSWORD: "nova",
    ADMIN_PASSWORD_HASH: legacyHash,
  });
  assert.equal(await verifyPassword("nova", both.ADMIN_PASSWORD_HASH), true);
  assert.equal(
    await verifyPassword("senha anterior", both.ADMIN_PASSWORD_HASH),
    false,
  );
  assert.throws(() => parseConfig(base), /ADMIN_PASSWORD/);
  assert.throws(() => parseConfig({ ...base, ADMIN_PASSWORD: "" }));
});
