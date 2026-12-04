import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import { create } from "react-test-renderer";
import { createServer } from "vite";

test("remote access opens on TianceWeb; only Security edits desktop password bypass", async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)), appType: "custom", logLevel: "silent",
    server: { middlewareMode: true, hmr: false },
    plugins: [{
      name: "settings-test-translations", enforce: "pre",
      transform(_, id) {
        if (id.replaceAll("\\", "/").endsWith("/src/shared/i18n/index.ts")) {
          return "const t = key => key; export const useI18n = () => ({ t });";
        }
      },
    }],
  });
  t.after(() => vite.close());
  const { AccessManagementPanel } = await vite.ssrLoadModule("/src/features/access-management/ui/AccessManagementPanel.tsx");
  const { AccessSecurityPanel } = await vite.ssrLoadModule("/src/features/access-security/ui/AccessSecurityPanel.tsx");
  const { NetworkSettingsPanel } = await vite.ssrLoadModule("/src/features/network-settings/ui/NetworkSettingsPanel.tsx");
  const status = { can_manage_security: true, local_bypass_enabled: false, authenticated: true, session_kind: "none" };
  const updates = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    switch (new URL(url).pathname) {
      case "/gateway/web": return Response.json({ enabled: false, phase: "disabled" });
      case "/gateway/web/visitors/groups": return Response.json({ items: [], more: false, size: 40 });
      case "/gateway/security/status": return Response.json(status);
      case "/api/network/access": return Response.json({ configured_enabled: false, access_urls: [] });
      case "/api/network/settings": {
        const settings = { connection_mode: "direct", backend_port_mode: "auto", connect_timeout_seconds: 10,
          read_timeout_seconds: 30, stream_timeout_seconds: 60 };
        return Response.json({ settings, default_settings: settings });
      }
      case "/gateway/security/settings": {
        const patch = JSON.parse(options.body);
        updates.push(patch);
        status.local_bypass_enabled = patch.localBypassEnabled;
        return Response.json({ restart_required: false });
      }
      default: throw new Error("Unexpected request: " + url);
    }
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = Object.assign(new EventTarget(), { clearTimeout, setTimeout, location: new URL("http://127.0.0.1/") });
  let view;
  try {
    await act(async () => { view = create(React.createElement(AccessManagementPanel)); });
    const tabs = view.root.findByProps({ role: "tablist", "aria-label": "accessManagement.tabsLabel" }).findAllByProps({ role: "tab" });
    assert.deepEqual(tabs.map(tab => tab.children[0]), ["web", "app", "wechat", "feishu", "telegram", "external"].map(id => "accessManagement.tabs." + id));
    assert.equal(tabs[0].props["aria-selected"], true);
    await act(async () => tabs.at(-1).props.onClick());
    assert.deepEqual(view.root.findAllByProps({ role: "switch" }).map(s => s.props["aria-label"]),
      ["accessManagement.external.enable", "accessManagement.external.enableHttps"]);
    await act(async () => view.update(React.createElement(AccessSecurityPanel)));
    const bypass = () => view.root.findByProps({ role: "switch", "aria-label": "accessSecurity.localBypass" });
    await act(async () => bypass().props.onClick());
    assert.deepEqual(updates, [{ localBypassEnabled: true }]);
    assert.equal(bypass().props["aria-checked"], true);
    await act(async () => view.unmount());
    status.can_manage_security = false;
    await act(async () => { view = create(React.createElement(AccessSecurityPanel)); });
    assert.equal(bypass().props.disabled, true);
    await act(async () => view.update(React.createElement(NetworkSettingsPanel)));
    assert.equal(view.root.findByType("fieldset").props.disabled, true);
    const diagnostic = view.root.findAllByType("button").find(button => button.children.includes("networkSettings.diagnostic.test"));
    assert.equal(diagnostic.props.disabled, false);
  } finally {
    if (view) await act(async () => view.unmount());
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});
