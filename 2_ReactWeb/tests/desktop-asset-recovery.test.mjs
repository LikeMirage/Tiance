import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const code = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(m => m[1].includes("tiance:entry-ready"))[1];
const launch = "http://127.0.0.1:18000/app/?v=123#tianceBootStatus=loading&tianceBootTheme=%7B%7D";

function boot(href = launch) {
  const requests = [], redirects = [], buttons = [];
  const listeners = new Map();
  const status = { append: button => buttons.push(button) };
  const location = { href, replace: url => redirects.push(url.href) };
  const timers = new Set();
  const window = { addEventListener(name, callback, { signal }) {
    listeners.set(name, callback);
    signal.addEventListener("abort", () => listeners.delete(name));
  } };
  class HTMLScriptElement { src = new URL("assets/main.js", href).href; }
  runInNewContext(code, {
    window, location, URL, URLSearchParams, AbortController, AbortSignal, HTMLScriptElement,
    HTMLLinkElement: class {}, history: { replaceState() {} },
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    document: {
      body: {}, documentElement: { dataset: {} },
      querySelector: selector => selector.startsWith("meta")
        ? { content: "assets/main.js assets/workspace.css" } : status,
      createElement: () => ({ style: {} }),
    },
    fetch: async (url, init) => { requests.push([url, init.cache]); return { ok: false }; },
  });
  return {
    requests, redirects, buttons, timers,
    error: () => listeners.get("error")?.({ target: new HTMLScriptElement() }),
    emit: (name, message = "") => listeners.get(name)?.({ payload: { message } }),
  };
}

test("one recovery even if both entry and lazy CSS fail, with manual fallback on repeat failure", async () => {
  const first = boot();
  first.error();
  first.emit("vite:preloadError", "Unable to preload CSS for workspace.css");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.requests.length, 2);
  assert.ok(first.requests.every(([url, cache]) => url.startsWith("http://127.0.0.1:18000/app/assets/") && cache === "reload"));
  assert.equal(first.redirects.length, 1);
  const next = boot(first.redirects[0]);
  next.error();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(next.buttons.length, 1);
  assert.deepEqual(next.redirects, []);
  assert.deepEqual(next.requests, []);
});

test("only bootstrap asset failures or a stalled entry trigger automatic reload", async () => {
  const stalled = boot();
  await [...stalled.timers][0]();
  assert.equal(stalled.redirects.length, 1);
  const lazy = boot();
  lazy.emit("tiance:entry-ready");
  assert.equal(lazy.timers.size, 0);
  lazy.emit("vite:preloadError", "application error");
  assert.equal(lazy.requests.length, 0);
  lazy.emit("vite:preloadError", "Unable to preload CSS for workspace.css");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lazy.redirects.length, 1);
  for (const state of [boot(), boot(launch.replace("127.0.0.1", "example.com"))]) {
    state.emit("tiance:boot-finished");
    state.error();
    assert.equal(state.timers.size, 0);
    assert.equal(state.requests.length, 0);
  }
});
