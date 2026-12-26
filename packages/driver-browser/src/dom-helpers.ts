/**
 * Fixed, hardcoded, parameterized internal DOM helper scripts executed by
 * ChromeDevtoolsMcpUpstream via chrome-devtools-mcp `evaluate_script`.
 *
 * SECURITY INVARIANT:
 * These builders NEVER evaluate arbitrary caller-supplied JavaScript. Every
 * dynamic input (`selector`, `text`, `label`, `placeholder`, `near`, `value`,
 * `mode`, `action`, `checked`, `marker`, `maxNodes`) is serialized strictly via
 * `JSON.stringify` as a data literal inside a fixed helper function body.
 * User-facing `act eval` remains separately gated by `assertActSecurity`
 * (`allowEval`, denied by default on relay/MCP).
 */

export interface DomTargetLocator {
  selector?: string;
  text?: string;
  label?: string;
  placeholder?: string;
  near?: string;
}

export interface DomInteractiveCandidate {
  refId: string;
  role: string;
  name?: string;
  editable?: boolean;
  hidden?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
  tagName?: string;
}

export interface DomChallengeDetection {
  provider: string;
  signal: string;
  url?: string;
  title?: string;
}

export type DomActionHint =
  | "click"
  | "dblclick"
  | "hover"
  | "focus"
  | "fill"
  | "type"
  | "select"
  | "check"
  | "uncheck"
  | "upload";

function normalizeTargetLocator(target: string | DomTargetLocator): DomTargetLocator {
  if (typeof target === "string") return { selector: target };
  return {
    ...(typeof target.selector === "string" && target.selector.trim() !== "" ? { selector: target.selector.trim() } : {}),
    ...(typeof target.text === "string" && target.text.trim() !== "" ? { text: target.text.trim() } : {}),
    ...(typeof target.label === "string" && target.label.trim() !== "" ? { label: target.label.trim() } : {}),
    ...(typeof target.placeholder === "string" && target.placeholder.trim() !== "" ? { placeholder: target.placeholder.trim() } : {}),
    ...(typeof target.near === "string" && target.near.trim() !== "" ? { near: target.near.trim() } : {})
  };
}

const RESOLVE_TARGET_SNIPPET = `
  const normText = (raw) => String(raw || "").replace(/\\s+/g, " ").trim();
  const normLower = (raw) => normText(raw).toLowerCase();
  const stripLabelDecor = (raw) =>
    normLower(raw).replace(/^[\\*•·\\s]+/, "").replace(/[\\s:：*]+$/, "").trim();
  const getBox = (el) => {
    const r = el && typeof el.getBoundingClientRect === "function"
      ? el.getBoundingClientRect()
      : null;
    if (!r) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, cx: 0, cy: 0 };
    const right = typeof r.right === "number" ? r.right : r.left + r.width;
    const bottom = typeof r.bottom === "number" ? r.bottom : r.top + r.height;
    return {
      left: r.left,
      top: r.top,
      right,
      bottom,
      width: r.width,
      height: r.height,
      cx: r.left + r.width / 2,
      cy: r.top + r.height / 2
    };
  };
  const isVisibleElement = (el) => {
    if (!el || el.isConnected === false) return false;
    if (typeof el.hasAttribute === "function" && el.hasAttribute("hidden")) return false;
    const style = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
    if (style) {
      if (style.display === "none" || style.visibility === "hidden") return false;
      const op = parseFloat(style.opacity || "1");
      if (!Number.isNaN(op) && op <= 0) return false;
    }
    const rect = getBox(el);
    return rect.width > 0 && rect.height > 0;
  };
  const getParent = (el) => {
    if (!el) return null;
    if (el.parentElement) return el.parentElement;
    if (typeof el.getRootNode === "function") {
      const root = el.getRootNode();
      if (root && root.host) return root.host;
    }
    return null;
  };
  const getChildren = (node) => {
    if (!node) return [];
    if (node.children && typeof node.children.length === "number") return Array.from(node.children);
    if (node.childNodes && typeof node.childNodes.length === "number") {
      return Array.from(node.childNodes).filter((c) => c && c.nodeType === 1);
    }
    return [];
  };
  const collectAllElements = (maxVisit = 12000) => {
    const root = document.body || document.documentElement;
    if (!root) return [];
    const out = [];
    const stack = [root];
    while (stack.length > 0 && out.length < maxVisit) {
      const cur = stack.pop();
      if (!cur || cur.nodeType !== 1) continue;
      out.push(cur);
      if (cur.shadowRoot) {
        const sKids = getChildren(cur.shadowRoot);
        for (let i = sKids.length - 1; i >= 0; i -= 1) stack.push(sKids[i]);
      }
      const kids = getChildren(cur);
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
    return out;
  };
  const queryAllDeep = (sel) => {
    let direct;
    try {
      direct = typeof document.querySelectorAll === "function" ? Array.from(document.querySelectorAll(sel)) : [];
    } catch (err) {
      return {
        invalidSelector: true,
        message: err && typeof err.message === "string" ? err.message : String(err)
      };
    }
    const seen = new Set(direct);
    const results = [...direct];
    const all = collectAllElements();
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (el && el.shadowRoot && typeof el.shadowRoot.querySelectorAll === "function") {
        try {
          const found = el.shadowRoot.querySelectorAll(sel);
          for (let j = 0; j < found.length; j += 1) {
            if (!seen.has(found[j])) {
              seen.add(found[j]);
              results.push(found[j]);
            }
          }
        } catch {}
      }
    }
    return { list: results };
  };
  const findBySelector = (sel) => {
    let list;
    try {
      list = typeof document.querySelectorAll === "function" ? Array.from(document.querySelectorAll(sel)) : [];
    } catch (err) {
      return {
        invalidSelector: true,
        message: err && typeof err.message === "string" ? err.message : String(err)
      };
    }
    if (list.length === 0) {
      const deep = queryAllDeep(sel);
      if (deep.invalidSelector) return deep;
      list = deep.list || [];
    }
    if (!list || list.length === 0) return { el: null };
    for (let i = 0; i < list.length; i += 1) {
      if (isVisibleElement(list[i])) return { el: list[i] };
    }
    return { el: list[0] };
  };
  const isContentEditableNode = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (node.isContentEditable === true) return true;
    const attr = typeof node.getAttribute === "function" ? node.getAttribute("contenteditable") : null;
    return attr === "" || attr === "true" || attr === "plaintext-only";
  };
  const isFileInputNode = (node) =>
    !!(node && (node.tagName || "").toUpperCase() === "INPUT" && String(node.type || "").toLowerCase() === "file");
  const isEditableControl = (node) => {
    if (!node || node.nodeType !== 1) return false;
    if (isContentEditableNode(node)) return true;
    const tag = (node.tagName || "").toUpperCase();
    if (tag === "TEXTAREA") return true;
    if (tag === "INPUT") {
      const t = String(node.type || "text").toLowerCase();
      return !["hidden", "file", "checkbox", "radio", "submit", "button", "reset", "image"].includes(t);
    }
    return false;
  };
  const isCheckboxLike = (node) => {
    if (!node || node.nodeType !== 1) return false;
    const tag = (node.tagName || "").toUpperCase();
    if (tag === "INPUT") {
      const t = String(node.type || "").toLowerCase();
      return t === "checkbox" || t === "radio";
    }
    const role = typeof node.getAttribute === "function" ? String(node.getAttribute("role") || "").toLowerCase() : "";
    if (role === "checkbox" || role === "radio" || role === "switch") return true;
    const cls = typeof node.className === "string" ? node.className.toLowerCase() : "";
    return /(?:^|[\\s_-])(checkbox|check-box|switch|radio)(?:$|[\\s_-])/.test(cls);
  };
  const INTERACTIVE_ROLE_SET = new Set([
    "button", "link", "textbox", "searchbox", "checkbox", "radio", "switch",
    "slider", "spinbutton", "combobox", "listbox", "option", "menuitem",
    "menuitemcheckbox", "menuitemradio", "tab", "treeitem"
  ]);
  const isInteractiveEl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "BUTTON" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "OPTION" || tag === "SUMMARY") {
      return true;
    }
    if (tag === "A" && typeof el.hasAttribute === "function" && el.hasAttribute("href")) return true;
    if (isContentEditableNode(el)) return true;
    const role = typeof el.getAttribute === "function" ? String(el.getAttribute("role") || "").trim().toLowerCase() : "";
    if (role !== "" && INTERACTIVE_ROLE_SET.has(role)) return true;
    if (typeof el.hasAttribute === "function" && el.hasAttribute("onclick")) return true;
    if (typeof el.hasAttribute === "function" && el.hasAttribute("tabindex")) {
      const ti = parseInt(el.getAttribute("tabindex") || "", 10);
      if (!Number.isNaN(ti) && ti >= 0) return true;
    }
    const style = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
    if (style && style.cursor === "pointer") {
      const parent = getParent(el);
      const pStyle = parent && typeof window.getComputedStyle === "function" ? window.getComputedStyle(parent) : null;
      if (!pStyle || pStyle.cursor !== "pointer") return true;
    }
    return false;
  };
  const elementText = (el) => {
    if (!el) return "";
    const inner = typeof el.innerText === "string" ? el.innerText : "";
    const content = typeof el.textContent === "string" ? el.textContent : "";
    return normText(inner.length > 0 ? inner : content);
  };
  const ariaLabelledText = (el) => {
    const ids = typeof el.getAttribute === "function" ? el.getAttribute("aria-labelledby") : null;
    if (!ids) return "";
    const root = typeof el.getRootNode === "function" ? el.getRootNode() : document;
    const parts = [];
    for (const id of ids.trim().split(/\\s+/)) {
      const refEl = (root && typeof root.getElementById === "function" ? root.getElementById(id) : null) ||
        (typeof document.getElementById === "function" ? document.getElementById(id) : null);
      if (refEl) {
        const t = elementText(refEl);
        if (t) parts.push(t);
      }
    }
    return normText(parts.join(" "));
  };
  const isDescendantOf = (child, ancestor) => {
    if (!child || !ancestor || child === ancestor) return false;
    let cur = getParent(child);
    while (cur) {
      if (cur === ancestor) return true;
      cur = getParent(cur);
    }
    return false;
  };
  const rectDist = (a, b) => {
    const dx = Math.max(0, a.left - b.right, b.left - a.right);
    const dy = Math.max(0, a.top - b.bottom, b.top - a.bottom);
    return Math.hypot(dx, dy);
  };
  const centerDist = (a, b) => Math.hypot(a.cx - b.cx, a.cy - b.cy);
  const promoteToClickable = (el) => {
    if (!el) return el;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON" || tag === "OPTION" || isContentEditableNode(el)) {
      return el;
    }
    const role = typeof el.getAttribute === "function" ? String(el.getAttribute("role") || "").trim().toLowerCase() : "";
    if (role !== "" && INTERACTIVE_ROLE_SET.has(role)) return el;
    let cur = el;
    for (let depth = 0; depth < 6 && cur; depth += 1) {
      const cTag = (cur.tagName || "").toUpperCase();
      if (cTag === "BODY" || cTag === "HTML") break;
      if (cTag === "BUTTON" || cTag === "OPTION" || (cTag === "A" && typeof cur.hasAttribute === "function" && cur.hasAttribute("href"))) {
        return cur;
      }
      const cRole = typeof cur.getAttribute === "function" ? String(cur.getAttribute("role") || "").trim().toLowerCase() : "";
      if (cRole !== "" && INTERACTIVE_ROLE_SET.has(cRole)) return cur;
      if (typeof cur.hasAttribute === "function" && (cur.hasAttribute("onclick") || (cur.hasAttribute("tabindex") && parseInt(cur.getAttribute("tabindex") || "", 10) >= 0))) {
        return cur;
      }
      const style = typeof window.getComputedStyle === "function" ? window.getComputedStyle(cur) : null;
      if (style && style.cursor === "pointer") {
        let topPtr = cur;
        let p = getParent(topPtr);
        let hops = 0;
        while (p && hops < 4) {
          const pTag = (p.tagName || "").toUpperCase();
          if (pTag === "BODY" || pTag === "HTML") break;
          const pStyle = typeof window.getComputedStyle === "function" ? window.getComputedStyle(p) : null;
          if (!pStyle || pStyle.cursor !== "pointer") break;
          topPtr = p;
          p = getParent(topPtr);
          hops += 1;
        }
        return topPtr;
      }
      cur = getParent(cur);
    }
    return el;
  };
  const findDeepestTextMatches = (all, needle, stripDecor = false) => {
    const target = stripDecor ? stripLabelDecor(needle) : normLower(needle);
    if (!target) return { exact: [], partial: [] };
    const exactAll = [];
    const partialAll = [];
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      const tag = (el.tagName || "").toUpperCase();
      if (tag === "HTML" || tag === "BODY" || tag === "HEAD" || tag === "SCRIPT" || tag === "STYLE") continue;
      if (!isVisibleElement(el)) continue;
      const rawText = elementText(el);
      const val = stripDecor ? stripLabelDecor(rawText) : normLower(rawText);
      const aria = typeof el.getAttribute === "function" ? el.getAttribute("aria-label") || "" : "";
      const ariaVal = stripDecor ? stripLabelDecor(aria) : normLower(aria);
      const inputVal = tag === "INPUT" && (el.type === "submit" || el.type === "button") ? normLower(el.value || "") : "";
      if (val === target || ariaVal === target || inputVal === target) {
        exactAll.push(el);
      } else if ((val && val.includes(target)) || (ariaVal && ariaVal.includes(target)) || (inputVal && inputVal.includes(target))) {
        partialAll.push(el);
      }
    }
    const keepDeepest = (list) =>
      list.filter((el, idx) => !list.some((other, oIdx) => oIdx !== idx && isDescendantOf(other, el)));
    return { exact: keepDeepest(exactAll), partial: keepDeepest(partialAll) };
  };
  const controlBox = (el) => {
    if (isVisibleElement(el)) return getBox(el);
    let p = getParent(el);
    for (let d = 0; d < 4 && p; d += 1) {
      if (isVisibleElement(p)) return getBox(p);
      p = getParent(p);
    }
    return getBox(el);
  };
  const pickClosestToAnchors = (candidates, anchors) => {
    if (candidates.length === 0) return null;
    if (!anchors || anchors.length === 0) return candidates[0];
    let best = candidates[0];
    let bestScore = Infinity;
    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i];
      const cb = controlBox(cand);
      for (let j = 0; j < anchors.length; j += 1) {
        const ab = getBox(anchors[j]);
        const d = rectDist(cb, ab);
        const cd = centerDist(cb, ab);
        const score = d * 1000 + cd;
        if (score < bestScore) {
          bestScore = score;
          best = cand;
        }
      }
    }
    return best;
  };
  const shareTightContainer = (a, b) => {
    const ancestorsA = new Set();
    let cur = getParent(a);
    for (let d = 0; d < 3 && cur; d += 1) {
      const tag = (cur.tagName || "").toUpperCase();
      if (tag === "BODY" || tag === "HTML" || tag === "FORM") break;
      ancestorsA.add(cur);
      cur = getParent(cur);
    }
    let curB = getParent(b);
    for (let d = 0; d < 3 && curB; d += 1) {
      if (ancestorsA.has(curB)) return true;
      curB = getParent(curB);
    }
    return false;
  };
  const collectCandidateControls = (all, actionHint) => {
    const out = [];
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      const tag = (el.tagName || "").toUpperCase();
      if (tag === "HTML" || tag === "BODY" || tag === "HEAD" || tag === "SCRIPT" || tag === "STYLE") continue;
      if (actionHint === "upload" && isFileInputNode(el)) {
        out.push(el);
        continue;
      }
      if (!isVisibleElement(el)) continue;
      if (isInteractiveEl(el)) out.push(el);
    }
    return out;
  };
  const resolveTarget = (locator, actionHint) => {
    const hasSel = typeof locator.selector === "string" && locator.selector.length > 0;
    const hasText = typeof locator.text === "string" && locator.text.length > 0;
    const hasLabel = typeof locator.label === "string" && locator.label.length > 0;
    const hasPlaceholder = typeof locator.placeholder === "string" && locator.placeholder.length > 0;
    const hasNear = typeof locator.near === "string" && locator.near.length > 0;

    // Fast path: plain CSS selector without any semantic/proximity locator.
    if (hasSel && !hasText && !hasLabel && !hasPlaceholder && !hasNear) {
      return findBySelector(locator.selector);
    }

    const all = collectAllElements();
    let nearAnchors = null;
    if (hasNear) {
      const foundNear = findDeepestTextMatches(all, locator.near, false);
      nearAnchors = foundNear.exact.length > 0 ? foundNear.exact : foundNear.partial;
      if (nearAnchors.length === 0) return { el: null, detail: "near_not_found" };
    }

    // Mode 1: CSS selector (+ optional near disambiguator)
    if (hasSel) {
      const deep = queryAllDeep(locator.selector);
      if (deep.invalidSelector) return deep;
      const list = deep.list || [];
      if (list.length === 0) return { el: null };
      const visible = actionHint === "upload" ? list : list.filter((el) => isVisibleElement(el));
      const pool = visible.length > 0 ? visible : list;
      return { el: pickClosestToAnchors(pool, nearAnchors) };
    }

    // Mode 2: Semantic label (<label>, aria-label, aria-labelledby, or visual proximity <= 120px)
    if (hasLabel) {
      const needle = stripLabelDecor(locator.label);
      const exactDirect = [];
      const partialDirect = [];
      const seenDirect = new Set();
      const pushDirect = (el, exact) => {
        if (!el || seenDirect.has(el)) return;
        if (actionHint !== "upload" && !isVisibleElement(el)) return;
        seenDirect.add(el);
        if (exact) exactDirect.push(el);
        else partialDirect.push(el);
      };
      for (let i = 0; i < all.length; i += 1) {
        const el = all[i];
        const tag = (el.tagName || "").toUpperCase();
        const aria = typeof el.getAttribute === "function" ? el.getAttribute("aria-label") || "" : "";
        const ariaClean = stripLabelDecor(aria);
        if (ariaClean) {
          if (ariaClean === needle) pushDirect(el, true);
          else if (ariaClean.includes(needle)) pushDirect(el, false);
        }
        const labelled = stripLabelDecor(ariaLabelledText(el));
        if (labelled) {
          if (labelled === needle) pushDirect(el, true);
          else if (labelled.includes(needle)) pushDirect(el, false);
        }
        if (tag === "LABEL" && isVisibleElement(el)) {
          const lText = stripLabelDecor(elementText(el));
          const isExact = lText === needle;
          const isPartial = !isExact && lText.includes(needle);
          if (isExact || isPartial) {
            const forId = typeof el.getAttribute === "function" ? el.getAttribute("for") : null;
            let associated = null;
            if (forId) {
              const root = typeof el.getRootNode === "function" ? el.getRootNode() : document;
              associated = (root && typeof root.getElementById === "function" ? root.getElementById(forId) : null) ||
                (typeof document.getElementById === "function" ? document.getElementById(forId) : null);
            }
            if (!associated && typeof el.querySelector === "function") {
              associated = el.querySelector('input, textarea, select, [contenteditable="true"], [contenteditable=""], [role]');
            }
            if (associated) pushDirect(associated, isExact);
          }
        }
      }
      const directPool = exactDirect.length > 0 ? exactDirect : partialDirect;
      if (directPool.length > 0) {
        return { el: pickClosestToAnchors(directPool, nearAnchors) };
      }

      // Visual proximity fallback for unlinked Vue/React form labels:
      const labelMatches = findDeepestTextMatches(all, locator.label, true);
      const labelAnchors = (labelMatches.exact.length > 0 ? labelMatches.exact : labelMatches.partial)
        .filter((el) => !isEditableControl(el));
      if (labelAnchors.length > 0) {
        const controls = collectCandidateControls(all, actionHint);
        let bestEl = null;
        let bestScore = Infinity;
        for (let i = 0; i < labelAnchors.length; i += 1) {
          const anchor = labelAnchors[i];
          const lb = getBox(anchor);
          for (let j = 0; j < controls.length; j += 1) {
            const ctrl = controls[j];
            if (ctrl === anchor) continue;
            if (isDescendantOf(anchor, ctrl)) {
              const cb = controlBox(ctrl);
              if (cb.width * cb.height > 200000) continue;
            }
            const cb = controlBox(ctrl);
            if (cb.width <= 0 || cb.height <= 0) continue;
            const toRight =
              cb.left >= lb.left - 8 &&
              Math.max(0, cb.left - lb.right) <= 120 &&
              Math.abs(cb.cy - lb.cy) <= Math.max(36, lb.height * 1.6, cb.height * 0.8);
            const below =
              cb.top >= lb.bottom - 8 &&
              (cb.top - lb.bottom) <= 120 &&
              cb.right >= lb.left - 40 &&
              cb.left <= lb.right + 160;
            if (!toRight && !below) continue;
            let score = rectDist(cb, lb);
            if (below && !toRight) score += 15;
            if (shareTightContainer(anchor, ctrl)) score -= 40;
            if ((actionHint === "fill" || actionHint === "type") && !isEditableControl(ctrl)) score += 200;
            if ((actionHint === "check" || actionHint === "uncheck") && !isCheckboxLike(ctrl)) score += 120;
            if (actionHint === "upload" && isFileInputNode(ctrl)) score -= 80;
            if (nearAnchors) {
              let minNear = Infinity;
              for (let k = 0; k < nearAnchors.length; k += 1) {
                const d = rectDist(cb, getBox(nearAnchors[k]));
                if (d < minNear) minNear = d;
              }
              score += minNear * 0.5;
            }
            if (score < bestScore) {
              bestScore = score;
              bestEl = ctrl;
            }
          }
        }
        if (bestEl) return { el: bestEl };
      }
      return { el: null };
    }

    // Mode 3: Semantic placeholder ([placeholder], [data-placeholder], or custom SPA placeholder text)
    if (hasPlaceholder) {
      const needle = normLower(locator.placeholder);
      const exactAttr = [];
      const partialAttr = [];
      for (let i = 0; i < all.length; i += 1) {
        const el = all[i];
        if (!isVisibleElement(el)) continue;
        const ph = typeof el.getAttribute === "function"
          ? normLower(el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || "")
          : "";
        if (!ph) continue;
        if (ph === needle) exactAttr.push(el);
        else if (ph.includes(needle)) partialAttr.push(el);
      }
      const attrPool = exactAttr.length > 0 ? exactAttr : partialAttr;
      if (attrPool.length > 0) {
        return { el: pickClosestToAnchors(attrPool, nearAnchors) };
      }
      const textFound = findDeepestTextMatches(all, locator.placeholder, false);
      const rawPool = textFound.exact.length > 0 ? textFound.exact : textFound.partial;
      if (rawPool.length > 0) {
        const promoted = [];
        const seen = new Set();
        for (let i = 0; i < rawPool.length; i += 1) {
          const target = promoteToClickable(rawPool[i]);
          if (target && !seen.has(target)) {
            seen.add(target);
            promoted.push(target);
          }
        }
        if (actionHint === "fill" || actionHint === "type") {
          const editables = promoted.filter((el) => isEditableControl(el));
          if (editables.length > 0) return { el: pickClosestToAnchors(editables, nearAnchors) };
        }
        return { el: pickClosestToAnchors(promoted, nearAnchors) };
      }
      return { el: null };
    }

    // Mode 4: Visible text match (exact preferred over substring; prefers clickable/interactive)
    if (hasText) {
      const found = findDeepestTextMatches(all, locator.text, false);
      const rankPool = (list) => {
        const interactive = [];
        const fallback = [];
        const seen = new Set();
        for (let i = 0; i < list.length; i += 1) {
          const target = promoteToClickable(list[i]);
          if (!target || seen.has(target)) continue;
          seen.add(target);
          if (isInteractiveEl(target)) interactive.push(target);
          else fallback.push(target);
        }
        return interactive.length > 0 ? interactive : fallback;
      };
      const exactPool = rankPool(found.exact);
      if (exactPool.length > 0) return { el: pickClosestToAnchors(exactPool, nearAnchors) };
      const partialPool = rankPool(found.partial);
      if (partialPool.length > 0) return { el: pickClosestToAnchors(partialPool, nearAnchors) };
      return { el: null };
    }

    // Mode 5: Proximity anchor only (--near "<text>")
    if (hasNear && nearAnchors) {
      const controls = collectCandidateControls(all, actionHint);
      let bestEl = null;
      let bestScore = Infinity;
      for (let i = 0; i < nearAnchors.length; i += 1) {
        const anchor = nearAnchors[i];
        const ab = getBox(anchor);
        for (let j = 0; j < controls.length; j += 1) {
          const ctrl = controls[j];
          const cb = controlBox(ctrl);
          if (cb.width <= 0 || cb.height <= 0) continue;
          // Avoid matching a huge outer container wrapping the anchor + whole form.
          if (isDescendantOf(anchor, ctrl) && cb.width > Math.max(ab.width * 3, 400) && cb.height > 120) {
            continue;
          }
          const d = rectDist(cb, ab);
          if (d > 240) continue;
          let score = d;
          const sameRow = Math.abs(cb.cy - ab.cy) <= Math.max(30, ab.height * 1.4, cb.height * 0.9);
          if (sameRow) score -= 25;
          if (shareTightContainer(anchor, ctrl)) score -= 35;
          if ((actionHint === "check" || actionHint === "uncheck") && isCheckboxLike(ctrl)) score -= 45;
          if ((actionHint === "fill" || actionHint === "type") && !isEditableControl(ctrl)) score += 200;
          if (actionHint === "upload" && isFileInputNode(ctrl)) score -= 80;
          if (score < bestScore) {
            bestScore = score;
            bestEl = ctrl;
          }
        }
      }
      if (bestEl) return { el: bestEl };
      // Fallback: if the anchor itself is inside a clickable container, promote it.
      for (let i = 0; i < nearAnchors.length; i += 1) {
        const promoted = promoteToClickable(nearAnchors[i]);
        if (promoted && isInteractiveEl(promoted)) return { el: promoted };
      }
      return { el: null };
    }

    return { el: null };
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

const DETECT_VISIBLE_CHALLENGE_SNIPPET = `
  const detectVisibleChallenge = (preCollectedElements) => {
    const pageUrl =
      typeof location === "object" && location && typeof location.href === "string"
        ? location.href
        : "";
    const pageTitle =
      typeof document === "object" && document && typeof document.title === "string"
        ? document.title
        : "";
    const makeResult = (provider, signal) => ({
      provider,
      signal,
      url: pageUrl,
      title: pageTitle
    });
    const getAttr = (el, name) =>
      el && typeof el.getAttribute === "function" ? el.getAttribute(name) : null;
    const hasAttr = (el, name) =>
      el && typeof el.hasAttribute === "function"
        ? el.hasAttribute(name)
        : getAttr(el, name) !== null;
    const getClassStr = (el) => {
      if (!el) return "";
      if (typeof el.className === "string") return el.className;
      const attr = getAttr(el, "class");
      return typeof attr === "string" ? attr : "";
    };
    const hasClass = (cls, token) => {
      if (!cls) return false;
      const parts = cls.split(/\\s+/);
      for (let i = 0; i < parts.length; i += 1) {
        if (parts[i] === token) return true;
      }
      return false;
    };
    const getParentNode = (el) => {
      if (!el) return null;
      if (el.parentElement) return el.parentElement;
      if (typeof el.getRootNode === "function") {
        const root = el.getRootNode();
        if (root && root.host) return root.host;
      }
      return null;
    };
    const isNotCssHidden = (el) => {
      if (!el || el.isConnected === false) return false;
      let cur = el;
      let depth = 0;
      while (cur && depth < 16) {
        if (typeof cur.hasAttribute === "function" && cur.hasAttribute("hidden")) return false;
        const st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(cur) : null;
        if (st) {
          if (st.display === "none" || st.visibility === "hidden") return false;
          const op = parseFloat(st.opacity || "1");
          if (!Number.isNaN(op) && op <= 0) return false;
        }
        if (cur === document.body || cur === document.documentElement) break;
        cur = getParentNode(cur);
        depth += 1;
      }
      return true;
    };
    const isVisibleBox = (el) => {
      if (!isNotCssHidden(el)) return false;
      const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      if (!rect) return false;
      return rect.width >= 20 && rect.height >= 20;
    };
    const isInsideRecaptchaBadge = (el) => {
      let cur = el;
      let depth = 0;
      while (cur && depth < 12) {
        if (hasClass(getClassStr(cur), "grecaptcha-badge")) return true;
        if (cur === document.body || cur === document.documentElement) break;
        cur = getParentNode(cur);
        depth += 1;
      }
      return false;
    };
    const isInvisibleRecaptchaIframe = (srcLower) =>
      srcLower.includes("size=invisible") && !srcLower.includes("bframe");

    let elements = preCollectedElements;
    if (!Array.isArray(elements)) {
      elements = [];
      const root = document.body || document.documentElement;
      if (root) {
        const stack = [root];
        const CHALLENGE_SCAN_LIMIT = 10000;
        while (stack.length > 0 && elements.length < CHALLENGE_SCAN_LIMIT) {
          const cur = stack.pop();
          if (!cur || cur.nodeType !== 1) continue;
          elements.push(cur);
          if (cur.shadowRoot && cur.shadowRoot.children) {
            const sKids = Array.from(cur.shadowRoot.children);
            for (let i = sKids.length - 1; i >= 0; i -= 1) stack.push(sKids[i]);
          }
          if (cur.children) {
            const kids = Array.from(cur.children);
            for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
          }
        }
      }
    }

    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i];
      if (!el || el.nodeType !== 1) continue;
      const tag = (el.tagName || "").toUpperCase();
      const id = String(el.id || getAttr(el, "id") || "");
      const cls = getClassStr(el);
      const clsLower = cls.toLowerCase();

      // Full-page Cloudflare/WAF interstitial markers (require not CSS-hidden).
      if (id === "challenge-running" && isNotCssHidden(el)) {
        return makeResult("cloudflare_turnstile", "#challenge-running");
      }
      if (id === "challenge-stage" && isNotCssHidden(el)) {
        return makeResult("cloudflare_turnstile", "#challenge-stage");
      }
      if (id === "cf-challenge-running" && isNotCssHidden(el)) {
        return makeResult("cloudflare_turnstile", "#cf-challenge-running");
      }

      if (tag === "IFRAME") {
        const src = String(getAttr(el, "src") || "");
        const srcLower = src.toLowerCase();
        const titleAttr = String(getAttr(el, "title") || "");

        // cloudflare_turnstile
        if (srcLower.includes("challenges.cloudflare.com") && isVisibleBox(el)) {
          return makeResult("cloudflare_turnstile", 'iframe[src*="challenges.cloudflare.com"]');
        }
        if (srcLower.includes("turnstile") && isVisibleBox(el)) {
          return makeResult("cloudflare_turnstile", 'iframe[src*="turnstile"]');
        }

        // recaptcha (exclude invisible v3 badge & size=invisible anchor)
        if (!isInsideRecaptchaBadge(el) && !isInvisibleRecaptchaIframe(srcLower)) {
          if (srcLower.includes("google.com/recaptcha") && isVisibleBox(el)) {
            return makeResult("recaptcha", 'iframe[src*="google.com/recaptcha"]');
          }
          if (srcLower.includes("recaptcha.net") && isVisibleBox(el)) {
            return makeResult("recaptcha", 'iframe[src*="recaptcha.net"]');
          }
          if (/recaptcha/i.test(titleAttr) && isVisibleBox(el)) {
            return makeResult("recaptcha", 'iframe[title*="reCAPTCHA" i]');
          }
        }

        // hcaptcha
        if (srcLower.includes("hcaptcha.com") && isVisibleBox(el)) {
          return makeResult("hcaptcha", 'iframe[src*="hcaptcha.com"]');
        }
        if (hasAttr(el, "data-hcaptcha-widget-id") && isVisibleBox(el)) {
          return makeResult("hcaptcha", "iframe[data-hcaptcha-widget-id]");
        }

        // geetest
        if (srcLower.includes("geetest.com") && isVisibleBox(el)) {
          return makeResult("geetest", 'iframe[src*="geetest.com"]');
        }

        // tcaptcha
        if (srcLower.includes("captcha.gtimg.com") && isVisibleBox(el)) {
          return makeResult("tcaptcha", 'iframe[src*="captcha.gtimg.com"]');
        }
        if (srcLower.includes("ssl.captcha.qq.com") && isVisibleBox(el)) {
          return makeResult("tcaptcha", 'iframe[src*="ssl.captcha.qq.com"]');
        }
        if (srcLower.includes("tcaptcha") && isVisibleBox(el)) {
          return makeResult("tcaptcha", 'iframe[src*="tcaptcha"]');
        }

        // aliyun_slider
        if (srcLower.includes("punish") && isVisibleBox(el)) {
          return makeResult("aliyun_slider", 'iframe[src*="punish"]');
        }
        if (srcLower.includes("aliyun") && srcLower.includes("captcha") && isVisibleBox(el)) {
          return makeResult("aliyun_slider", 'iframe[src*="aliyun"][src*="captcha"]');
        }
      }

      // Widget / container / modal markers (require strict >= 20x20 visibility).
      if (hasClass(cls, "cf-turnstile") && isVisibleBox(el)) {
        return makeResult("cloudflare_turnstile", ".cf-turnstile");
      }
      if (id.startsWith("cf-chl-widget") && isVisibleBox(el)) {
        return makeResult("cloudflare_turnstile", '[id^="cf-chl-widget"]');
      }
      if (
        hasClass(cls, "g-recaptcha") &&
        !isInsideRecaptchaBadge(el) &&
        String(getAttr(el, "data-size") || "").toLowerCase() !== "invisible" &&
        isVisibleBox(el)
      ) {
        return makeResult("recaptcha", ".g-recaptcha");
      }
      if (hasClass(cls, "h-captcha") && isVisibleBox(el)) {
        return makeResult("hcaptcha", ".h-captcha");
      }
      if (hasClass(cls, "geetest_panel") && isVisibleBox(el)) {
        return makeResult("geetest", ".geetest_panel");
      }
      if (hasClass(cls, "geetest_popup_box") && isVisibleBox(el)) {
        return makeResult("geetest", ".geetest_popup_box");
      }
      if (hasClass(cls, "geetest_radar_btn") && isVisibleBox(el)) {
        return makeResult("geetest", ".geetest_radar_btn");
      }
      if (hasClass(cls, "geetest_widget") && isVisibleBox(el)) {
        return makeResult("geetest", ".geetest_widget");
      }
      if (hasClass(cls, "geetest_box") && isVisibleBox(el)) {
        return makeResult("geetest", ".geetest_box");
      }
      if (id === "tcaptcha_iframe" && isVisibleBox(el)) {
        return makeResult("tcaptcha", "#tcaptcha_iframe");
      }
      if (id === "tcaptcha_transform_dy" && isVisibleBox(el)) {
        return makeResult("tcaptcha", "#tcaptcha_transform_dy");
      }
      if (id === "nc_1_n1z" && isVisibleBox(el)) {
        return makeResult("aliyun_slider", "#nc_1_n1z");
      }
      if (hasClass(cls, "nc-container") && isVisibleBox(el)) {
        return makeResult("aliyun_slider", ".nc-container");
      }
      if (hasClass(cls, "nc_wrapper") && isVisibleBox(el)) {
        return makeResult("aliyun_slider", ".nc_wrapper");
      }
      if (hasClass(cls, "baxia-dialog") && isVisibleBox(el)) {
        return makeResult("aliyun_slider", ".baxia-dialog");
      }
      if (hasClass(cls, "sufei-dialog") && isVisibleBox(el)) {
        return makeResult("aliyun_slider", ".sufei-dialog");
      }
      if (hasClass(cls, "yidun_popup") && isVisibleBox(el)) {
        return makeResult("yidun_or_slider", ".yidun_popup");
      }
      if (hasClass(cls, "yidun_modal") && isVisibleBox(el)) {
        return makeResult("yidun_or_slider", ".yidun_modal");
      }
      if (hasClass(cls, "secsdk-captcha-drag-wrapper") && isVisibleBox(el)) {
        return makeResult("yidun_or_slider", ".secsdk-captcha-drag-wrapper");
      }
      if (clsLower.includes("captcha-verify") && isVisibleBox(el)) {
        return makeResult("yidun_or_slider", '[class*="captcha-verify"]');
      }
      if (clsLower.includes("captcha-modal") && isVisibleBox(el)) {
        return makeResult("yidun_or_slider", '[class*="captcha-modal"]');
      }
      if (clsLower.includes("verify-slider") && isVisibleBox(el)) {
        return makeResult("yidun_or_slider", '[class*="verify-slider"]');
      }
    }

    const trimmedTitle = pageTitle.trim();
    if (trimmedTitle) {
      let visibleFormControls = 0;
      for (let i = 0; i < elements.length && visibleFormControls < 3; i += 1) {
        const el = elements[i];
        if (!el || el.nodeType !== 1 || !isNotCssHidden(el)) continue;
        const tag = (el.tagName || "").toUpperCase();
        if (tag === "TEXTAREA" || tag === "SELECT") {
          visibleFormControls += 1;
          continue;
        }
        if (tag === "INPUT") {
          const t = String(el.type || getAttr(el, "type") || "text").toLowerCase();
          if (t !== "hidden" && t !== "submit" && t !== "button" && t !== "reset" && t !== "image") {
            visibleFormControls += 1;
          }
          continue;
        }
        const ce = getAttr(el, "contenteditable");
        if (el.isContentEditable === true || ce === "" || ce === "true" || ce === "plaintext-only") {
          visibleFormControls += 1;
          continue;
        }
        const role = String(getAttr(el, "role") || "").toLowerCase();
        if (
          role === "textbox" ||
          role === "searchbox" ||
          role === "combobox" ||
          role === "checkbox" ||
          role === "radio" ||
          role === "spinbutton"
        ) {
          visibleFormControls += 1;
        }
      }

      const inferTitleProvider = (text) => {
        const ml = text.toLowerCase();
        if (
          ml.includes("cloudflare") ||
          ml.includes("just a moment") ||
          ml.includes("attention required") ||
          ml.includes("checking your browser") ||
          ml.includes("ddos protection") ||
          ml.includes("turnstile") ||
          ml.includes("正在验证您的浏览器")
        ) {
          return "cloudflare_turnstile";
        }
        if (ml.includes("recaptcha")) return "recaptcha";
        if (ml.includes("hcaptcha")) return "hcaptcha";
        return "text_challenge";
      };

      // Strict genuine document.title checks (synchronized with @any-use/core):
      // - "Just a moment..." only triggers on short interstitials (< 3 visible form fields).
      // - "Attention Required! | Cloudflare" requires explicit "| Cloudflare".
      // - Never triggers on generic UI/2FA/doc titles ("Attention required", "Security Check",
      //   "安全验证", "请完成验证", "Missing CAPTCHA on login - HackerOne", etc.).
      if (/^just a moment(?:\\.{0,3}|…)$/i.test(trimmedTitle)) {
        if (visibleFormControls < 3) {
          return makeResult("cloudflare_turnstile", "title:" + trimmedTitle);
        }
      } else {
        const exactTitleMatch =
          /^(?:attention required!?\\s*\\|\\s*cloudflare|(?:re|h)?captcha(?:\\s+(?:verification|challenge|check))?|(?:cloudflare\\s+)?turnstile(?:\\s+(?:verification|challenge))?|(?:human|bot)\\s+verification(?:\\s+required)?|人机验证(?:中)?|行为验证|请完成人机验证|正在验证您的浏览器)[!！.?？。:：…]*$/i.exec(
            trimmedTitle
          );
        if (exactTitleMatch) {
          return makeResult(inferTitleProvider(exactTitleMatch[0]), "title:" + exactTitleMatch[0]);
        }
        const directiveTitleMatch =
          /(?:\\battention required!?\\s*\\|\\s*cloudflare\\b|\\bddos protection by cloudflare\\b|\\bchecking your browser before accessing\\b|\\bcloudflare turnstile (?:verification|challenge)\\b|\\bverify (?:that )?you(?:'re|’re| are) (?:a )?human\\b|\\bprove (?:that )?you(?:'re|’re| are) (?:a )?human\\b|\\bconfirm (?:that )?you(?:'re|’re| are) not a (?:bot|robot)\\b|\\bare you a robot(?:\\?|\\b)|\\b(?:human|bot) verification required\\b|请完成人机验证|验证您是真人|正在验证您的浏览器)/i.exec(
            trimmedTitle
          );
        if (directiveTitleMatch) {
          return makeResult(inferTitleProvider(directiveTitleMatch[0]), "title:" + directiveTitleMatch[0]);
        }
        const segments = trimmedTitle.split(/\\s*[|—–·]\\s*|\\s+-\\s+|\\s*[:：]\\s*/);
        if (segments.length > 1) {
          const segRe =
            /^(?:(?:human|bot)\\s+verification(?:\\s+required)?|(?:re|h)?captcha\\s+(?:verification|challenge)|(?:cloudflare\\s+)?turnstile\\s+(?:verification|challenge)|人机验证(?:中)?|行为验证|请完成人机验证|正在验证您的浏览器)[!！.?？。:：…]*$/i;
          for (let s = 0; s < segments.length; s += 1) {
            const seg = segments[s].trim();
            if (!seg) continue;
            const sm = segRe.exec(seg);
            if (sm) {
              return makeResult(inferTitleProvider(sm[0]), "title:" + sm[0]);
            }
          }
        }
      }
    }

    return null;
  };
`;

/** Standalone read-only DOM challenge detection script (also piggybacked into snapshot scan). */
export function buildDomChallengeCheckScript(): string {
  return `() => {
  ${DETECT_VISIBLE_CHALLENGE_SNIPPET}
  const pageTitle = typeof document === "object" && document && typeof document.title === "string" ? document.title : "";
  const pageUrl = typeof location === "object" && location && typeof location.href === "string" ? location.href : "";
  return { ok: true, challenge: detectVisibleChallenge(), pageTitle, pageUrl };
}`;
}

function buildLocatorPreamble(target: string | DomTargetLocator, actionHint: DomActionHint): string {
  const locator = normalizeTargetLocator(target);
  const selectorLine =
    locator.selector !== undefined ? `  const selector = ${JSON.stringify(locator.selector)};\n` : "";
  return `${selectorLine}  const locator = ${JSON.stringify(locator)};
  const actionHint = ${JSON.stringify(actionHint)};
  ${RESOLVE_TARGET_SNIPPET}
  ${DETECT_VISIBLE_CHALLENGE_SNIPPET}
  const found = resolveTarget(locator, actionHint);
  if (found.invalidSelector) return { ok: false, reason: "invalid_selector", message: found.message };
  if (!found.el) {
    const blockedChallenge = detectVisibleChallenge();
    if (blockedChallenge) return { ok: false, reason: "challenge_detected", challenge: blockedChallenge };
    return { ok: false, reason: "not_found" };
  }`;
}

/**
 * Fast, fixed, bounded DOM scan executed alongside `take_snapshot` to discover
 * non-ARIA interactive SPA controls (cursor:pointer widgets, contenteditable
 * editors, tabindex>=0, explicit onclick) and hidden/visible `<input type="file">`.
 *
 * Prunes redundant inner wrappers via 99% parent-bounds containment deduplication
 * and caps output to `maxNodes` (default 200). Stamps `data-any-ref="dom-N"` on
 * each surviving element so `act --ref @eN` routes directly via `[data-any-ref]`.
 */
export function buildDomInteractiveScanScript(options: { maxNodes?: number } = {}): string {
  const rawMax = options.maxNodes ?? 200;
  const maxNodes = Number.isFinite(rawMax) ? Math.max(1, Math.min(500, Math.trunc(rawMax))) : 200;
  return `() => {
  const maxNodes = ${JSON.stringify(maxNodes)};
  const SKIP_TAGS = new Set([
    "HTML", "BODY", "HEAD", "SCRIPT", "STYLE", "META", "LINK", "NOSCRIPT", "TEMPLATE", "BR", "HR"
  ]);
  const SVG_CHILD_TAGS = new Set([
    "PATH", "G", "CIRCLE", "RECT", "LINE", "POLYGON", "POLYLINE", "ELLIPSE", "USE", "DEFS", "SYMBOL", "STOP"
  ]);
  const NATIVE_INTERACTIVE_TAGS = new Set([
    "BUTTON", "SELECT", "TEXTAREA", "OPTION"
  ]);
  const KNOWN_INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "checkbox", "radio", "switch",
    "slider", "spinbutton", "combobox", "listbox", "option", "menuitem",
    "menuitemcheckbox", "menuitemradio", "tab", "treeitem"
  ]);
  const norm = (raw) => String(raw || "").replace(/\\s+/g, " ").trim();
  const clip = (raw, limit = 120) => {
    const s = norm(raw);
    return s.length > limit ? s.slice(0, limit - 1) + "…" : s;
  };
  const getParent = (el) => {
    if (!el) return null;
    if (el.parentElement) return el.parentElement;
    if (typeof el.getRootNode === "function") {
      const root = el.getRootNode();
      if (root && root.host) return root.host;
    }
    return null;
  };
  const getChildren = (node) => {
    if (!node) return [];
    if (node.children && typeof node.children.length === "number") return Array.from(node.children);
    if (node.childNodes && typeof node.childNodes.length === "number") {
      return Array.from(node.childNodes).filter((c) => c && c.nodeType === 1);
    }
    return [];
  };
  const styleCache = new WeakMap();
  const getStyle = (el) => {
    if (!el || typeof window.getComputedStyle !== "function") return null;
    if (styleCache.has(el)) return styleCache.get(el);
    const s = window.getComputedStyle(el);
    styleCache.set(el, s);
    return s;
  };
  const isContentEditableEl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable === true) return true;
    const attr = typeof el.getAttribute === "function" ? el.getAttribute("contenteditable") : null;
    return attr === "" || attr === "true" || attr === "plaintext-only";
  };
  const isHiddenEl = (el, style, rect) => {
    if (typeof el.hasAttribute === "function" && el.hasAttribute("hidden")) return true;
    if (style) {
      if (style.display === "none" || style.visibility === "hidden") return true;
      const op = parseFloat(style.opacity || "1");
      if (!Number.isNaN(op) && op <= 0) return true;
    }
    if (!rect || rect.width <= 0 || rect.height <= 0) return true;
    return false;
  };
  const readAriaLabelledBy = (el) => {
    const ids = typeof el.getAttribute === "function" ? el.getAttribute("aria-labelledby") : null;
    if (!ids) return "";
    const root = typeof el.getRootNode === "function" ? el.getRootNode() : document;
    const parts = [];
    for (const id of ids.trim().split(/\\s+/)) {
      const refEl = (root && typeof root.getElementById === "function" ? root.getElementById(id) : null) ||
        (typeof document.getElementById === "function" ? document.getElementById(id) : null);
      if (refEl) {
        const t = norm(refEl.innerText || refEl.textContent || "");
        if (t) parts.push(t);
      }
    }
    return parts.join(" ");
  };
  const readOwnText = (el) => {
    const elRect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    const kids = getChildren(el);
    if (elRect && elRect.width > 0 && elRect.height > 0 && kids.length > 0) {
      const elRight = typeof elRect.right === "number" ? elRect.right : elRect.left + elRect.width;
      const elBottom = typeof elRect.bottom === "number" ? elRect.bottom : elRect.top + elRect.height;
      const isOutside = (kid) => {
        const kr = typeof kid.getBoundingClientRect === "function" ? kid.getBoundingClientRect() : null;
        if (!kr || kr.width <= 0 || kr.height <= 0) return false;
        const krRight = typeof kr.right === "number" ? kr.right : kr.left + kr.width;
        const krBottom = typeof kr.bottom === "number" ? kr.bottom : kr.top + kr.height;
        const iw = Math.max(0, Math.min(elRight, krRight) - Math.max(elRect.left, kr.left));
        const ih = Math.max(0, Math.min(elBottom, krBottom) - Math.max(elRect.top, kr.top));
        return iw * ih === 0;
      };
      if (kids.some(isOutside)) {
        const parts = [];
        for (let i = 0; i < kids.length; i += 1) {
          if (isOutside(kids[i])) continue;
          const t = norm(kids[i].innerText || kids[i].textContent || "");
          if (t) parts.push(t);
        }
        if (parts.length > 0) return norm(parts.join(" "));
      }
    }
    const inner = typeof el.innerText === "string" ? el.innerText : "";
    const content = typeof el.textContent === "string" ? el.textContent : "";
    return norm(inner.length > 0 ? inner : content);
  };
  const readNearbyLabel = (el, isFile) => {
    if (typeof el.getAttribute === "function") {
      const id = el.getAttribute("id");
      if (id && typeof document.querySelector === "function") {
        try {
          const lbl = document.querySelector('label[for="' + id.replace(/"/g, '\\\\"') + '"]');
          if (lbl) {
            const t = readOwnText(lbl);
            if (t) return t;
          }
        } catch {}
      }
    }
    if (typeof el.closest === "function") {
      const wrapLabel = el.closest("label");
      if (wrapLabel && wrapLabel !== el) {
        const t = readOwnText(wrapLabel);
        if (t && t.length <= 100) return t;
      }
      if (isFile) {
        const uploadBox = el.closest('.el-upload, .ant-upload, [class*="upload"]');
        if (uploadBox && uploadBox !== el) {
          const t = readOwnText(uploadBox);
          if (t && t.length <= 80) return t;
        }
      }
    }
    const siblings = [el.nextElementSibling, el.previousElementSibling];
    for (let i = 0; i < siblings.length; i += 1) {
      const sib = siblings[i];
      if (!sib || sib.nodeType !== 1) continue;
      const sTag = (sib.tagName || "").toUpperCase();
      if (sTag === "INPUT" || sTag === "BUTTON" || sTag === "SELECT" || sTag === "TEXTAREA") continue;
      const sStyle = getStyle(sib);
      if (sStyle && sStyle.cursor === "pointer") continue;
      const t = readOwnText(sib);
      if (t && t.length <= 80) return t;
    }
    return "";
  };
  const extractName = (el, isFile, hidden) => {
    const aria = typeof el.getAttribute === "function" ? norm(el.getAttribute("aria-label") || "") : "";
    const labelled = norm(readAriaLabelledBy(el));
    const placeholder = typeof el.getAttribute === "function"
      ? norm(el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || "")
      : "";
    const title = typeof el.getAttribute === "function" ? norm(el.getAttribute("title") || "") : "";
    const ownText = isFile ? "" : readOwnText(el);
    let base = aria || labelled || placeholder || title || ownText;
    if (!base) {
      base = readNearbyLabel(el, isFile);
    }
    if (!base && isFile && typeof el.getAttribute === "function") {
      base = norm(el.getAttribute("name") || el.getAttribute("accept") || "");
    }
    if (isFile) {
      const label = clip(base || "file", 100);
      return hidden ? (label + " (hidden)") : label;
    }
    return clip(base, 120);
  };

  ${DETECT_VISIBLE_CHALLENGE_SNIPPET}

  const pageMeta = {
    url: typeof location === "object" && location && typeof location.href === "string" ? location.href : "",
    title: typeof document === "object" && document && typeof document.title === "string" ? document.title : ""
  };
  const root = document.body || document.documentElement;
  if (!root) {
    const challenge = detectVisibleChallenge([]);
    return { ok: true, items: [], challenge, pageTitle: pageMeta.title, pageUrl: pageMeta.url, pageMeta };
  }

  const all = [];
  const stack = [root];
  const MAX_VISIT = 10000;
  while (stack.length > 0 && all.length < MAX_VISIT) {
    const cur = stack.pop();
    if (!cur || cur.nodeType !== 1) continue;
    all.push(cur);
    if (cur.shadowRoot) {
      const sKids = getChildren(cur.shadowRoot);
      for (let i = sKids.length - 1; i >= 0; i -= 1) stack.push(sKids[i]);
    }
    const kids = getChildren(cur);
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }

  // Piggyback read-only visible challenge detection on the single snapshot DOM pass
  // (zero extra round-trip). Abort before stamping data-any-ref if a challenge is active.
  const challenge = detectVisibleChallenge(all);
  if (challenge !== null) {
    return { ok: true, items: [], challenge, pageTitle: pageMeta.title, pageUrl: pageMeta.url, pageMeta };
  }

  // Clear stale data-any-ref markers so refs map 1:1 to this snapshot.
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    if (typeof el.hasAttribute === "function" && el.hasAttribute("data-any-ref")) {
      try { el.removeAttribute("data-any-ref"); } catch {}
    }
  }

  const selectedRects = new WeakMap();
  const items = [];
  let seq = 0;

  for (let i = 0; i < all.length && items.length < maxNodes; i += 1) {
    const el = all[i];
    const tag = (el.tagName || "").toUpperCase();
    if (SKIP_TAGS.has(tag)) continue;

    const isFileInput = tag === "INPUT" && String(el.type || "").toLowerCase() === "file";
    const style = getStyle(el);
    const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;

    if (isFileInput) {
      const hidden = isHiddenEl(el, style, rect);
      const refId = "dom-" + (++seq);
      try { el.setAttribute("data-any-ref", refId); } catch {}
      const name = extractName(el, true, hidden);
      const entry = {
        refId,
        role: "file-input",
        name,
        hidden,
        tagName: tag
      };
      if (rect && rect.width > 0 && rect.height > 0) {
        entry.rect = {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        };
      }
      items.push(entry);
      continue;
    }

    if (isHiddenEl(el, style, rect)) continue;

    // Skip standard visible native controls that CDP AXTree already exposes cleanly.
    if (NATIVE_INTERACTIVE_TAGS.has(tag)) continue;
    if (tag === "INPUT") continue;
    if (tag === "A" && typeof el.hasAttribute === "function" && el.hasAttribute("href")) continue;

    const explicitRole = typeof el.getAttribute === "function"
      ? String(el.getAttribute("role") || "").trim().toLowerCase()
      : "";
    const hasExplicitOnClick = typeof el.hasAttribute === "function" && el.hasAttribute("onclick");
    if (SVG_CHILD_TAGS.has(tag) && !hasExplicitOnClick && explicitRole === "") continue;

    const parent = getParent(el);
    const editableSelf = isContentEditableEl(el);
    const editableRoot = editableSelf && !(parent && isContentEditableEl(parent));
    const hasTabIndex = typeof el.hasAttribute === "function" && el.hasAttribute("tabindex")
      && parseInt(el.getAttribute("tabindex") || "", 10) >= 0;
    const parentStyle = parent ? getStyle(parent) : null;
    const hasNonInheritedPointer = !!(style && style.cursor === "pointer" && (!parentStyle || parentStyle.cursor !== "pointer"));
    const hasExplicitInteractiveRole = explicitRole !== "" && KNOWN_INTERACTIVE_ROLES.has(explicitRole);

    if (!editableRoot && !hasNonInheritedPointer && !hasTabIndex && !hasExplicitOnClick && !hasExplicitInteractiveRole) continue;

    const box = {
      left: rect.left,
      top: rect.top,
      right: typeof rect.right === "number" ? rect.right : rect.left + rect.width,
      bottom: typeof rect.bottom === "number" ? rect.bottom : rect.top + rect.height,
      width: rect.width,
      height: rect.height
    };
    const isDistinctControl = editableRoot || explicitRole !== "";

    // 99% parent-bounds containment deduplication: prune redundant clickable
    // wrappers nested >=99% inside an already-selected clickable ancestor.
    if (!isDistinctControl) {
      const cArea = box.width * box.height;
      let redundant = false;
      let anc = parent;
      while (anc) {
        const pBox = selectedRects.get(anc);
        if (pBox && cArea > 0) {
          const ix1 = Math.max(box.left, pBox.left);
          const iy1 = Math.max(box.top, pBox.top);
          const ix2 = Math.min(box.right, pBox.right);
          const iy2 = Math.min(box.bottom, pBox.bottom);
          const interW = Math.max(0, ix2 - ix1);
          const interH = Math.max(0, iy2 - iy1);
          if ((interW * interH) / cArea >= 0.99) {
            redundant = true;
            break;
          }
        }
        anc = getParent(anc);
      }
      if (redundant) continue;
    }

    const refId = "dom-" + (++seq);
    try { el.setAttribute("data-any-ref", refId); } catch {}
    selectedRects.set(el, box);

    let role = "clickable";
    if (editableRoot) role = "textbox";
    else if (explicitRole !== "" && KNOWN_INTERACTIVE_ROLES.has(explicitRole)) role = explicitRole;
    else if (typeof el.getAttribute === "function" && el.getAttribute("aria-checked") !== null) role = "checkbox";

    const name = extractName(el, false, false);
    const entry = {
      refId,
      role,
      ...(name !== "" ? { name } : {}),
      ...(editableRoot ? { editable: true } : {}),
      rect: {
        x: Math.round(box.left),
        y: Math.round(box.top),
        width: Math.round(box.width),
        height: Math.round(box.height)
      },
      tagName: tag
    };
    items.push(entry);
  }

  return { ok: true, items, challenge: null, pageTitle: pageMeta.title, pageUrl: pageMeta.url, pageMeta };
}`;
}

export function buildSelectorLocateScript(
  target: string | DomTargetLocator,
  actionHint: DomActionHint = "click"
): string {
  return `() => {
${buildLocatorPreamble(target, actionHint)}
  ${SCROLL_AND_CENTER_SNIPPET}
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
  target: string | DomTargetLocator | null,
  action: "click" | "dblclick" | "hover" | "focus"
): string {
  const preamble =
    target === null
      ? `(rootEl) => {\n  const action = ${JSON.stringify(action)};\n  ${DETECT_VISIBLE_CHALLENGE_SNIPPET}\n  if (!rootEl) return { ok: false, reason: "not_found" };\n  const found = { el: rootEl };`
      : `() => {\n  const action = ${JSON.stringify(action)};\n${buildLocatorPreamble(target, action)}`;
  return `${preamble}
  const scrollNearest = (node) => {
    if (typeof node.scrollIntoView === "function") {
      try {
        node.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      } catch {
        try { node.scrollIntoView(true); } catch {}
      }
    }
    const rect = typeof node.getBoundingClientRect === "function"
      ? node.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0 };
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    return { x, y, width: Math.round(rect.width), height: Math.round(rect.height) };
  };
  const resolveInteractiveClickTarget = (node) => {
    if (!node) return { el: node, promotedToContainer: false };
    const tag = (node.tagName || "").toUpperCase();
    const isReadonlyInput =
      tag === "INPUT" &&
      (node.readOnly === true || (typeof node.hasAttribute === "function" && node.hasAttribute("readonly")));
    if (isReadonlyInput && typeof node.closest === "function") {
      const picker = node.closest(
        '.ant-cascader-picker, .ant-select-selector, .ant-select, .el-cascader, .el-select, [role="combobox"]'
      );
      if (picker && picker !== node) {
        const pr = typeof picker.getBoundingClientRect === "function" ? picker.getBoundingClientRect() : null;
        if (!pr || (pr.width > 0 && pr.height > 0)) {
          return { el: picker, promotedToContainer: true };
        }
      }
    }
    return { el: node, promotedToContainer: false };
  };
  const resolvedTarget =
    action === "click" || action === "dblclick"
      ? resolveInteractiveClickTarget(found.el)
      : { el: found.el, promotedToContainer: false };
  const el = resolvedTarget.el;
  const box = scrollNearest(el);
  const commonInit = { bubbles: true, cancelable: true, composed: true, clientX: box.x, clientY: box.y };
  const dispatchPointer = (type, bubbles = true) => {
    if (typeof PointerEvent === "function") {
      try { el.dispatchEvent(new PointerEvent(type, { ...commonInit, bubbles, pointerType: "mouse", isPrimary: true })); } catch {}
    }
  };
  const dispatchMouse = (type, detail = 1, bubbles = true) => {
    if (typeof MouseEvent === "function") {
      try { el.dispatchEvent(new MouseEvent(type, { ...commonInit, bubbles, button: 0, buttons: type.includes("down") ? 1 : 0, detail })); } catch {}
    }
  };
  if (action === "focus") {
    if (typeof el.focus === "function") {
      try { el.focus({ preventScroll: true }); } catch { el.focus(); }
    }
    return { ok: true, action, x: box.x, y: box.y, tagName: el.tagName || "", challenge: detectVisibleChallenge() };
  }
  if (action === "hover") {
    dispatchPointer("pointerover", true);
    dispatchPointer("pointerenter", false);
    dispatchMouse("mouseover", 0, true);
    dispatchMouse("mouseenter", 0, false);
    dispatchMouse("mousemove", 0, true);
    return { ok: true, action, x: box.x, y: box.y, tagName: el.tagName || "", challenge: detectVisibleChallenge() };
  }
  const performClick = (detail) => {
    // Dispatch hover/enter sequence before pointerdown/click so cascader/menu items
    // supporting either expandTrigger="hover" or expandTrigger="click" both respond.
    dispatchPointer("pointerover", true);
    dispatchPointer("pointerenter", false);
    dispatchMouse("mouseover", 0, true);
    dispatchMouse("mouseenter", 0, false);
    dispatchMouse("mousemove", 0, true);
    dispatchPointer("pointerdown", true);
    dispatchMouse("mousedown", detail, true);
    if (typeof el.focus === "function") {
      try { el.focus({ preventScroll: true }); } catch {}
    }
    dispatchPointer("pointerup", true);
    dispatchMouse("mouseup", detail, true);
    if (typeof el.click === "function") {
      el.click();
    } else {
      dispatchMouse("click", detail, true);
    }
  };
  performClick(1);
  if (action === "dblclick") {
    performClick(2);
    dispatchMouse("dblclick", 2, true);
  }
  return {
    ok: true,
    action,
    x: box.x,
    y: box.y,
    tagName: el.tagName || "",
    ...(resolvedTarget.promotedToContainer ? { promotedToContainer: true } : {}),
    challenge: detectVisibleChallenge()
  };
}`;
}

/**
 * Controlled DOM click helper bound to an existing chrome-devtools-mcp element UID
 * (`args: [uid]`). Used as a fast fallback when native `click(uid)` reports
 * "did not become interactive" or times out (e.g. Ant Design Vue readonly cascader
 * `<input>` overlapped by `.ant-cascader-picker-label` or animated `menuitem`s).
 */
export function buildElementClickScript(action: "click" | "dblclick" = "click"): string {
  return buildSelectorPointerActionScript(null, action);
}

export function buildElementFocusScript(): string {
  return `(el) => {
  ${DETECT_VISIBLE_CHALLENGE_SNIPPET}
  if (!el) return { ok: false, reason: "not_found" };
  ${SCROLL_AND_CENTER_SNIPPET}
  const box = scrollAndCenter(el);
  if (typeof el.focus === "function") {
    try { el.focus({ preventScroll: true }); } catch { el.focus(); }
  }
  return { ok: true, action: "focus", x: box.x, y: box.y, tagName: el.tagName || "", challenge: detectVisibleChallenge() };
}`;
}

export interface DomFillScriptOptions {
  /** When true on fill of a non-empty contenteditable, select all and return needsCdpClear so caller can clear via real CDP Backspace before paste. */
  deferClearToCdp?: boolean;
}

export function buildDomFillScript(
  target: string | DomTargetLocator | null,
  value: string,
  mode: "fill" | "type",
  options: DomFillScriptOptions = {}
): string {
  const header = target === null
    ? `(rootEl) => {\n  ${DETECT_VISIBLE_CHALLENGE_SNIPPET}\n  const el = rootEl;\n  if (!el) return { ok: false, reason: "not_found" };`
    : `() => {\n${buildLocatorPreamble(target, mode)}\n  const el = found.el;`;

  return `${header}
  const value = ${JSON.stringify(value)};
  const mode = ${JSON.stringify(mode)};
  const deferClearToCdp = ${JSON.stringify(options.deferClearToCdp === true)};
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
      tagName: target.tagName || "",
      challenge: detectVisibleChallenge()
    };
  }

  // ContentEditable rich-text editor path (WangEditor / Slate.js / ProseMirror / TipTap / Quill).
  // Background-tab safe, zero OS clipboard mutation.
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

  // Select all children on fill (cross-OS, no Ctrl vs Meta divergence) or collapse to end on type.
  try {
    const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (sel) {
      if (mode === "fill" && typeof sel.selectAllChildren === "function") {
        sel.selectAllChildren(target);
      } else if (typeof document.createRange === "function") {
        const range = document.createRange();
        range.selectNodeContents(target);
        if (mode === "type") range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (typeof document.dispatchEvent === "function" && typeof Event === "function") {
        try { document.dispatchEvent(new Event("selectionchange")); } catch {}
      }
    }
  } catch {}

  // When filling a non-empty rich editor from CDP, let the caller clear the AST cleanly via
  // real CDP press_key("Backspace") on the selected children before dispatching paste.
  if (mode === "fill" && deferClearToCdp && beforeText.trim() !== "") {
    return {
      ok: true,
      kind: "contenteditable",
      needsCdpClear: true,
      length: beforeText.length,
      tagName: target.tagName || ""
    };
  }

  // Primary AST-Sync Insertion Path: synthetic ClipboardEvent("paste") with real DataTransfer.
  // Slate.js / WangEditor v5 / ProseMirror / TipTap / Quill / Draft.js intercept paste via
  // clipboardData.getData("text/plain"), call preventDefault(), and atomically sync internal AST + v-model.
  if (
    normalizedValue !== "" &&
    typeof ClipboardEvent === "function" &&
    typeof DataTransfer === "function"
  ) {
    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", normalizedValue);
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        composed: true,
        clipboardData: dt
      });
      const notCancelled = target.dispatchEvent(pasteEvent);
      const pastePrevented = notCancelled === false || pasteEvent.defaultPrevented === true;
      const afterPaste = readEditableText();
      const pasteChangedDom =
        afterPaste !== beforeText &&
        (mode === "type"
          ? afterPaste.length >= beforeText.length + (expectedLines[0] ? expectedLines[0].length : normalizedValue.length)
          : textReflectsExpected(afterPaste));
      if (pastePrevented || pasteChangedDom) {
        return {
          ok: true,
          kind: "contenteditable",
          astSync: "paste",
          verified: pastePrevented || textReflectsExpected(afterPaste),
          usedFallback: false,
          length: afterPaste.length,
          tagName: target.tagName || "",
          challenge: detectVisibleChallenge()
        };
      }
    } catch {}
  }

  // Secondary AST-Sync Path: beforeinput -> execCommand("insertText") (strictly mutually exclusive
  // so editors that intercept beforeinput never receive a duplicate execCommand insertion).
  let beforeInputHandled = false;
  try {
    if (typeof InputEvent === "function") {
      const biEvent = new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        composed: true,
        inputType: mode === "fill"
          ? (normalizedValue === "" ? "deleteContentBackward" : "insertReplacementText")
          : "insertText",
        data: normalizedValue === "" ? null : normalizedValue
      });
      const notCancelled = target.dispatchEvent(biEvent);
      const afterBi = readEditableText();
      beforeInputHandled =
        notCancelled === false ||
        biEvent.defaultPrevented === true ||
        (normalizedValue !== "" && afterBi !== beforeText) ||
        (mode === "fill" && normalizedValue === "" && beforeText.trim() !== "" && afterBi.trim() === "");
    }
  } catch {}

  if (beforeInputHandled) {
    const afterBi = readEditableText();
    return {
      ok: true,
      kind: "contenteditable",
      astSync: "beforeinput",
      verified: textReflectsExpected(afterBi) || afterBi !== beforeText,
      usedFallback: false,
      length: afterBi.length,
      tagName: target.tagName || "",
      challenge: detectVisibleChallenge()
    };
  }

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
    mode === "type"
      ? (!execOk || (normalizedValue.length > 0 && afterExec === beforeText))
      : (!execOk || !textReflectsExpected(afterExec));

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
    astSync: usedFallback ? "dom_fallback" : "execCommand",
    verified: textReflectsExpected(finalText),
    usedFallback,
    length: finalText.length,
    tagName: target.tagName || "",
    challenge: detectVisibleChallenge()
  };
}`;
}

export function buildDomSelectScript(
  target: string | DomTargetLocator | null,
  value: string
): string {
  const header = target === null
    ? `(rootEl) => {\n  ${DETECT_VISIBLE_CHALLENGE_SNIPPET}\n  const el = rootEl;\n  if (!el) return { ok: false, reason: "not_found" };`
    : `() => {\n${buildLocatorPreamble(target, "select")}\n  const el = found.el;`;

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
      return { ok: true, kind: "native_option", value: el.value, label: (el.textContent || "").trim(), challenge: detectVisibleChallenge() };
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
    return { ok: true, kind: "native_select", value: matched.value, label: (matched.textContent || "").trim(), challenge: detectVisibleChallenge() };
  }
  if (desired.trim() !== "" && typeof el.querySelectorAll === "function") {
    const wanted = desired.trim();
    const wantedLower = wanted.toLowerCase();
    const items = Array.from(el.querySelectorAll('[role="option"], option, li, .option, .el-select-dropdown__item, .ant-select-item-option'));
    const match =
      items.find((item) => (item.textContent || "").trim() === wanted) ||
      items.find((item) => (item.textContent || "").trim().toLowerCase() === wantedLower);
    if (match) {
      scrollAndCenter(match);
      if (typeof match.click === "function") match.click();
      return { ok: true, kind: "custom_option", label: (match.textContent || "").trim(), challenge: detectVisibleChallenge() };
    }
  }
  if (typeof el.click === "function") el.click();
  return { ok: true, kind: "custom_click", tagName: el.tagName || "", challenge: detectVisibleChallenge() };
}`;
}

export function buildDomToggleScript(
  target: string | DomTargetLocator | null,
  desired: boolean
): string {
  const header = target === null
    ? `(rootEl) => {\n  ${DETECT_VISIBLE_CHALLENGE_SNIPPET}\n  const el = rootEl;\n  if (!el) return { ok: false, reason: "not_found" };`
    : `() => {\n${buildLocatorPreamble(target, desired ? "check" : "uncheck")}\n  const el = found.el;`;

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
    return { ok: true, changed: false, checked: before, tagName: el.tagName || "", challenge: detectVisibleChallenge() };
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
  return { ok: true, changed: before !== after || before !== desired, checked: after, tagName: el.tagName || "", challenge: detectVisibleChallenge() };
}`;
}

export function buildPrepareUploadScript(
  target: string | DomTargetLocator | null,
  marker: string
): string {
  const sharedUploadHelpers = `
  const isFileInputEl = (node) =>
    !!(node && node.tagName && node.tagName.toUpperCase() === "INPUT" && String(node.type || "").toLowerCase() === "file");
  const getParentEl = (node) => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    if (typeof node.getRootNode === "function") {
      const root = node.getRootNode();
      if (root && root.host) return root.host;
    }
    return null;
  };
  const queryFileInputs = (container) => {
    if (!container) return [];
    if (typeof container.querySelectorAll === "function") {
      try {
        return Array.from(container.querySelectorAll('input[type="file"]')).filter(isFileInputEl);
      } catch {}
    }
    if (typeof container.querySelector === "function") {
      try {
        const single = container.querySelector('input[type="file"]');
        return isFileInputEl(single) ? [single] : [];
      } catch {}
    }
    return [];
  };
  const findFileInput = (start, allowFormFallback) => {
    if (!start) return null;
    if (isFileInputEl(start)) return start;
    if (start.tagName && start.tagName.toUpperCase() === "LABEL" && typeof start.getAttribute === "function") {
      const forId = start.getAttribute("for");
      if (forId) {
        const root = typeof start.getRootNode === "function" ? start.getRootNode() : document;
        const forEl =
          (root && typeof root.getElementById === "function" ? root.getElementById(forId) : null) ||
          (typeof document.getElementById === "function" ? document.getElementById(forId) : null);
        if (isFileInputEl(forEl)) return forEl;
      }
    }
    const direct = queryFileInputs(start);
    if (direct.length === 1) return direct[0];
    if (direct.length > 1) return direct[0];
    if (typeof start.closest === "function") {
      const tightContainer = start.closest('.ant-upload, .el-upload, [class*="upload"], label');
      if (tightContainer) {
        const inContainer = queryFileInputs(tightContainer);
        if (inContainer.length === 1) return inContainer[0];
      }
    }
    let parent = getParentEl(start);
    for (let depth = 0; depth < 3 && parent; depth += 1) {
      const pTag = (parent.tagName || "").toUpperCase();
      if (pTag === "BODY" || pTag === "HTML" || pTag === "FORM") break;
      const nearby = queryFileInputs(parent);
      if (nearby.length === 1) return nearby[0];
      if (nearby.length > 1) break;
      parent = getParentEl(parent);
    }
    if (allowFormFallback && typeof start.closest === "function") {
      const form = start.closest("form");
      if (form) {
        const inForm = queryFileInputs(form);
        if (inForm.length === 1) return inForm[0];
      }
    }
    return null;
  };
`;

  const resolveSnippet = target === null
    ? `(rootEl) => {
  if (!rootEl) return { ok: false, reason: "not_found" };
  ${sharedUploadHelpers}
  const el = findFileInput(rootEl, true);
  if (!el) return { ok: false, reason: "no_file_input" };
  const resolvedFromButton = el !== rootEl;`
    : `() => {
${buildLocatorPreamble(target, "upload")}
  ${sharedUploadHelpers}
  const associated = findFileInput(found.el, false);
  const el = associated || found.el;
  const resolvedFromButton = el !== found.el;`;

  return `${resolveSnippet}
  const marker = ${JSON.stringify(marker)};
  const inspectHidden = (node) => {
    const hasHidden = typeof node.hasAttribute === "function" && node.hasAttribute("hidden");
    const ariaHiddenVal = typeof node.getAttribute === "function" ? node.getAttribute("aria-hidden") : null;
    const hasAriaHidden = typeof ariaHiddenVal === "string" && ariaHiddenVal.trim().toLowerCase() === "true";
    const computed = typeof window.getComputedStyle === "function" ? window.getComputedStyle(node) : null;
    const isDisplayNone = !!(computed && computed.display === "none");
    const isVisHidden = !!(computed && computed.visibility === "hidden");
    const opacityNum = computed ? parseFloat(computed.opacity || "1") : NaN;
    const isZeroOpacity = !Number.isNaN(opacityNum) && opacityNum <= 0;
    const rect = typeof node.getBoundingClientRect === "function" ? node.getBoundingClientRect() : null;
    const isZeroBox = !rect || rect.width <= 0 || rect.height <= 0;
    return {
      hasHidden,
      hasAriaHidden,
      isDisplayNone,
      isVisHidden,
      isZeroOpacity,
      isZeroBox,
      hidden: hasHidden || hasAriaHidden || isDisplayNone || isVisHidden || isZeroOpacity || isZeroBox
    };
  };

  const targetState = inspectHidden(el);
  let unhiddenAncestors = 0;
  let anc = getParentEl(el);
  for (let depth = 0; depth < 32 && anc; depth += 1) {
    const aTag = (anc.tagName || "").toUpperCase();
    if (aTag === "HTML") break;
    const aState = inspectHidden(anc);
    if (aTag === "BODY") {
      if (aState.hasAriaHidden) {
        const bodyOrig = {
          style: typeof anc.getAttribute === "function" ? anc.getAttribute("style") : null,
          hidden: typeof anc.hasAttribute === "function" && anc.hasAttribute("hidden"),
          ariaHidden: typeof anc.getAttribute === "function" ? anc.getAttribute("aria-hidden") : null
        };
        anc.setAttribute("data-any-use-upload-ancestor", marker);
        anc.setAttribute("data-any-use-upload-orig", JSON.stringify(bodyOrig));
        if (typeof anc.removeAttribute === "function") anc.removeAttribute("aria-hidden");
        unhiddenAncestors += 1;
      }
      break;
    }
    const ancNeedsUnhide =
      aState.hasHidden ||
      aState.hasAriaHidden ||
      aState.isDisplayNone ||
      aState.isVisHidden ||
      aState.isZeroOpacity ||
      aState.isZeroBox;
    if (ancNeedsUnhide) {
      const ancOrig = {
        style: typeof anc.getAttribute === "function" ? anc.getAttribute("style") : null,
        hidden: typeof anc.hasAttribute === "function" && anc.hasAttribute("hidden"),
        ariaHidden: typeof anc.getAttribute === "function" ? anc.getAttribute("aria-hidden") : null
      };
      anc.setAttribute("data-any-use-upload-ancestor", marker);
      anc.setAttribute("data-any-use-upload-orig", JSON.stringify(ancOrig));
      if (aState.hasHidden && typeof anc.removeAttribute === "function") anc.removeAttribute("hidden");
      if (aState.hasAriaHidden && typeof anc.removeAttribute === "function") anc.removeAttribute("aria-hidden");
      if (anc.style && typeof anc.style.setProperty === "function") {
        if (aState.isDisplayNone || aState.hasHidden) {
          anc.style.setProperty("display", "block", "important");
        }
        if (aState.isVisHidden || aState.isDisplayNone || aState.hasHidden) {
          anc.style.setProperty("visibility", "visible", "important");
        }
        if (aState.isDisplayNone || aState.isVisHidden || aState.hasHidden || aState.isZeroOpacity) {
          anc.style.setProperty("opacity", "0.01", "important");
        }
        if (aState.isZeroBox) {
          anc.style.setProperty("min-width", "1px", "important");
          anc.style.setProperty("min-height", "1px", "important");
        }
        if (aState.isDisplayNone || aState.isVisHidden || aState.hasHidden) {
          anc.style.setProperty("pointer-events", "none", "important");
        }
      }
      unhiddenAncestors += 1;
    }
    anc = getParentEl(anc);
  }

  const orig = {
    style: el.getAttribute("style"),
    hidden: el.hasAttribute("hidden"),
    ariaHidden: el.getAttribute("aria-hidden"),
    ariaLabel: el.getAttribute("aria-label"),
    tabIndex: el.getAttribute("tabindex")
  };
  el.setAttribute("data-any-use-upload-id", marker);
  el.setAttribute("data-any-use-upload-orig", JSON.stringify(orig));
  const isFileInput = isFileInputEl(el);
  const wasHidden = targetState.hidden || unhiddenAncestors > 0;
  if (el.hasAttribute("hidden")) el.removeAttribute("hidden");
  if (el.hasAttribute("aria-hidden")) el.removeAttribute("aria-hidden");
  if (wasHidden && isFileInput && el.style && typeof el.style.setProperty === "function") {
    el.style.setProperty("display", "block", "important");
    el.style.setProperty("visibility", "visible", "important");
    el.style.setProperty("opacity", "0.01", "important");
    el.style.setProperty("width", "1px", "important");
    el.style.setProperty("height", "1px", "important");
    el.style.setProperty("position", "fixed", "important");
    el.style.setProperty("left", "0", "important");
    el.style.setProperty("top", "0", "important");
    el.style.setProperty("pointer-events", "none", "important");
  } else if (wasHidden && !isFileInput && el.style && typeof el.style.setProperty === "function") {
    if (targetState.isDisplayNone || targetState.hasHidden) {
      el.style.setProperty("display", "block", "important");
    }
    if (targetState.isVisHidden || targetState.isDisplayNone || targetState.hasHidden) {
      el.style.setProperty("visibility", "visible", "important");
    }
  }
  el.setAttribute("aria-label", marker);
  return {
    ok: true,
    marker,
    isFileInput,
    wasHidden,
    unhiddenAncestors,
    resolvedFromButton,
    tagName: el.tagName || ""
  };
}`;
}

export function buildRestoreUploadScript(marker: string): string {
  return `() => {
  const marker = ${JSON.stringify(marker)};
  const matched = [];
  const seen = new Set();
  const matchesMarker = (node) => {
    if (!node || typeof node.getAttribute !== "function") return false;
    return (
      node.getAttribute("data-any-use-upload-id") === marker ||
      node.getAttribute("data-any-use-upload-ancestor") === marker
    );
  };
  const add = (node) => {
    if (node && !seen.has(node) && matchesMarker(node)) {
      seen.add(node);
      matched.push(node);
    }
  };
  const sel = '[data-any-use-upload-id="' + marker + '"], [data-any-use-upload-ancestor="' + marker + '"]';
  if (typeof document.querySelectorAll === "function") {
    try {
      const list = document.querySelectorAll(sel);
      for (let i = 0; i < list.length; i += 1) add(list[i]);
    } catch {}
  }
  if (matched.length === 0 && typeof document.querySelector === "function") {
    try {
      add(document.querySelector('[data-any-use-upload-id="' + marker + '"]'));
    } catch {}
  }
  const root = document.body || document.documentElement;
  if (root) {
    const stack = [root];
    let visited = 0;
    while (stack.length > 0 && visited < 12000) {
      const cur = stack.pop();
      if (!cur || cur.nodeType !== 1) continue;
      visited += 1;
      if (matchesMarker(cur)) add(cur);
      if (cur.shadowRoot && cur.shadowRoot.children) {
        const sKids = Array.from(cur.shadowRoot.children);
        for (let i = sKids.length - 1; i >= 0; i -= 1) stack.push(sKids[i]);
      }
      if (cur.children) {
        const kids = Array.from(cur.children);
        for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
      }
    }
  }
  if (matched.length === 0) return { ok: true, restored: false };
  for (let i = 0; i < matched.length; i += 1) {
    const el = matched[i];
    let orig = null;
    try {
      const raw = el.getAttribute("data-any-use-upload-orig");
      if (raw) orig = JSON.parse(raw);
    } catch {}
    el.removeAttribute("data-any-use-upload-id");
    el.removeAttribute("data-any-use-upload-ancestor");
    el.removeAttribute("data-any-use-upload-orig");
    if (orig) {
      if (orig.style === null || orig.style === undefined) el.removeAttribute("style");
      else el.setAttribute("style", orig.style);
      if (orig.hidden) el.setAttribute("hidden", "");
      else el.removeAttribute("hidden");
      if (Object.prototype.hasOwnProperty.call(orig, "ariaHidden")) {
        if (orig.ariaHidden === null || orig.ariaHidden === undefined) el.removeAttribute("aria-hidden");
        else el.setAttribute("aria-hidden", orig.ariaHidden);
      }
      if (Object.prototype.hasOwnProperty.call(orig, "ariaLabel")) {
        if (orig.ariaLabel === null || orig.ariaLabel === undefined) el.removeAttribute("aria-label");
        else el.setAttribute("aria-label", orig.ariaLabel);
      }
      if (Object.prototype.hasOwnProperty.call(orig, "tabIndex")) {
        if (orig.tabIndex === null || orig.tabIndex === undefined) el.removeAttribute("tabindex");
        else el.setAttribute("tabindex", orig.tabIndex);
      }
    }
  }
  return matched.length > 1
    ? { ok: true, restored: true, restoredCount: matched.length }
    : { ok: true, restored: true };
}`;
}

/**
 * Lightweight DOM check for `wait --selector <css>`.
 * Matches visible elements (including inside open shadow roots), plus attached
 * `<input type="file">` controls. Avoids expensive full AXTree snapshots.
 */
export function buildDomSelectorCheckScript(selector: string): string {
  return `() => {
  const selector = ${JSON.stringify(selector)};
  ${RESOLVE_TARGET_SNIPPET}
  const deep = queryAllDeep(selector);
  if (deep.invalidSelector) return { ok: false, reason: "invalid_selector", message: deep.message };
  const list = deep.list || [];
  if (list.length === 0) return { ok: true, matched: false, visible: false };
  for (let i = 0; i < list.length; i += 1) {
    if (isVisibleElement(list[i])) return { ok: true, matched: true, visible: true };
  }
  if (list.some((el) => isFileInputNode(el) && el.isConnected !== false)) {
    return { ok: true, matched: true, visible: false };
  }
  return { ok: true, matched: false, visible: false };
}`;
}

export interface SomAnnotateRef {
  ref: string;
  key?: string;
  rect?: { x: number; y: number; width: number; height: number };
}

export const SOM_OVERLAY_ID = "__any_use_som_overlay__";

/**
 * Opt-in Set-of-Mark (SoM) overlay injector for `screenshot --annotate`.
 * Draws non-interactive numbered `@eN` boxes (`pointer-events: none; z-index: 2147483647`)
 * and must always be removed via `buildSomOverlayRemoveScript()` in a `finally` block.
 */
export function buildSomOverlayInjectScript(refs: readonly SomAnnotateRef[]): string {
  return `() => {
  const overlayId = ${JSON.stringify(SOM_OVERLAY_ID)};
  const refs = ${JSON.stringify(refs)};
  const existing = typeof document.getElementById === "function" ? document.getElementById(overlayId) : null;
  if (existing) {
    if (typeof existing.remove === "function") existing.remove();
    else if (existing.parentNode && typeof existing.parentNode.removeChild === "function") existing.parentNode.removeChild(existing);
  }
  const host = document.documentElement || document.body;
  if (!host || typeof document.createElement !== "function") return { ok: true, count: 0 };
  const container = document.createElement("div");
  container.setAttribute("id", overlayId);
  container.setAttribute("data-any-use-som", "true");
  if (container.style) {
    container.style.cssText = "position:fixed;top:0;left:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647;overflow:visible;";
  }
  let count = 0;
  for (let i = 0; i < refs.length; i += 1) {
    const item = refs[i];
    if (!item || typeof item.ref !== "string") continue;
    let rect = item.rect || null;
    if (typeof item.key === "string" && item.key.startsWith("dom:")) {
      const domId = item.key.slice(4);
      if (domId && typeof document.querySelector === "function") {
        const el = document.querySelector('[data-any-ref="' + domId.replace(/"/g, '\\\\"') + '"]');
        if (el && typeof el.getBoundingClientRect === "function") {
          const r = el.getBoundingClientRect();
          if (r && r.width > 0 && r.height > 0) {
            rect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
          }
        }
      }
    }
    if (!rect || rect.width <= 0 || rect.height <= 0) continue;
    const box = document.createElement("div");
    box.setAttribute("data-any-use-som-ref", item.ref);
    if (box.style) {
      box.style.cssText =
        "position:fixed;box-sizing:border-box;pointer-events:none;border:2px solid #e11d48;border-radius:3px;" +
        "left:" + Math.round(rect.x) + "px;top:" + Math.round(rect.y) + "px;" +
        "width:" + Math.round(rect.width) + "px;height:" + Math.round(rect.height) + "px;";
    }
    const tag = document.createElement("span");
    tag.textContent = item.ref;
    if (tag.style) {
      tag.style.cssText =
        "position:absolute;top:-16px;left:0;background:#e11d48;color:#fff;font:700 11px/14px monospace;" +
        "padding:1px 4px;border-radius:3px;white-space:nowrap;pointer-events:none;";
    }
    box.appendChild(tag);
    container.appendChild(box);
    count += 1;
  }
  host.appendChild(container);
  return { ok: true, count };
}`;
}

/** Remove the temporary Set-of-Mark overlay injected by `buildSomOverlayInjectScript`. */
export function buildSomOverlayRemoveScript(): string {
  return `() => {
  const overlayId = ${JSON.stringify(SOM_OVERLAY_ID)};
  const existing = typeof document.getElementById === "function" ? document.getElementById(overlayId) : null;
  if (!existing) return { ok: true, removed: false };
  if (typeof existing.remove === "function") existing.remove();
  else if (existing.parentNode && typeof existing.parentNode.removeChild === "function") {
    existing.parentNode.removeChild(existing);
  }
  return { ok: true, removed: true };
}`;
}
