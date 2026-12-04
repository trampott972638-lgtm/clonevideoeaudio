import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ElevenLabs } from "../server/elevenlabs.js";
import { AppError } from "../server/errors.js";

test("V4 failure never retries with another model or makes a second paid request", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vox-model-failure-"));
  try {
    for (const status of [403, 422, 500]) {
      let calls = 0;
      const api = new ElevenLabs("test-key", async (url, init) => {
        calls++;
        assert.equal(new URL(String(url)).pathname, "/v1/text-to-dialogue");
        const body = JSON.parse(init!.body as string);
        assert.equal(body.model_id, "eleven_v4");
        assert.equal(body.inputs.length, 1);
        return new Response("sensitive-provider-response", { status });
      });
      await assert.rejects(
        () =>
          api.generate(
            "voice",
            "Texto",
            path.join(root, "out.mp3"),
            false,
            "v4",
          ),
        (e) =>
          e instanceof AppError &&
          !e.message.includes("sensitive-provider-response"),
      );
      assert.equal(calls, 1);
    }
    let calls = 0;
    const api = new ElevenLabs("test-key", async () => {
      calls++;
      throw new Error("must not call");
    });
    await assert.rejects(
      () =>
        api.generate(
          "voice",
          "Texto",
          path.join(root, "out.mp3"),
          false,
          "v3" as "v4",
        ),
      AppError,
    );
    await assert.rejects(
      () =>
        api.generate(
          "voice",
          "a".repeat(2001),
          path.join(root, "out.mp3"),
          false,
          "v4",
        ),
      AppError,
    );
    assert.equal(calls, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
