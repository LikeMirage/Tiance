import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/services/http/relayReads.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const { isRelayRead, withRelayReadSlot, fetchRelayRead } = await import(
  "data:text/javascript;base64," + Buffer.from(outputText).toString("base64")
);

test("only public TianceWeb GETs participate in retries and the read limit", (t) => {
  t.after(() => delete globalThis.window);
  globalThis.window = { location: { hostname: "w-" + "a".repeat(32) + ".tiance.app" } };
  assert.equal(isRelayRead({}), true);
  for (const method of ["POST", "PUT", "DELETE", "PATCH"]) assert.equal(isRelayRead({ method }), false);
  window.location.hostname = "127.0.0.1";
  assert.equal(isRelayRead({}), false);
});

test("five reads share slots, a cancelled waiter is removed and other callers proceed", async () => {
  const gates = [];
  const jobs = Array.from({ length: 5 }, () => withRelayReadSlot(() => new Promise(r => gates.push(r))));
  assert.equal(gates.length, 5);
  const abort = new AbortController();
  const skipped = withRelayReadSlot(() => assert.fail("cancelled request ran"), abort.signal);
  let started = false;
  const next = withRelayReadSlot(() => { started = true; return 7; });
  assert.equal(started, false);
  abort.abort();
  await assert.rejects(skipped, { name: "AbortError" });
  gates[0]();
  assert.equal(await next, 7);
  for (const release of gates.slice(1)) release();
  await Promise.all(jobs);
});

test("a queued interactive read takes the next slot without interrupting active reads", async () => {
  const release = [];
  const occupied = Array.from({ length: 5 }, () => withRelayReadSlot(() => new Promise(resolve => release.push(resolve))));
  const order = [];
  const background = withRelayReadSlot(() => order.push("background"));
  const foreground = Array.from({ length: 6 }, () => withRelayReadSlot(() => order.push("foreground"), undefined, "high"));
  release.shift()();
  await Promise.all([...foreground, background]);
  assert.deepEqual(order, [...Array(5).fill("foreground"), "background", "foreground"]);
  release.forEach(resolve => resolve());
  await Promise.all(occupied);
});

test("transient 502 and 429 recover; a long Retry-After and a 401 are returned directly", async (t) => {
  const replies = [new Response(null, {status: 502}), new Response(null, {status: 429, headers: {"Retry-After": "0"}}),
    new Response("ok"), new Response(null, {status: 429, headers: {"Retry-After": "90"}}), new Response(null, {status: 401})];
  const fetch = t.mock.method(globalThis, "fetch", async () => replies.shift());
  assert.equal(await (await fetchRelayRead("/api/read", {})).text(), "ok");
  assert.equal((await fetchRelayRead("/api/read", {})).status, 429);
  assert.equal((await fetchRelayRead("/api/read", {})).status, 401);
  assert.equal(fetch.mock.callCount(), 5);
});

test("a cancelled read does not start another HTTP request during backoff", async (t) => {
  const abort = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, {status: 502}));
  const call = fetchRelayRead("/api/read", {signal: abort.signal});
  setTimeout(() => abort.abort(), 10);
  await assert.rejects(call, {name: "AbortError"});
  assert.equal(fetch.mock.callCount(), 1);
});
