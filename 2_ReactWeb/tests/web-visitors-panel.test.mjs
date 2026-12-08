import { after, test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { create } from "react-test-renderer";
import { createServer } from "vite";

const vite = await createServer({
  root: fileURLToPath(new URL("../", import.meta.url)), appType: "custom", logLevel: "silent",
  server: { middlewareMode: true },
  plugins: [{ name: "visitor-panel-fixture", enforce: "pre", transform(code, id) {
    const path = id.replaceAll("\\", "/");
    if (path.endsWith("/src/shared/i18n/index.ts")) {
      return 'const t = (key, args) => [key, args?.ip].filter(Boolean).join(" "); export const useI18n = () => ({language:"zh-CN", t});';
    }
    if (path.endsWith("/confirm-modal/ConfirmModal.tsx"))
      return code.replace('import { createPortal } from "react-dom";', 'const createPortal = (children: any) => children;');
  } }],
});
after(() => vite.close());
const { WebVisitorsPanel } = await vite.ssrLoadModule("/src/features/access-management/ui/WebVisitorsPanel.tsx");
test("访问链接不请求记录，从连接记录确认后可分别加入黑白名单", async t => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { body: {} });
  const ip = "192.0.2.2", posts = [], reads = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init.method === "POST") { posts.push(String(url)); return new Response(null, { status: 204 }); }
    reads.push(String(url));
    return Response.json({ size: 40, more: false, items: [{
      ip, client: "Edge", count: 1, online: 1, seen: 1700000000, location: { "zh-CN": "新加坡" },
    }] });
  });
  let view;
  const click = n => act(async () => n.props.onClick());
  const open = () => click(view.root.findAllByType("button").find(n => n.children.includes("accessManagement.visitors.addEntry")));
  try {
    await act(async () => { view = create(React.createElement(WebVisitorsPanel, { link:"QR link", mode:"black", enabled:false })); });
    assert.match(JSON.stringify(view.toJSON()), /QR link/);
    assert.deepEqual(reads, []);
    await click(view.root.findAllByProps({role:"tab"}).find(n => n.children.includes("accessManagement.visitors.groups")));
    assert.equal(view.root.findByProps({ className: "web-visitors__location" }).children[0], "新加坡");
    await open();
    const dialog = () => view.root.findByProps({ role: "dialog" });
    assert.match(dialog().findByType("p").children.join(""), /192\.0\.2\.2/);
    await click(dialog().findAllByType("button")[0]);
    assert.equal(posts.length, 0);
    await open();
    await click(dialog().findAllByType("button").at(-1));
    assert.equal(posts.length, 1);
    assert.match(posts[0], /ban\?ip=192\.0\.2\.2$/);
    assert.equal(view.root.findAllByProps({ role: "dialog" }).length, 0);
    await open();
    await act(async () => dialog().findByProps({type:"radio", value:"white"}).props.onChange());
    await click(dialog().findAllByType("button").at(-1));
    assert.match(posts[1], /allow\?ip=192\.0\.2\.2$/);
  } finally {
    if (view) await act(async () => view.unmount());
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});
