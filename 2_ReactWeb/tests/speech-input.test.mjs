import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const vite = await createServer({ appType: "custom", logLevel: "silent",
  root: fileURLToPath(new URL("../", import.meta.url)), server: { middlewareMode: true } });
const { SpeechCapture } = await vite.ssrLoadModule("/src/features/ai-panel/model/speechCapture.ts");
after(() => vite.close());
const origin = { projectId: "p", sessionId: "a" };
const settle = () => new Promise(resolve => setImmediate(resolve));
function pending() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function setup({ upload, media, mime = "audio/webm;codecs=opus", data = "recorded bytes" } = {}) {
  const deliveries = [], files = [];
  let closed = false;
  const stream = { getTracks: () => [{ stop: () => { closed = true; } }] };
  const manager = new SpeechCapture((...args) => deliveries.push(args),
    async (project, file) => {
      files.push(file);
      assert.equal(project, origin.projectId);
      if (upload) await upload();
      return { path: ".Tiance/conversation_references/files/" + file.name, original_filename: file.name };
    },
    media ?? (async () => stream),
    () => ({
      state: "inactive", mimeType: mime,
      start() { this.state = "recording"; },
      stop() {
        this.state = "inactive";
        this.ondataavailable({ data: new Blob([data], { type: mime }) });
        this.onstop();
      },
    }));
  return { manager, deliveries, files, stream, closed: () => closed };
}

for (const [mime, extension] of [["audio/webm;codecs=opus", "webm"], ["audio/mp4", "m4a"], ["audio/ogg;codecs=opus", "ogg"]]) {
  test(`stopping records a ${extension} file and delivers one project-file reference`, async () => {
    const ctx = setup({ mime });
    await ctx.manager.start(origin);
    ctx.manager.stop("p", "a"); ctx.manager.stop("p", "a"); await settle();
    assert.ok(ctx.closed());
    assert.equal(ctx.files.length, 1);
    const [file] = ctx.files;
    assert.ok(file.name.endsWith("." + extension));
    assert.equal(await file.text(), "recorded bytes");
    assert.deepEqual(ctx.deliveries, [[origin, { projectId: "p", kind: "file", name: file.name,
      path: ".Tiance/conversation_references/files/" + file.name }]]);
    assert.equal(ctx.manager.get("p", "a"), null);
  });
}

test("switching projects stops the mic and a slow save attaches only to its original conversation", async () => {
  const saved = pending(), ctx = setup({ upload: () => saved.promise });
  await ctx.manager.start(origin);
  ctx.manager.leave("other", "a");
  assert.equal(ctx.manager.get("p", "a").phase, "saving");
  assert.equal(ctx.manager.get("other", "a"), null);
  ctx.manager.leave(null, null);
  assert.ok(ctx.closed());
  saved.resolve(); await settle();
  assert.equal(ctx.deliveries.length, 1);
  assert.deepEqual(ctx.deliveries[0][0], origin);
});

test("failed save can retry the same file without recording again or adding a duplicate reference", async () => {
  let attempts = 0;
  const ctx = setup({ upload: async () => { if (++attempts === 1) throw new Error("network offline"); } });
  await ctx.manager.start(origin); ctx.manager.stop("p", "a"); await settle();
  assert.equal(ctx.manager.get("p", "a").error, "network offline");
  assert.ok(ctx.manager.get("p", "a").canRetry);
  assert.deepEqual(ctx.deliveries, []);
  ctx.manager.retry("p", "a"); ctx.manager.retry("p", "a"); await settle();
  assert.equal(ctx.files[0], ctx.files[1]);
  assert.equal(ctx.deliveries.length, 1);
});

test("empty audio is never uploaded or referenced", async () => {
  const ctx = setup({ data: "" });
  await ctx.manager.start(origin); ctx.manager.stop("p", "a"); await settle();
  assert.equal(ctx.manager.get("p", "a").phase, "error");
  assert.equal(ctx.files.length, 0);
  assert.equal(ctx.deliveries.length, 0);
});

test("leaving during permission cancels the request and releases a late stream", async () => {
  const answer = pending();
  let signal;
  const ctx = setup({ media: (s, prompt) => { signal = s; prompt(() => {}); return answer.promise; } });
  const starting = ctx.manager.start(origin);
  assert.equal(ctx.manager.get("p", "a").phase, "permission");
  ctx.manager.leave("p", "b"); assert.ok(signal.aborted);
  answer.resolve(ctx.stream); await starting;
  assert.ok(ctx.closed()); assert.equal(ctx.files.length, 0);
});

test("granting inline permission starts the microphone; discarding it produces no attachment", async () => {
  const answer = pending();
  const ctx = setup({ media: (_s, prompt) => { prompt(async () => answer.resolve(ctx.stream)); return answer.promise; } });
  const starting = ctx.manager.start(origin);
  await ctx.manager.allowMicrophone("p", "a"); await starting;
  assert.equal(ctx.manager.get("p", "a").phase, "recording");
  ctx.manager.cancel("p", "a");
  assert.ok(ctx.closed()); assert.equal(ctx.manager.get("p", "a"), null);
  assert.equal(ctx.files.length, 0);
});
