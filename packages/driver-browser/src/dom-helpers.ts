/**
 * Fixed, hardcoded, parameterized internal DOM helper scripts executed by
 * ChromeDevtoolsMcpUpstream via chrome-devtools-mcp `evaluate_script`.
 *
 * SECURITY INVARIANT:
 * These builders NEVER evaluate arbitrary caller-supplied JavaScript. Every
 * dynamic input (`selector`, `value`, `mode`, `action`, `checked`, `marker`)
 * is serialized strictly via `JSON.stringify` as a data literal inside a fixed
 * helper function body. User-facing `act eval` remains separately gated by
 * `assertActSecurity` (`allowEval`, denied by default on relay/MCP).
 */

const FIND_ELEMENT_SNIPPET = `
  const isVisibleElement = (el) => {
    if (!el || !el.isConnected) return false;
    const style = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
    if (style && (style.display === "none" || style.visibility === "hidden")) return false;
    const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    return !!(rect && rect.width > 0 && rect.height > 0);
  };
  const findBySelector = (sel) => {
    let list;
    try {
      list = document.querySelectorAll(sel);
    } catch (err) {
      return {
        invalidSelector: true,
        message: err && typeof err.message === "string" ? err.message : String(err)
      };
    }
    if (!list || list.length === 0) return { el: null };
    for (let i = 0; i < list.length; i += 1) {
      if (isVisibleElement(list[i])) return { el: list[i] };
    }
    return { el: list[0] };
  };
`;

const SCROLL_AND_CENTER_SNIPPET = `
  const scrollAndCenter = (el) => {
    if (typeof el.scrollIntoView === "function") {
      try {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch {
        el.scrollIntoView(true);
      }
    }
    const rect = typeof el.getBoundingClientRect === "function"
      ? el.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0 };
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const vw = window.innerWidth || (document.documentElement ? document.documentElement.clientWidth : 0) || 0;
    const vh = window.innerHeight || (document.documentElement ? document.documentElement.clientHeight : 0) || 0;
    const inViewport = rect.width > 0 && rect.height > 0 && x >= 0 && y >= 0 && (vw === 0 || x <= vw) && (vh === 0 || y <= vh);
    return { x, y, width: Math.round(rect.width), height: Math.round(rect.height), inViewport };
  };
`;

export function buildSelectorLocateScript(selector: string): string {
  return `() => {
  const selector = ${JSON.stringify(selector)};
  ${FIND_ELEMENT_SNIPPET}
  ${SCROLL_AND_CENTER_SNIPPET}
  const found = findBySelector(selector);
  if (found.invalidSelector) return { ok: false, reason: "invalid_selector", message: found.message };
  if (!found.el) return { ok: false, reason: "not_found" };
  const box = scrollAndCenter(found.el);
  return {
    ok: true,
    x: box.x,
    y: box.y,
    inViewport: box.inViewport,
    tagName: found.el.tagName || ""
  };
}`;
}

export function buildSelectorPointerActionScript(
  selector: string,
  action: "click" | "dblclick" | "hover" | "focus"
): string {
  return `() => {
  const selector = ${JSON.stringify(selector)};
  const action = ${JSON.stringify(action)};
  ${FIND_ELEMENT_SNIPPET}
  ${SCROLL_AND_CENTER_SNIPPET}
  const found = findBySelector(selector);
  if (found.invalidSelector) return { ok: false, reason: "invalid_selector", message: found.message };
  if (!found.el) return { ok: false, reason: "not_found" };
  const el = found.el;
  const box = scrollAndCenter(el);
  const commonInit = { bubbles: true, cancelable: true, composed: true, clientX: box.x, clientY: box.y };
  const dispatchPointer = (type) => {
    if (typeof PointerEvent === "function") {
      try { el.dispatchEvent(new PointerEvent(type, { ...commonInit, pointerType: "mouse", isPrimary: true })); } catch {}
    }
  };
  const dispatchMouse = (type, detail = 1) => {
    if (typeof MouseEvent === "function") {
      try { el.dispatchEvent(new MouseEvent(type, { ...commonInit, button: 0, buttons: type.includes("down") ? 1 : 0, detail })); } catch {}
    }
  };
  if (action === "focus") {
    if (typeof el.focus === "function") {
      try { el.focus({ preventScroll: true }); } catch { el.focus(); }
    }
    return { ok: true, action, x: box.x, y: box.y, tagName: el.tagName || "" };
  }
  if (action === "hover") {
    dispatchPointer("pointerover");
    dispatchPointer("pointerenter");
    dispatchMouse("mouseover", 0);
    dispatchMouse("mouseenter", 0);
    dispatchMouse("mousemove", 0);
    return { ok: true, action, x: box.x, y: box.y, tagName: el.tagName || "" };
  }
  const performClick = (detail) => {
    dispatchPointer("pointerdown");
    dispatchMouse("mousedown", detail);
    if (typeof el.focus === "function") {
      try { el.focus({ preventScroll: true }); } catch {}
    }
    dispatchPointer("pointerup");
    dispatchMouse("mouseup", detail);
    if (typeof el.click === "function") {
      el.click();
    } else {
      dispatchMouse("click", detail);
    }
  };
  performClick(1);
  if (action === "dblclick") {
    performClick(2);
    dispatchMouse("dblclick", 2);
  }
  return { ok: true, action, x: box.x, y: box.y, tagName: el.tagName || "" };
}`;
}

export function buildElementFocusScript(): string {
  return `(el) => {
  if (!el) return { ok: false, reason: "not_found" };
  ${SCROLL_AND_CENTER_SNIPPET}
  const box = scrollAndCenter(el);
  if (typeof el.focus === "function") {
    try { el.focus({ preventScroll: true }); } catch { el.focus(); }
  }
  return { ok: true, action: "focus", x: box.x, y: box.y, tagName: el.tagName || "" };
}`;
}

export function buildDomFillScript(
  selector: string | null,
  value: string,
  mode: "fill" | "type"
): string {
  const header = selector === null
    ? `(rootEl) => {\n  const el = rootEl;\n  if (!el) return { ok: false, reason: "not_found" };`
    : `() => {\n  const selector = ${JSON.stringify(selector)};\n  ${FIND_ELEMENT_SNIPPET}\n  const found = findBySelector(selector);\n  if (found.invalidSelector) return { ok: false, reason: "invalid_selector", message: found.message };\n  if (!found.el) return { ok: false, reason: "not_found" };\n  const el = found.el;`;

  return `${header}
  const value = ${JSON.stringify(value)};
  const mode = ${JSON.stringify(mode)};
  ${SCROLL_AND_CENTER_SNIPPET}
  const isContentEditableEl = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (node.isContentEditable === true) return true;
    const attr = typeof node.getAttribute === "function" ? node.getAttribute("contenteditable") : null;
    if (attr === "" || attr === "true" || attr === "plaintext-only") return true;
    return false;
  };
  const isTextInputEl = (node) => {
    if (!node || node.nodeType !== 1) return false;
    const tag = (node.tagName || "").toUpperCase();
    if (tag === "TEXTAREA") return true;
    if (tag === "INPUT") {
      const t = (node.type || "text").toLowerCase();
      return !["hidden", "file", "checkbox", "radio", "submit", "button", "reset", "image"].includes(t);
    }
    return false;
  };
  let target = el;
  if (!isTextInputEl(target) && !isContentEditableEl(target) && typeof target.querySelector === "function") {
    const child =
      target.querySelector('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]') ||
      target.querySelector('textarea, input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"])');
    if (child) target = child;
  }
  const isInput = isTextInputEl(target);
  const isEditable = isContentEditableEl(target);
  if (!isInput && !isEditable) {
    return { ok: false, reason: "not_editable", tagName: target.tagName || "" };
  }
  scrollAndCenter(target);
  if (typeof target.focus === "function") {
    try { target.focus({ preventScroll: true }); } catch { target.focus(); }
  }
  const emitInput = (inputType, data) => {
    try {
      if (typeof InputEvent === "function") {
        target.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType, data }));
        return;
      }
    } catch {}
    target.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  };
  const emitChange = () => {
    target.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  };

  if (isInput) {
    const nextValue = mode === "type" ? String(target.value || "") + value : value;
    const proto = (target.tagName || "").toUpperCase() === "TEXTAREA"
      ? (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : null)
      : (typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : null);
    const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(target, nextValue);
    } else {
      target.value = nextValue;
    }
    emitInput("insertText", value);
    emitChange();
    const actual = String(target.value || "");
    return {
      ok: true,
      kind: "input",
      verified: actual === nextValue,
      length: actual.length,
      tagName: target.tagName || ""
    };
  }

  // ContentEditable rich-text editor path (background-tab safe, zero OS clipboard usage).
  const normalizeText = (raw) => String(raw || "").replace(/\\r\\n?/g, "\\n");
  const readEditableText = () => {
    const inner = typeof target.innerText === "string" ? target.innerText : null;
    const content = typeof target.textContent === "string" ? target.textContent : "";
    return normalizeText(inner !== null && inner.length > 0 ? inner : content);
  };
  const beforeText = readEditableText();
  const normalizedValue = normalizeText(value);
  const expectedLines = normalizedValue.split("\\n").map((line) => line.trim()).filter((line) => line.length > 0);
  const textReflectsExpected = (actualText) => {
    if (mode === "fill" && normalizedValue === "") return actualText.trim() === "";
    if (expectedLines.length === 0) return actualText.includes(normalizedValue);
    return expectedLines.every((line) => actualText.includes(line));
  };

  try {
    const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (sel && typeof document.createRange === "function") {
      const range = document.createRange();
      range.selectNodeContents(target);
      if (mode === "type") range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  } catch {}

  try {
    if (typeof InputEvent === "function") {
      target.dispatchEvent(new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        composed: true,
        inputType: mode === "fill" ? "insertReplacementText" : "insertText",
        data: value
      }));
    }
  } catch {}

  let execOk = false;
  if (typeof document.execCommand === "function") {
    try {
      if (mode === "fill" && normalizedValue === "") {
        execOk = document.execCommand("delete", false);
      } else {
        execOk = document.execCommand("insertText", false, normalizedValue);
      }
    } catch {
      execOk = false;
    }
  }

  let afterExec = readEditableText();
  let usedFallback = false;
  const needsFallback =
    !execOk ||
    !textReflectsExpected(afterExec) ||
    (mode === "type" && normalizedValue.length > 0 && afterExec === beforeText);

  if (needsFallback) {
    usedFallback = true;
    const lines = normalizedValue.split("\\n");
    if (mode === "fill") {
      while (target.firstChild) target.removeChild(target.firstChild);
      if (normalizedValue !== "") {
        if (lines.length === 1) {
          target.appendChild(document.createTextNode(lines[0]));
        } else {
          for (let i = 0; i < lines.length; i += 1) {
            const p = document.createElement("p");
            if (lines[i] === "") p.appendChild(document.createElement("br"));
            else p.appendChild(document.createTextNode(lines[i]));
            target.appendChild(p);
          }
        }
      }
    } else if (normalizedValue !== "") {
      for (let i = 0; i < lines.length; i += 1) {
        if (i > 0) target.appendChild(document.createElement("br"));
        if (lines[i] !== "") target.appendChild(document.createTextNode(lines[i]));
      }
    }
    afterExec = readEditableText();
  }

  emitInput("insertText", value);
  emitChange();
  const finalText = readEditableText();
  return {
    ok: true,
    kind: "contenteditable",
    verified: textReflectsExpected(finalText),
    usedFallback,
    length: finalText.length,
    tagName: target.tagName || ""
  };
}`;
}

export function buildDomSelectScript(selector: string | null, value: string): string {
  const header = selector === null
    ? `(rootEl) => {\n  const el = rootEl;\n  if (!el) return { ok: false, reason: "not_found" };`
    : `() => {\n  const selector = ${JSON.stringify(selector)};\n  ${FIND_ELEMENT_SNIPPET}\n  const found = findBySelector(selector);\n  if (found.invalidSelector) return { ok: false, reason: "invalid_selector", message: found.message };\n  if (!found.el) return { ok: false, reason: "not_found" };\n  const el = found.el;`;

  return `${header}
  const desired = ${JSON.stringify(value)};
  ${SCROLL_AND_CENTER_SNIPPET}
  scrollAndCenter(el);
  const tag = (el.tagName || "").toUpperCase();
  const emitEvents = (target) => {
    target.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    target.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  };
  if (tag === "OPTION") {
    const parentSelect = typeof el.closest === "function" ? el.closest("select") : null;
    if (parentSelect) {
      el.selected = true;
      parentSelect.value = el.value;
      emitEvents(parentSelect);
      return { ok: true, kind: "native_option", value: el.value, label: (el.textContent || "").trim() };
    }
  }
  const selectEl = tag === "SELECT" ? el : (typeof el.querySelector === "function" ? el.querySelector("select") : null);
  if (selectEl) {
    const options = Array.from(selectEl.options || []);
    const wanted = desired.trim();
    const wantedLower = wanted.toLowerCase();
    const matched =
      options.find((opt) => opt.value === desired || (opt.textContent || "").trim() === wanted) ||
      options.find((opt) => opt.value.toLowerCase() === wantedLower || (opt.textContent || "").trim().toLowerCase() === wantedLower);
    if (!matched) {
      return { ok: false, reason: "option_not_found", desired };
    }
    selectEl.value = matched.value;
    matched.selected = true;
    emitEvents(selectEl);
    return { ok: true, kind: "native_select", value: matched.value, label: (matched.textContent || "").trim() };
  }
  if (desired.trim() !== "" && typeof el.querySelectorAll === "function") {
    const wanted = desired.trim();
    const wantedLower = wanted.toLowerCase();
    const items = Array.from(el.querySelectorAll('[role="option"], option, li, .el-select-dropdown__item, .ant-select-item-option'));
    const match =
      items.find((item) => (item.textContent || "").trim() === wanted) ||
      items.find((item) => (item.textContent || "").trim().toLowerCase() === wantedLower);
    if (match) {
      scrollAndCenter(match);
      if (typeof match.click === "function") match.click();
      return { ok: true, kind: "custom_option", label: (match.textContent || "").trim() };
    }
  }
  if (typeof el.click === "function") el.click();
  return { ok: true, kind: "custom_click", tagName: el.tagName || "" };
}`;
}

export function buildDomToggleScript(selector: string | null, desired: boolean): string {
  const header = selector === null
    ? `(rootEl) => {\n  const el = rootEl;\n  if (!el) return { ok: false, reason: "not_found" };`
    : `() => {\n  const selector = ${JSON.stringify(selector)};\n  ${FIND_ELEMENT_SNIPPET}\n  const found = findBySelector(selector);\n  if (found.invalidSelector) return { ok: false, reason: "invalid_selector", message: found.message };\n  if (!found.el) return { ok: false, reason: "not_found" };\n  const el = found.el;`;

  return `${header}
  const desired = ${JSON.stringify(desired)};
  ${SCROLL_AND_CENTER_SNIPPET}
  scrollAndCenter(el);
  const tag = (el.tagName || "").toUpperCase();
  const input =
    tag === "INPUT" && (el.type === "checkbox" || el.type === "radio")
      ? el
      : (typeof el.querySelector === "function" ? el.querySelector('input[type="checkbox"], input[type="radio"]') : null);
  const readChecked = () => {
    if (input) return Boolean(input.checked);
    const aria = typeof el.getAttribute === "function" ? el.getAttribute("aria-checked") : null;
    if (aria === "true") return true;
    if (aria === "false") return false;
    const cls = typeof el.className === "string" ? el.className : "";
    return /(?:^|\\s)(?:is-checked|checked|ant-checkbox-checked|ant-switch-checked)(?:\\s|$)/.test(cls);
  };
  const before = readChecked();
  if (before === desired) {
    return { ok: true, changed: false, checked: before, tagName: el.tagName || "" };
  }
  if (typeof el.click === "function") {
    el.click();
  } else if (input && typeof input.click === "function") {
    input.click();
  }
  let after = readChecked();
  if (input && after !== desired) {
    input.checked = desired;
    input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    after = Boolean(input.checked);
  }
  return { ok: true, changed: before !== after || before !== desired, checked: after, tagName: el.tagName || "" };
}`;
}

export function buildPrepareUploadScript(selector: string | null, marker: string): string {
  const resolveSnippet = selector === null
    ? `(rootEl) => {
  if (!rootEl) return { ok: false, reason: "not_found" };
  const findFileInput = (start) => {
    if (start.tagName && start.tagName.toUpperCase() === "INPUT" && String(start.type || "").toLowerCase() === "file") {
      return start;
    }
    if (typeof start.querySelector === "function") {
      const direct = start.querySelector('input[type="file"]');
      if (direct) return direct;
    }
    const container = typeof start.closest === "function"
      ? start.closest('.el-upload, .ant-upload, [class*="upload"], label, form')
      : null;
    if (container && typeof container.querySelector === "function") {
      const inContainer = container.querySelector('input[type="file"]');
      if (inContainer) return inContainer;
    }
    let parent = start.parentElement;
    for (let depth = 0; depth < 3 && parent; depth += 1) {
      if (typeof parent.querySelector === "function") {
        const nearby = parent.querySelector('input[type="file"]');
        if (nearby) return nearby;
      }
      parent = parent.parentElement;
    }
    return null;
  };
  const el = findFileInput(rootEl);
  if (!el) return { ok: false, reason: "no_file_input" };`
    : `() => {
  const selector = ${JSON.stringify(selector)};
  ${FIND_ELEMENT_SNIPPET}
  const found = findBySelector(selector);
  if (found.invalidSelector) return { ok: false, reason: "invalid_selector", message: found.message };
  if (!found.el) return { ok: false, reason: "not_found" };
  let el = found.el;
  const isDirectFile = el.tagName && el.tagName.toUpperCase() === "INPUT" && String(el.type || "").toLowerCase() === "file";
  if (!isDirectFile && typeof el.querySelector === "function") {
    const nested = el.querySelector('input[type="file"]');
    if (nested) el = nested;
  }`;

  return `${resolveSnippet}
  const marker = ${JSON.stringify(marker)};
  const orig = {
    style: el.getAttribute("style"),
    hidden: el.hasAttribute("hidden"),
    ariaLabel: el.getAttribute("aria-label"),
    tabIndex: el.getAttribute("tabindex")
  };
  el.setAttribute("data-any-use-upload-id", marker);
  el.setAttribute("data-any-use-upload-orig", JSON.stringify(orig));
  const computed = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
  const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
  const wasHidden =
    el.hasAttribute("hidden") ||
    (computed !== null && (computed.display === "none" || computed.visibility === "hidden" || computed.opacity === "0")) ||
    !rect ||
    rect.width <= 0 ||
    rect.height <= 0;
  if (wasHidden) {
    el.removeAttribute("hidden");
    el.style.setProperty("display", "block", "important");
    el.style.setProperty("visibility", "visible", "important");
    el.style.setProperty("position", "fixed", "important");
    el.style.setProperty("left", "-9999px", "important");
    el.style.setProperty("top", "0", "important");
    el.style.setProperty("width", "1px", "important");
    el.style.setProperty("height", "1px", "important");
    el.style.setProperty("opacity", "0.01", "important");
    el.style.setProperty("pointer-events", "auto", "important");
  }
  el.setAttribute("aria-label", marker);
  const isFileInput = !!(el.tagName && el.tagName.toUpperCase() === "INPUT" && String(el.type || "").toLowerCase() === "file");
  return { ok: true, marker, isFileInput, wasHidden, tagName: el.tagName || "" };
}`;
}

export function buildRestoreUploadScript(marker: string): string {
  return `() => {
  const marker = ${JSON.stringify(marker)};
  const el = document.querySelector('[data-any-use-upload-id="' + marker + '"]');
  if (!el) return { ok: true, restored: false };
  let orig = null;
  try {
    const raw = el.getAttribute("data-any-use-upload-orig");
    if (raw) orig = JSON.parse(raw);
  } catch {}
  el.removeAttribute("data-any-use-upload-id");
  el.removeAttribute("data-any-use-upload-orig");
  if (orig) {
    if (orig.style === null || orig.style === undefined) el.removeAttribute("style");
    else el.setAttribute("style", orig.style);
    if (orig.hidden) el.setAttribute("hidden", "");
    else el.removeAttribute("hidden");
    if (orig.ariaLabel === null || orig.ariaLabel === undefined) el.removeAttribute("aria-label");
    else el.setAttribute("aria-label", orig.ariaLabel);
    if (orig.tabIndex === null || orig.tabIndex === undefined) el.removeAttribute("tabindex");
    else el.setAttribute("tabindex", orig.tabIndex);
  }
  return { ok: true, restored: true };
}`;
}
