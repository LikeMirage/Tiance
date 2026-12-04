import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

function overviewApi(read) {
  let changed;
  const dependencies = {
    "../http/httpClient": { fetchJson: path => read(path.split("/").at(-2)) },
    "./projectHoverPrefetch": { createProjectHoverPrefetch: () => ({ take: async () => null }) },
    "../../entities/llm-chat/model/projectConversationEvents": {
      listenProjectConversationUpdated: listener => { changed = listener; },
    },
    "../security/gatewayAuthenticationEvents": { subscribeGatewayAuthenticationRequired() {} },
  };
  const source = readFileSync(new URL("../src/services/project/getProjectOverview.ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const api = {};
  new Function("require", "exports", "window", js)(name => dependencies[name], api, {});
  return { ...api, changed };
}

test("an ordinary visit fills the cache; expiry and session changes refresh the same project", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100_000 });
  const calls = [];
  const api = overviewApi(async id => {
    calls.push(id);
    return { project: { project_id: id }, sessions: [] };
  });
  const open = id => api.loadInitialProjectOverview(id, new AbortController().signal);
  const first = await open("A");
  await open("B");
  assert.equal(await open("A"), first);
  assert.deepEqual(calls, ["A", "B"]);
  t.mock.timers.tick(10_001);
  assert.equal(api.getOverviewSelectionPreview("A"), first);
  await open("A");
  api.changed({ projectId: "A", kind: "structure" });
  t.mock.timers.tick(1);
  await open("A");
  assert.deepEqual(calls, ["A", "B", "A", "A"]);
});

test("returning to a project before its first read finishes shares that request", async () => {
  let resolve, count = 0;
  const api = overviewApi(() => {
    count++;
    return new Promise(done => { resolve = done; });
  });
  const previous = new AbortController();
  const abandoned = api.loadInitialProjectOverview("A", previous.signal);
  previous.abort();
  const current = api.loadInitialProjectOverview("A", new AbortController().signal);
  await Promise.resolve();
  const item = { project: { project_id: "A" }, sessions: [] };
  resolve(item);
  await assert.rejects(abandoned, { name: "AbortError" });
  assert.equal(await current, item);
  assert.equal(api.getOverviewSelectionPreview("A"), item);
  assert.equal(count, 1);
});
