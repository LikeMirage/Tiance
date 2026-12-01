// Runs in the addressed document's isolated world. Only data crosses the bridge.
function tiancePageOperation(step, expectedUrl, navigationId) {
  const fail = (code, error) => ({ ok: false, code, error });
  const invalid = message => fail("INVALID_ARGUMENT", message);
  if (location.href !== expectedUrl) return fail("PAGE_CHANGED", "网页已跳转，请重新观察。");
  if (!document.body) return fail("PAGE_NOT_READY", "网页正文尚未就绪。");
  const result = { ok: true, url: location.href.slice(0, 512), title: document.title.slice(0, 120) };
  if (location.href.length > 512) result.url_truncated = true;
  const { op, offset = 0, kind = "all" } = step;
  const scope = step.scope ?? (["read", "find_text"].includes(op) ? "main" : "page");
  const maxLimit = op === "read" ? 6000 : op === "find_text" ? 8 : 40;
  const limit = step.limit ?? (op === "read" ? 2000 : op === "find_text" ? 3 : 12);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > maxLimit)
    return invalid("分页起点或返回数量超出范围。");
  if (!["main", "page"].includes(scope)) return invalid("未知正文范围。");
  if (!["all", "link", "button", "input", "select", "checkbox", "radio", "scroll_region"].includes(kind))
    return invalid("未知控件类型。");
  const query = typeof step.query === "string" ? step.query.trim() : "";
  if (query.length > 512 || ((op === "find_text" || op === "check") && !query)) return invalid("请提供有效的查找条件。");

  const selector = 'a[href],button,input,textarea,select,[role="button"],[role="link"]';
  const visible = el => (el.checkVisibility ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) :
    getComputedStyle(el).visibility === "visible") &&
    el.getClientRects().length > 0 && !el.closest('[inert],[aria-hidden="true"]');
  const textField = el => el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLInputElement && ["text", "search", "url", "tel", "email"].includes(el.type));
  function controlType(el) {
    if (!el.matches(selector) || el.matches(":disabled,[aria-disabled=true]")) return null;
    if (el.matches("a[href]")) return /^https?:$/.test(el.protocol) ? "link" : null;
    if (textField(el)) return el.readOnly ? null : "input";
    if (el instanceof HTMLSelectElement) return el.multiple ? null : "select";
    if (el instanceof HTMLInputElement) {
      if (["checkbox", "radio"].includes(el.type)) return el.type;
      if (!["submit", "button", "reset"].includes(el.type)) return null;
    }
    return el.getAttribute("role") === "link" ? "link" : "button";
  }
  function isScrollRegion(el) {
    return el !== document.scrollingElement && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1 &&
      ["auto", "scroll", "overlay"].includes(getComputedStyle(el).overflowY);
  }
  function name(el, type) {
    const labelled = (el.getAttribute("aria-labelledby") || "").trim().split(/\s+/).slice(0, 8)
      .map(id => document.getElementById(id)?.textContent || "").join(" ").trim();
    return (labelled || el.getAttribute("aria-label") || el.labels?.[0]?.innerText ||
      (["input", "select", "scroll_region"].includes(type) ? "" : el.innerText) ||
      el.getAttribute("placeholder") || el.getAttribute("title") ||
      (el.matches("input[type=submit],input[type=button]") ? el.value : "") || el.name ||
      (type === "scroll_region" ? el.id || el.getAttribute("role") : "") || "").replace(/\s+/g, " ").trim();
  }
  const includes = (value, term) => value.toLowerCase().includes(term.toLowerCase());
  function* controls() {
    const regions = kind === "scroll_region";
    const root = contentRoot();
    const nodes = regions ? [root, ...root.querySelectorAll("*")] : root.querySelectorAll(selector);
    for (const el of nodes) {
      const type = regions ? (isScrollRegion(el) ? kind : null) : controlType(el);
      if (!type || (kind !== "all" && type !== kind) || !visible(el)) continue;
      const label = name(el, type);
      if (query && !includes(label, query)) continue;
      yield { el, type, label };
    }
  }
  function contentRoot() {
    let root = document.body;
    if (scope === "main") {
      for (const landmark of ['main,[role="main"]', 'article']) {
        const candidates = Array.from(document.querySelectorAll(landmark)).filter(visible);
        if (candidates.length === 1) { root = candidates[0]; break; }
      }
    }
    return root;
  }
  function pageText() {
    return contentRoot().innerText.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n(?:[ \t]*\n)+/g, "\n\n").trim();
  }

  if (op === "read") {
    const text = pageText();
    const end = Math.min(offset + limit, text.length);
    return { ...result, text: text.slice(offset, end), length: text.length, next_offset: end < text.length ? end : null };
  }
  if (op === "find_text") {
    const text = pageText();
    const escaped = Array.from(query, c => "\\^$.*+?()[]{}|".includes(c) ? "\\" + c : c).join("");
    const pattern = new RegExp(escaped, "giu");
    pattern.lastIndex = offset;
    const matches = [];
    let match;
    while ((match = pattern.exec(text))) {
      if (matches.length === limit) return { ...result, matches, next_offset: match.index };
      matches.push({ offset: match.index, snippet: text.slice(Math.max(0, match.index - 50), pattern.lastIndex + 70) });
    }
    return { ...result, matches, next_offset: null };
  }
  if (op === "check") {
    let matched;
    switch (step.condition) {
      case "text_present": matched = includes(pageText(), query); break;
      case "control_present":
      case "control_absent": matched = controls().next().done === (step.condition === "control_absent"); break;
      case "url_contains": matched = location.href.includes(query); break;
      case "url_changed": matched = location.href !== query; break;
      default: return invalid("未知等待条件。");
    }
    return matched ? { ...result, matched: true } : fail("CONDITION_PENDING", "尚未观察到指定条件。");
  }

  let snapshot = globalThis.tiancePageSnapshot;
  if (!snapshot || snapshot.url !== expectedUrl || snapshot.navigationId !== navigationId) {
    const prefix = Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(36)).join("-");
    snapshot = globalThis.tiancePageSnapshot = { prefix, serial: 0,
      url: expectedUrl, navigationId, refs: new Map(), ids: new WeakMap() };
  }
  function remember(el, label, type) {
    const previous = snapshot.ids.get(el);
    const saved = snapshot.refs.get(previous);
    if (saved && saved.label === label && saved.type === type && saved.href === el.href) return previous;
    const ref = snapshot.prefix + ":" + (++snapshot.serial).toString(36);
    if (snapshot.refs.size >= 2048) snapshot.refs.delete(snapshot.refs.keys().next().value);
    snapshot.refs.set(ref, { el: new WeakRef(el), label, type, href: el.href });
    snapshot.ids.set(el, ref);
    return ref;
  }
  if (op === "inspect") {
    const elements = [];
    let index = 0;
    for (const { el, type, label } of controls()) {
      if (index++ < offset) continue;
      if (elements.length === limit) return { ...result, elements, next_offset: index - 1 };
      const actions = type === "select" ? ["options", "fill"] : type === "input" ? ["fill"] :
        type === "scroll_region" ? ["scroll"] : ["click"];
      const item = { ref: remember(el, label, type), tag: el.localName, name: label.slice(0, 120), actions };
      if (el instanceof HTMLAnchorElement) {
        item.href = el.href.slice(0, 200);
        if (el.href.length > 200) item.href_truncated = true;
      }
      if (type === "select") item.option_count = el.options.length;
      if (["checkbox", "radio"].includes(type)) item.checked = el.checked;
      if (type === "scroll_region") item.viewport_height = el.clientHeight;
      elements.push(item);
    }
    return { ...result, elements, next_offset: null };
  }

  let el;
  let type;
  if (op !== "scroll" || step.ref !== undefined) {
    const saved = snapshot.refs.get(step.ref);
    el = saved?.el.deref();
    if (!el?.isConnected || !visible(el) || name(el, saved.type) !== saved.label || el.href !== saved.href)
      return fail("STALE_REFERENCE", "控件引用已失效，请重新查找。");
    type = saved.type === "scroll_region" && isScrollRegion(el) ? saved.type : controlType(el);
    if (type !== saved.type) return fail("STALE_REFERENCE", "控件状态已改变，请重新查找。");
  }
  if (op === "scroll") {
    if (!Number.isInteger(step.pixels) || step.pixels === 0 || Math.abs(step.pixels) > 10000)
      return invalid("pixels 须为非零整数，绝对值最多 10000。");
    if (el && type !== "scroll_region") return fail("UNSUPPORTED_CONTROL", "请选择可滚动区域。");
    const target = el || document.scrollingElement;
    const before = target.scrollTop;
    target.scrollBy({ top: step.pixels, behavior: "instant" });
    return { ...result, scroll_y: target.scrollTop, moved: target.scrollTop - before,
      at_top: target.scrollTop <= 1, at_bottom: target.scrollHeight - target.clientHeight - target.scrollTop <= 1 };
  }
  if (op === "options" && type === "select") {
    const options = [];
    const end = Math.min(offset + limit, el.options.length);
    for (let i = offset; i < end; i++) {
      const opt = el.options[i];
      const entry = { label: opt.label.slice(0, 120), value: opt.value.slice(0, 500) };
      if (opt.value.length > 500) entry.value_truncated = true;
      if (opt.selected) entry.selected = true;
      if (opt.matches(":disabled")) entry.disabled = true;
      options.push(entry);
    }
    return { ...result, options, next_offset: end < el.options.length ? end : null };
  }
  if (op === "click" && ["button", "link", "checkbox", "radio"].includes(type)) {
    el.click();
    return { ...result, clicked: true };
  }
  if (op !== "fill" || !["input", "select"].includes(type)) return fail("UNSUPPORTED_CONTROL", "控件不支持此动作。");
  if (typeof step.text !== "string" || step.text.length > 16000) return invalid("填写文本过长或类型错误。");
  if (type === "select" && !Array.from(el.options).some(o => o.value === step.text && !o.matches(":disabled")))
    return invalid("下拉框没有这个可选值。");
  if (!document.hidden) el.focus();
  el.value = step.text;
  el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ...result, filled: true };
}
