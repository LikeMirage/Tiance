// Runs in one addressed document's isolated world. Only serializable data crosses the bridge.
function tiancePageOperation(step, expectedUrl, navigationId, urlKey, frameInfo = {}) {
  const fail = (code, error, extra = {}) => ({ ok: false, code, error, ...extra });
  const invalid = message => fail("INVALID_ARGUMENT", message);
  const frameId = String(frameInfo.id || step.frame_id || "main");
  const loaderId = String(frameInfo.loaderId || "");
  if (location.href !== expectedUrl) return fail("PAGE_CHANGED", "当前框架已经跳转，请重新观察。");
  if (!document.body) return fail("PAGE_NOT_READY", "网页正文尚未就绪。");

  const result = {
    ok: true,
    url: location.href.slice(0, 512),
    title: document.title.slice(0, 120),
    frame_id: frameId,
    frame_url: location.href.slice(0, 512),
    frame_title: document.title.slice(0, 120),
    frame_depth: Number.isInteger(frameInfo.depth) ? frameInfo.depth : 0,
  };
  if (location.href.length > 512) result.url_truncated = true;
  if (location.href.length >= 512) result.url_key = urlKey;

  const { op, offset = 0, kind = "all" } = step;
  const scope = step.scope ?? (["read", "find_text", "snapshot"].includes(op) ? "main" : "page");
  const maxLimit = op === "read" ? 6000 : op === "find_text" ? 8 : 40;
  const limit = step.limit ?? (op === "read" ? 2000 : op === "find_text" ? 3 : 12);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > maxLimit)
    return invalid("分页起点或返回数量超出范围。");
  if (op === "snapshot" && (!Number.isInteger(step.text_limit) || step.text_limit < 1 || step.text_limit > 6000))
    return invalid("概览正文长度须为 1 至 6000。");
  if (!["main", "page"].includes(scope)) return invalid("未知正文范围。");
  if (!["all", "link", "button", "input", "select", "checkbox", "radio", "file", "scroll_region"].includes(kind))
    return invalid("未知控件类型。");
  const query = typeof step.query === "string" ? step.query.trim() : "";
  if (query.length > 512 || ((op === "find_text" || op === "check") && !query && ["text_present", "control_present", "control_absent"].includes(step.condition)))
    return invalid("请提供有效的查找条件。");

  const selector = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[contenteditable]:not([contenteditable="false"])';
  const visible = el => {
    try {
      const style = getComputedStyle(el);
      return (el.checkVisibility ? el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) :
        style.display !== "none" && style.visibility === "visible") &&
        el.getClientRects().length > 0 && !el.closest('[inert],[aria-hidden="true"]');
    } catch { return false; }
  };
  function* deepElements(root) {
    const stack = Array.from(root?.children || []).reverse();
    while (stack.length) {
      const el = stack.pop();
      yield el;
      if (el.shadowRoot?.mode === "open") {
        const shadowChildren = Array.from(el.shadowRoot.children);
        for (let i = shadowChildren.length - 1; i >= 0; i--) stack.push(shadowChildren[i]);
      }
      const children = Array.from(el.children || []);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  function deepQuery(root, selectorText) {
    const found = root?.querySelectorAll ? Array.from(root.querySelectorAll(selectorText)) : [];
    if (root?.querySelectorAll) {
      for (const host of root.querySelectorAll("*")) {
        if (host.shadowRoot?.mode === "open") found.push(...deepQuery(host.shadowRoot, selectorText));
      }
    }
    return found;
  }
  const nativeDialogs = deepQuery(document, "dialog:modal");
  const dialogs = nativeDialogs.length ? nativeDialogs : deepQuery(document,
    ':is(dialog,[role="dialog"],[role="alertdialog"])[aria-modal="true"]').filter(visible);
  const activeDialog = document.activeElement?.closest?.('dialog,[role="dialog"],[role="alertdialog"]');
  const dialog = dialogs.includes(activeDialog) ? activeDialog : dialogs.length === 1 ? dialogs[0] : null;
  const modal = dialog && visible(dialog) ? dialog : null;
  const readingWholePage = scope === "page" && ["read", "find_text"].includes(op);
  const checkingUrl = op === "check" && ["url_contains", "url_changed"].includes(step.condition);
  if (dialogs.length > 1 && !modal && !readingWholePage && !checkingUrl)
    return fail("AMBIGUOUS_DIALOG", "当前有多个模态窗口，无法确定操作目标。");

  const textField = el => el instanceof HTMLTextAreaElement ||
    (el instanceof HTMLInputElement && ["text", "search", "url", "tel", "email", "number", "date",
      "datetime-local", "month", "week", "time", "range", "color"].includes(el.type));
  const unavailable = el => el.matches(":disabled") || Boolean(el.closest('[aria-disabled="true"]')) ||
    (textField(el) && el.readOnly);
  const readValue = el => String(el?.isContentEditable ? el.innerText : (el?.value ?? ""));
  function controlType(el) {
    if (!(el instanceof Element) || !el.matches(selector)) return null;
    if (el.matches("a[href]")) return /^https?:$/.test(el.protocol) ? "link" : null;
    if (el.isContentEditable) return "input";
    if (el instanceof HTMLInputElement && el.type === "file") return "file";
    if (textField(el)) return "input";
    if (el instanceof HTMLSelectElement) return el.multiple ? null : "select";
    if (el instanceof HTMLInputElement) {
      if (["checkbox", "radio"].includes(el.type)) return el.type;
      if (["password", "hidden"].includes(el.type)) return null;
      if (!["submit", "button", "reset"].includes(el.type)) return null;
    }
    return el.getAttribute("role") === "link" ? "link" : "button";
  }
  function isScrollRegion(el) {
    return el !== document.scrollingElement && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1 &&
      ["auto", "scroll", "overlay"].includes(getComputedStyle(el).overflowY);
  }
  function labelText(node, field) {
    if (node === field) return "";
    if (node?.nodeType === Node.TEXT_NODE) return node.textContent || "";
    if (node?.nodeType !== Node.ELEMENT_NODE || node.matches('script,style,select,textarea,[hidden],[aria-hidden="true"]')) return "";
    if (node.localName === "img") return node.getAttribute("alt") || "";
    const children = Array.from(node.childNodes || []).map(child => labelText(child, field)).join("");
    const shadow = node.shadowRoot?.mode === "open" ? Array.from(node.shadowRoot.childNodes).map(child => labelText(child, field)).join("") : "";
    return children + shadow;
  }
  function name(el, type) {
    const labelled = (el.getAttribute("aria-labelledby") || "").trim().split(/\s+/).slice(0, 8)
      .map(id => document.getElementById(id)?.textContent || "").join(" ").trim();
    const label = el.labels?.[0];
    return (labelled || el.getAttribute("aria-label") || (label && labelText(label, el)) ||
      (["input", "select", "file", "scroll_region"].includes(type) && !el.isContentEditable ? "" : el.innerText) ||
      (["button", "link"].includes(type) ? labelText(el, null) : "") ||
      el.getAttribute("placeholder") || el.getAttribute("title") ||
      (el.matches("input[type=submit],input[type=button]") ? el.value : "") || el.name ||
      (type === "scroll_region" ? el.id || el.getAttribute("role") : "") || "").replace(/\s+/g, " ").trim();
  }
  const includes = (value, term) => String(value || "").toLowerCase().includes(term.toLowerCase());
  function rowName(el) {
    const row = el.closest?.('tr,[role="row"]');
    return row?.querySelector(':scope > th[scope="row"],:scope > [role="rowheader"],:scope > th:first-child:not([scope])')
      ?.innerText?.replace(/\s+/g, " ").trim() || "";
  }
  function stableIdentity(el, type) {
    const ownKeys = ["data-record-id", "data-row-key", "data-key", "data-id", "data-testid", "data-automation-id", "id", "name"];
    const row = el.closest?.('tr,[role="row"]');
    const rowKeys = ["data-record-id", "data-row-key", "data-key", "data-id"];
    const own = ownKeys.map(key => [key, el.getAttribute(key)]).filter(([, value]) => value);
    const rowKey = rowKeys.map(key => [key, row?.getAttribute(key)]).find(([, value]) => value)?.[1] || "";
    const header = rowName(el);
    const strong = Boolean(own.length || rowKey);
    return {
      strong,
      own: own.slice(0, 4),
      row_key: rowKey,
      row_header: header.slice(0, 160),
      tag: el.localName,
      type,
    };
  }
  function sameIdentity(saved, current, savedLabel, currentLabel, savedHref, currentHref, savedContext, currentContext) {
    const a = saved.identity;
    const b = current;
    if (a.strong) {
      if (!b.strong) return false;
      return JSON.stringify(a.own) === JSON.stringify(b.own) && a.row_key === b.row_key &&
        (a.row_key || a.row_header === b.row_header) && a.tag === b.tag && a.type === b.type;
    }
    if (a.row_header) {
      return a.row_header === b.row_header && a.tag === b.tag && a.type === b.type &&
        savedHref === currentHref &&
        (savedLabel === currentLabel || (a.own.length && JSON.stringify(a.own) === JSON.stringify(b.own)));
    }
    return savedLabel === currentLabel && savedHref === currentHref && savedContext === currentContext &&
      a.tag === b.tag && a.type === b.type;
  }

  let roots;
  function contentRoots() {
    if (roots) return roots;
    roots = [document.body];
    if (scope === "main" && modal) roots = [modal];
    else if (scope === "main") {
      let regions = [];
      for (const landmark of ['main,[role="main"]', 'article']) {
        const candidates = deepQuery(document, landmark).filter(visible);
        if (candidates.length === 1) { roots = candidates; break; }
        if (op === "snapshot" && !regions.length && candidates.length > 1)
          regions = candidates.filter(el => !el.parentElement?.closest(landmark));
      }
      if (roots[0] === document.body && regions.length) {
        roots = regions;
        result.scope_used = "regions";
        result.region_count = regions.length;
        return roots;
      }
    }
    const [root] = roots;
    result.scope_used = root === document.body ? "page" : root === modal ? "dialog" :
      root.matches?.('main,[role="main"]') ? "main" : "article";
    return roots;
  }
  function* controlNodes() {
    for (const root of contentRoots()) {
      if (kind === "scroll_region") {
        if (root instanceof Element) yield root;
        yield* deepElements(root);
      } else {
        yield* deepQuery(root, selector);
      }
    }
  }
  function* controls(includeUnavailable = false) {
    const regions = kind === "scroll_region";
    for (const el of controlNodes()) {
      const type = regions ? (isScrollRegion(el) ? kind : null) : controlType(el);
      if (!type || (kind !== "all" && type !== kind) || !visible(el)) continue;
      if (!includeUnavailable && (unavailable(el) || (modal && !modal.contains(el))) ) continue;
      const label = name(el, type);
      const context = rowName(el);
      if (query && !includes(label, query) && !includes(context, query)) continue;
      yield { el, type, label, context };
    }
  }
  function pageText() {
    const parts = [];
    for (const root of contentRoots()) {
      if (root.innerText) parts.push(root.innerText);
      for (const host of deepElements(root)) {
        if (host.shadowRoot?.mode === "open" && host.shadowRoot.innerText) parts.push(host.shadowRoot.innerText);
      }
    }
    return parts.join("\n\n").replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n")
      .replace(/\n(?:[ \t]*\n)+/g, "\n\n").trim();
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
  let snapshot = globalThis.tiancePageSnapshot;
  const snapshotToken = [frameId, loaderId, expectedUrl, String(navigationId)].join("|");
  if (!snapshot || snapshot.token !== snapshotToken) {
    const prefix = Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(36)).join("-");
    snapshot = globalThis.tiancePageSnapshot = {
      prefix: frameId + ":" + prefix,
      serial: 0,
      token: snapshotToken,
      refs: new Map(),
      ids: new WeakMap(),
    };
  }

  if (op === "check") {
    let matched = false;
    switch (step.condition) {
      case "text_present": matched = includes(pageText(), query); break;
      case "control_present":
      case "control_absent": matched = controls(true).next().done === (step.condition === "control_absent"); break;
      case "url_contains": matched = location.href.includes(query); break;
      case "url_changed":
        if (query.length === 512 && location.href.startsWith(query))
          return invalid("网址前缀不足以判断变化，请使用此前结果的 url_key。");
        matched = /^url:sha256:[a-f0-9]{64}$/.test(query) ? urlKey !== query : location.href !== query;
        break;
      case "value_equals":
      case "value_changed":
      case "attribute_equals":
      case "row_count_changed": {
        const saved = snapshot.refs.get(step.ref);
        const el = saved?.el.deref();
        if (!el?.isConnected || !visible(el)) return fail("STALE_REFERENCE", "等待目标控件已失效，请重新查找。");
        if (step.condition === "value_equals") matched = readValue(el) === String(step.expected_value ?? "");
        if (step.condition === "value_changed") matched = readValue(el) !== String(step.baseline_value ?? "");
        if (step.condition === "attribute_equals") matched = el.getAttribute(step.attribute) === String(step.expected_value ?? "");
        if (step.condition === "row_count_changed") {
          const row = el.closest?.('tr,[role="row"]');
          const table = row?.closest('table,[role="table"],[role="grid"],[role="treegrid"]');
          const count = table ? deepQuery(table, 'tr,[role="row"]').length : 0;
          result.row_count = count;
          matched = count !== Number(step.baseline_count);
        }
        break;
      }
      case "dom_stable": {
        const stableMs = Number.isInteger(step.stable_ms) ? Math.max(100, Math.min(10000, step.stable_ms)) : 500;
        let observerState = globalThis.tiancePageDomStability;
        if (!observerState || observerState.document !== document) {
          observerState = { document, lastMutation: performance.now(), observer: null };
          observerState.observer = new MutationObserver(() => { observerState.lastMutation = performance.now(); });
          observerState.observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
          globalThis.tiancePageDomStability = observerState;
        }
        result.stable_for_ms = Math.max(0, Math.round(performance.now() - observerState.lastMutation));
        matched = result.stable_for_ms >= stableMs;
        break;
      }
      default: return invalid("未知等待条件。");
    }
    return matched ? { ...result, matched: true } : fail("CONDITION_PENDING", "尚未观察到指定条件。", result);
  }

  function remember(el, label, type, context) {
    const previous = snapshot.ids.get(el);
    const identity = stableIdentity(el, type);
    const saved = snapshot.refs.get(previous);
    if (saved && sameIdentity(saved, identity, saved.label, label, saved.href, el.href || "", saved.context, context)) {
      saved.label = label;
      saved.href = el.href || "";
      saved.context = context;
      saved.identity = identity;
      return previous;
    }
    const ref = snapshot.prefix + ":" + (++snapshot.serial).toString(36);
    if (snapshot.refs.size >= 2048) snapshot.refs.delete(snapshot.refs.keys().next().value);
    snapshot.refs.set(ref, { el: new WeakRef(el), label, type, href: el.href || "", context, identity });
    snapshot.ids.set(el, ref);
    return ref;
  }
  if (op === "inspect" || op === "snapshot") {
    const elements = [];
    const tables = new WeakMap();
    let folded = false;
    let next = null;
    let index = 0;
    for (const { el, type, label, context } of controls()) {
      if (index++ < offset) continue;
      const row = op === "snapshot" && type === "button" && context && label ? el.closest('tr,[role="row"]') : null;
      const table = row?.closest('table,[role="table"],[role="grid"],[role="treegrid"]');
      let samples;
      if (table) {
        samples = tables.get(table);
        if (!samples) { samples = new Map(); tables.set(table, samples); }
        const sample = samples.get(label);
        if (sample && sample.row !== row) {
          sample.item.more_rows = true;
          folded = true;
          continue;
        }
      }
      if (elements.length === limit) { next = index - 1; break; }
      const actions = type === "select" ? ["options", "fill"] : type === "input" ? ["fill", "press"] :
        type === "file" ? ["upload"] : type === "scroll_region" ? ["scroll"] :
        ["checkbox", "radio"].includes(type) ? ["click", "set_checked"] : ["click", "hover"];
      const item = {
        ref: remember(el, label, type, context),
        frame_id: frameId,
        tag: el.localName,
        kind: type,
        name: label.slice(0, 120),
        actions,
      };
      if (label.length > 120) item.name_truncated = true;
      if (context) item.row = context.slice(0, 120);
      if (context.length > 120) item.row_truncated = true;
      if (el instanceof HTMLAnchorElement) {
        item.href = el.href.slice(0, 200);
        if (el.href.length > 200) item.href_truncated = true;
      }
      if (type === "select") {
        item.option_count = el.options.length;
        const selected = el.selectedOptions[0];
        if (selected) item.selected_label = selected.label.slice(0, 120);
      }
      if (["checkbox", "radio"].includes(type)) item.checked = el.checked;
      if (type === "input" && el.type !== "password") {
        const value = readValue(el);
        item.value_preview = value.slice(0, 120);
        item.value_length = value.length;
      }
      if (type === "file") {
        item.multiple = Boolean(el.multiple);
        item.accept = String(el.accept || "").slice(0, 200);
      }
      if (type === "scroll_region") item.viewport_height = el.clientHeight;
      elements.push(item);
      if (samples && !samples.has(label)) samples.set(label, { row, item });
    }
    if (op === "inspect") return { ...result, elements, next_offset: next };
    const text = pageText();
    const expandPage = result.scope_used === "regions";
    return {
      ...result,
      text: text.slice(0, step.text_limit),
      length: text.length,
      elements,
      next_text_offset: expandPage || text.length > step.text_limit ? (expandPage ? 0 : step.text_limit) : null,
      next_control_offset: expandPage || folded ? 0 : next,
    };
  }

  let el;
  let type;
  let resolved;
  if (op !== "scroll" || step.ref !== undefined) {
    const saved = snapshot.refs.get(step.ref);
    el = saved?.el.deref();
    if (!el?.isConnected || !visible(el) || unavailable(el))
      return fail("STALE_REFERENCE", "控件引用已失效，请重新查找。");
    const currentType = saved.type === "scroll_region"
      ? (isScrollRegion(el) ? "scroll_region" : null) : controlType(el);
    const currentLabel = name(el, saved.type);
    const currentContext = rowName(el);
    const currentHref = el.href || "";
    const identity = stableIdentity(el, currentType);
    if (currentType !== saved.type ||
        !sameIdentity(saved, identity, saved.label, currentLabel, saved.href, currentHref, saved.context, currentContext))
      return fail("STALE_REFERENCE", "控件的业务身份或类型已改变，请重新查找。");
    if (modal && !modal.contains(el)) return fail("MODAL_ACTIVE", "请先处理网页中的模态窗口。");
    type = currentType;
    resolved = { label: currentLabel, href: currentHref, context: currentContext,
      changed: currentLabel !== saved.label || currentHref !== saved.href || currentContext !== saved.context };
  }

  if (op === "scroll") {
    if (!Number.isInteger(step.pixels) || step.pixels === 0 || Math.abs(step.pixels) > 10000)
      return invalid("pixels 须为非零整数，绝对值最多 10000。");
    if (el && type !== "scroll_region") return fail("UNSUPPORTED_CONTROL", "请选择可滚动区域。");
    if (modal && !el) return fail("MODAL_ACTIVE", "请指定模态窗口中的滚动区域。");
    const target = el || document.scrollingElement;
    const before = target.scrollTop;
    target.scrollBy({ top: step.pixels, behavior: "instant" });
    return { ...result, scroll_y: target.scrollTop, moved: target.scrollTop - before,
      at_top: target.scrollTop <= 1, at_bottom: target.scrollHeight - target.clientHeight - target.scrollTop <= 1,
      target_changed: Boolean(resolved?.changed) };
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
  if (op === "click" || op === "download") {
    if (!["button", "link", "checkbox", "radio"].includes(type)) return fail("UNSUPPORTED_CONTROL", "控件不支持此动作。");
    if (el.matches(":disabled") || el.closest('[aria-disabled="true"]')) return fail("CONTROL_DISABLED", "目标控件当前不可用。");
    el.click();
    return { ...result, clicked: true, download_requested: op === "download", target_changed: Boolean(resolved?.changed) };
  }
  if (op === "fill") {
    if (!["input", "select"].includes(type)) return fail("UNSUPPORTED_CONTROL", "控件不支持填写。");
    if (typeof step.text !== "string" || step.text.length > 16000) return invalid("填写文本过长或类型错误。");
    if (type === "select" && !Array.from(el.options).some(o => o.value === step.text && !o.matches(":disabled")))
      return invalid("下拉框没有这个可选值。");
    if (!document.hidden) el.focus();
    if (el.isContentEditable) {
      let inserted = false;
      try {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        selection.removeAllRanges();
        selection.addRange(range);
        inserted = document.execCommand("insertText", false, step.text);
      } catch {}
      if (!inserted) {
        el.textContent = step.text;
        try {
          el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: step.text }));
        } catch {
          el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        }
      }
    } else {
      const prototype = type === "select" ? HTMLSelectElement.prototype :
        el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      if (!setter) return fail("FILL_UNSUPPORTED", "浏览器未提供原生 value setter。");
      setter.call(el, step.text);
      try {
        el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: step.text }));
      } catch {
        el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      }
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
    const actual = readValue(el);
    return { ...result, filled: actual === step.text, value_matches: actual === step.text,
      value_length: actual.length, value_preview: actual.slice(0, 120), target_changed: Boolean(resolved?.changed) };
  }
  if (op === "set_checked") {
    if (!["checkbox", "radio"].includes(type)) return fail("UNSUPPORTED_CONTROL", "目标不是复选框或单选框。");
    if (typeof step.checked !== "boolean") return invalid("checked 必须是布尔值。");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked")?.set;
    if (!setter) return fail("CHECK_UNSUPPORTED", "浏览器未提供原生 checked setter。");
    setter.call(el, step.checked);
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ...result, checked: el.checked, changed: el.checked === step.checked, target_changed: Boolean(resolved?.changed) };
  }
  if (op === "hover") {
    if (!el) return fail("INVALID_REFERENCE", "hover 需要控件引用。");
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    return { ...result, hovered_target: true,
      point: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      target_changed: Boolean(resolved?.changed) };
  }
  if (op === "press") {
    if (!el) return fail("INVALID_REFERENCE", "press 需要控件引用。");
    if (!document.hidden) el.focus();
    return { ...result, focused: document.activeElement === el, target_changed: Boolean(resolved?.changed) };
  }
  if (op === "upload" || op === "upload_status") {
    if (type !== "file" || !(el instanceof HTMLInputElement)) return fail("UNSUPPORTED_CONTROL", "目标不是文件输入框。");
    if (op === "upload_status") {
      const files = Array.from(el.files || []).map(file => file.name.slice(0, 240));
      return { ...result, file_count: files.length, file_names: files };
    }
    return { ...result, upload_ready: true, multiple: Boolean(el.multiple), accept: String(el.accept || "") };
  }
  return fail("UNSUPPORTED_OPERATION", "未知网页动作。");
}
