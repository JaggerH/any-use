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
  role?: string;
  nth?: number;
}

export interface DomInteractiveCandidate {
  refId: string;
  role: string;
  name?: string;
  editable?: boolean;
  hidden?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
  tagName?: string;
  inTableCell?: boolean;
  rowIndex?: number;
  rowContext?: string;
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
  const nth =
    typeof target.nth === "number" && Number.isFinite(target.nth) && Number.isInteger(target.nth) && target.nth >= 0
      ? target.nth
      : undefined;
  return {
    ...(typeof target.selector === "string" && target.selector.trim() !== "" ? { selector: target.selector.trim() } : {}),
    ...(typeof target.text === "string" && target.text.trim() !== "" ? { text: target.text.trim() } : {}),
    ...(typeof target.label === "string" && target.label.trim() !== "" ? { label: target.label.trim() } : {}),
    ...(typeof target.placeholder === "string" && target.placeholder.trim() !== "" ? { placeholder: target.placeholder.trim() } : {}),
    ...(typeof target.near === "string" && target.near.trim() !== "" ? { near: target.near.trim() } : {}),
    ...(typeof target.role === "string" && target.role.trim() !== "" ? { role: target.role.trim().toLowerCase() } : {}),
    ...(nth !== undefined ? { nth } : {})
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
  const getClassString = (el) => {
    if (!el) return "";
    if (typeof el.className === "string") return el.className;
    if (typeof el.getAttribute === "function") {
      const cls = el.getAttribute("class");
      return typeof cls === "string" ? cls : "";
    }
    return "";
  };
  const hasTokenClass = (el, token) => {
    const cls = getClassString(el);
    if (!cls) return false;
    const parts = cls.split(/\\s+/);
    for (let i = 0; i < parts.length; i += 1) {
      if (parts[i] === token) return true;
    }
    return false;
  };
  const styleCache = new WeakMap();
  const getStyle = (el) => {
    if (!el || typeof window.getComputedStyle !== "function") return null;
    if (styleCache.has(el)) return styleCache.get(el);
    const s = window.getComputedStyle(el);
    styleCache.set(el, s);
    return s;
  };
  const inFixedCache = new WeakMap();
  const isInFixedTableOverlay = (el) => {
    if (!el) return false;
    if (inFixedCache.has(el)) return inFixedCache.get(el);
    let cur = el;
    let depth = 0;
    let found = false;
    while (cur && depth < 16) {
      if (inFixedCache.has(cur)) {
        found = inFixedCache.get(cur);
        break;
      }
      const cls = getClassString(cur);
      if (
        cls &&
        /(?:^|\\s)(?:el-table__fixed|el-table__fixed-right|el-table__fixed-left|el-table__fixed-body-wrapper|el-table-fixed-column--right|el-table-fixed-column--left|ant-table-fixed-right|ant-table-fixed-left|ant-table-cell-fix-right|ant-table-cell-fix-left|vxe-table--fixed-right-wrapper|vxe-table--fixed-left-wrapper|ivu-table-fixed|ivu-table-fixed-right)(?:\\s|$)/.test(
          cls
        )
      ) {
        found = true;
        break;
      }
      if (cur === document.body || cur === document.documentElement) break;
      cur = getParent(cur);
      depth += 1;
    }
    inFixedCache.set(el, found);
    return found;
  };
  const inBodyCache = new WeakMap();
  const isInTableBodyWrapper = (el) => {
    if (!el) return false;
    if (inBodyCache.has(el)) return inBodyCache.get(el);
    let cur = el;
    let depth = 0;
    let found = false;
    while (cur && depth < 16) {
      if (inBodyCache.has(cur)) {
        found = inBodyCache.get(cur);
        break;
      }
      const cls = getClassString(cur);
      if (cls && /(?:^|\\s)(?:el-table__body-wrapper|ant-table-body|vxe-table--body-wrapper|ivu-table-body)(?:\\s|$)/.test(cls)) {
        found = true;
        break;
      }
      if (cur === document.body || cur === document.documentElement) break;
      cur = getParent(cur);
      depth += 1;
    }
    inBodyCache.set(el, found);
    return found;
  };
  const isTableContainerNode = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "TABLE" || tag === "THEAD" || tag === "TBODY" || tag === "TFOOT" || tag === "TR" || tag === "TD" || tag === "TH") {
      return true;
    }
    const role = typeof el.getAttribute === "function" ? String(el.getAttribute("role") || "").trim().toLowerCase() : "";
    return (
      role === "table" ||
      role === "grid" ||
      role === "treegrid" ||
      role === "rowgroup" ||
      role === "row" ||
      role === "cell" ||
      role === "gridcell" ||
      role === "columnheader" ||
      role === "rowheader"
    );
  };
  const isTableCellWrapperNode = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (isTableContainerNode(el)) return true;
    return hasTokenClass(el, "cell") || hasTokenClass(el, "el-table__cell") || hasTokenClass(el, "ant-table-cell");
  };
  const findTableRowAndRoot = (el) => {
    let row = null;
    let tableRoot = null;
    let cur = el;
    let depth = 0;
    while (cur && depth < 20) {
      const tag = (cur.tagName || "").toUpperCase();
      const role = typeof cur.getAttribute === "function" ? String(cur.getAttribute("role") || "").trim().toLowerCase() : "";
      if (!row && (tag === "TR" || role === "row")) row = cur;
      const cls = getClassString(cur);
      if (!tableRoot && cls && /(?:^|\\s)(?:el-table|ant-table|ant-table-wrapper|vxe-table|ivu-table)(?:\\s|$)/.test(cls)) {
        tableRoot = cur;
      }
      if (row && tableRoot) break;
      if (cur === document.body || cur === document.documentElement) break;
      cur = getParent(cur);
      depth += 1;
    }
    let rowIndex = -1;
    if (row) {
      const rp = getParent(row);
      if (rp) {
        const sibs = getChildren(rp).filter((c) => {
          const ct = (c.tagName || "").toUpperCase();
          const cr = typeof c.getAttribute === "function" ? String(c.getAttribute("role") || "").trim().toLowerCase() : "";
          return ct === "TR" || cr === "row";
        });
        rowIndex = sibs.indexOf(row);
      }
    }
    return { row, rowIndex, tableRoot };
  };
  const isClippedByScrollContainer = (el, box) => {
    if (!el || !box || box.width <= 0 || box.height <= 0) return false;
    let cur = getParent(el);
    let depth = 0;
    while (cur && depth < 16) {
      const tag = (cur.tagName || "").toUpperCase();
      if (tag === "BODY" || tag === "HTML") break;
      const st = getStyle(cur);
      if (st) {
        const ovX = st.overflowX || st.overflow || "";
        const ovY = st.overflowY || st.overflow || "";
        const clipsX = ovX === "hidden" || ovX === "auto" || ovX === "scroll" || ovX === "clip";
        const clipsY = ovY === "hidden" || ovY === "auto" || ovY === "scroll" || ovY === "clip";
        if (clipsX || clipsY) {
          const cr = getBox(cur);
          if (cr.width > 0 && cr.height > 0) {
            if (clipsX && (box.right <= cr.left + 1 || box.left >= cr.right - 1)) return true;
            if (clipsY && (box.bottom <= cr.top + 1 || box.top >= cr.bottom - 1)) return true;
          }
        }
      }
      cur = getParent(cur);
      depth += 1;
    }
    return false;
  };
  const isHiddenBySelfOrAncestor = (el) => {
    if (!el || el.isConnected === false) return true;
    let cur = el;
    let depth = 0;
    while (cur && depth < 24) {
      if (typeof cur.hasAttribute === "function" && cur.hasAttribute("hidden")) return true;
      const tag = (cur.tagName || "").toUpperCase();
      if ((tag === "TD" || tag === "TH") && hasTokenClass(cur, "is-hidden")) return true;
      const style = getStyle(cur);
      if (style) {
        if (style.display === "none" || style.visibility === "hidden") return true;
        const op = parseFloat(style.opacity || "1");
        if (!Number.isNaN(op) && op <= 0) return true;
      }
      if (cur === document.body || cur === document.documentElement) break;
      cur = getParent(cur);
      depth += 1;
    }
    return false;
  };
  const isVisibleElement = (el) => {
    if (isHiddenBySelfOrAncestor(el)) return false;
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
  let allElementsCache = null;
  const getAllElements = () => {
    if (allElementsCache === null) allElementsCache = collectAllElements();
    return allElementsCache;
  };
  const selectorDirectCache = new Map();
  const queryDirect = (sel) => {
    if (selectorDirectCache.has(sel)) return selectorDirectCache.get(sel);
    let list;
    try {
      list = typeof document.querySelectorAll === "function" ? Array.from(document.querySelectorAll(sel)) : [];
    } catch (err) {
      const res = {
        invalidSelector: true,
        message: err && typeof err.message === "string" ? err.message : String(err)
      };
      selectorDirectCache.set(sel, res);
      return res;
    }
    const res = { list };
    selectorDirectCache.set(sel, res);
    return res;
  };
  const selectorDeepCache = new Map();
  const queryAllDeep = (sel, preCollectedAll) => {
    if (selectorDeepCache.has(sel)) return selectorDeepCache.get(sel);
    const directRes = queryDirect(sel);
    if (directRes.invalidSelector) {
      selectorDeepCache.set(sel, directRes);
      return directRes;
    }
    const direct = directRes.list || [];
    const seen = new Set(direct);
    const results = [...direct];
    const all = Array.isArray(preCollectedAll) ? preCollectedAll : getAllElements();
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
    const out = { list: results };
    selectorDeepCache.set(sel, out);
    return out;
  };
  const findBySelector = (sel, actionHint) => {
    const directRes = queryDirect(sel);
    if (directRes.invalidSelector) return directRes;
    let list = directRes.list || [];
    if (list.length === 0) {
      const deep = queryAllDeep(sel);
      if (deep.invalidSelector) return deep;
      list = deep.list || [];
    }
    if (!list || list.length === 0) return { el: null, matchCount: 0, hasAlternateCandidates: false };
    const hasAlternateCandidates = list.length > 1;
    if (list.length === 1) {
      return { el: list[0], matchCount: 1, matchedIndex: 0, hasAlternateCandidates: false };
    }
    if (actionHint === "upload") {
      const vis = list.filter((el) => isVisibleElement(el));
      const pool = vis.length > 0 ? vis : list;
      return { el: pool[0], matchCount: pool.length, matchedIndex: 0, hasAlternateCandidates };
    }
    const hitPool = filterHitTestableCandidates(list);
    if (hitPool.length > 0) {
      return { el: hitPool[0], matchCount: hitPool.length, matchedIndex: 0, hasAlternateCandidates: hitPool.length > 1 };
    }
    const vis = list.filter((el) => isVisibleElement(el));
    if (vis.length > 0) {
      return { el: vis[0], matchCount: vis.length, matchedIndex: 0, hasAlternateCandidates: vis.length > 1 };
    }
    return { el: list[0], matchCount: list.length, matchedIndex: 0, hasAlternateCandidates };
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
    const style = getStyle(el);
    if (style && style.cursor === "pointer") {
      const parent = getParent(el);
      const pStyle = parent ? getStyle(parent) : null;
      if (!pStyle || pStyle.cursor !== "pointer") return true;
      // Leaf action element inside a table cell when the enclosing row/cell also sets cursor:pointer.
      if (tag !== "TR" && tag !== "TD" && tag !== "TH" && tag !== "TABLE" && tag !== "TBODY") {
        const kids = getChildren(el);
        const hasChildWithText = kids.some((k) => normText(k.innerText || k.textContent || "") !== "");
        if (!hasChildWithText) {
          let anc = parent;
          for (let d = 0; d < 8 && anc; d += 1) {
            const aTag = (anc.tagName || "").toUpperCase();
            if (aTag === "TD" || aTag === "TH") return true;
            const aRole = typeof anc.getAttribute === "function" ? String(anc.getAttribute("role") || "").toLowerCase() : "";
            if (aRole === "cell" || aRole === "gridcell") return true;
            if (aTag === "TR" || aTag === "BODY" || aTag === "HTML") break;
            anc = getParent(anc);
          }
        }
      }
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
    const baseText = normLower(elementText(el));
    const isSemanticClickable = (node) => {
      if (!node || node.nodeType !== 1) return false;
      const nTag = (node.tagName || "").toUpperCase();
      if (nTag === "BUTTON" || nTag === "OPTION" || (nTag === "A" && typeof node.hasAttribute === "function" && node.hasAttribute("href"))) {
        return true;
      }
      const nRole = typeof node.getAttribute === "function" ? String(node.getAttribute("role") || "").trim().toLowerCase() : "";
      if (nRole !== "" && INTERACTIVE_ROLE_SET.has(nRole)) return true;
      if (typeof node.hasAttribute === "function" && (node.hasAttribute("onclick") || (node.hasAttribute("tabindex") && parseInt(node.getAttribute("tabindex") || "", 10) >= 0))) {
        return true;
      }
      return false;
    };
    let cur = el;
    for (let depth = 0; depth < 6 && cur; depth += 1) {
      const cTag = (cur.tagName || "").toUpperCase();
      if (cTag === "BODY" || cTag === "HTML") break;
      if (cur !== el && isTableContainerNode(cur)) break;
      if (isSemanticClickable(cur)) return cur;
      const style = getStyle(cur);
      if (style && style.cursor === "pointer") {
        // First check if a close ancestor is a semantic native/ARIA clickable control with matching text.
        let sem = getParent(cur);
        for (let sh = 0; sh < 3 && sem; sh += 1) {
          const sTag = (sem.tagName || "").toUpperCase();
          if (sTag === "BODY" || sTag === "HTML" || isTableCellWrapperNode(sem)) break;
          if (isSemanticClickable(sem)) {
            if (!baseText || normLower(elementText(sem)) === baseText) return sem;
            break;
          }
          sem = getParent(sem);
        }
        // Climb a contiguous cursor:pointer wrapper chain with identical text, stopping before
        // table containers (TD/TH/TR/TABLE/.cell) and—inside table cells—never climbing from a
        // clickable <span>/<a> into a generic <div> container.
        const curInTable = findTableRowAndRoot(cur).row !== null;
        let topPtr = cur;
        let p = getParent(topPtr);
        let hops = 0;
        while (p && hops < 4) {
          const pTag = (p.tagName || "").toUpperCase();
          if (pTag === "BODY" || pTag === "HTML" || isTableCellWrapperNode(p)) break;
          const pStyle = getStyle(p);
          if (!pStyle || pStyle.cursor !== "pointer") break;
          if (baseText !== "" && normLower(elementText(p)) !== baseText) break;
          if (curInTable && (topPtr.tagName || "").toUpperCase() === "SPAN" && pTag === "DIV") break;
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
  const getElementRole = (el) => {
    if (!el || el.nodeType !== 1) return "";
    const explicit = typeof el.getAttribute === "function" ? String(el.getAttribute("role") || "").trim().toLowerCase() : "";
    if (explicit !== "") return explicit;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "BUTTON") return "button";
    if (tag === "A" && typeof el.hasAttribute === "function" && el.hasAttribute("href")) return "link";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "SELECT") return "combobox";
    if (tag === "OPTION") return "option";
    if (tag === "TR") return "row";
    if (tag === "TD") return "cell";
    if (tag === "TH") return "columnheader";
    if (tag === "LI") return "listitem";
    if (tag === "IMG") return "img";
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "INPUT") {
      const t = String(el.type || "text").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "submit" || t === "button" || t === "reset" || t === "image") return "button";
      if (t === "search") return "searchbox";
      if (t === "number") return "spinbutton";
      if (t === "range") return "slider";
      if (t !== "hidden" && t !== "file") return "textbox";
    }
    if (isContentEditableNode(el)) return "textbox";
    if (isInteractiveEl(el)) return "clickable";
    return "";
  };
  const hitMatchesTarget = (hit, el) => {
    if (!hit || !el) return false;
    if (hit === el || isDescendantOf(hit, el)) return true;
    if (isDescendantOf(el, hit)) {
      const hTag = (hit.tagName || "").toUpperCase();
      if (hTag === "BODY" || hTag === "HTML") return false;
      const elBox = getBox(el);
      const hitBox = getBox(hit);
      const elArea = elBox.width * elBox.height;
      const hitArea = hitBox.width * hitBox.height;
      const elStyle = getStyle(el);
      if (elStyle && elStyle.pointerEvents === "none") return true;
      if (elArea > 0 && hitArea > 0 && hitArea <= elArea * 2.5 && isInteractiveEl(hit)) return true;
    }
    return false;
  };
  const probeHitPoint = (el) => {
    const box = getBox(el);
    const cx = Math.round(box.cx);
    const cy = Math.round(box.cy);
    if (box.width <= 0 || box.height <= 0) {
      return { hitTestable: false, occluded: true, hitChecked: false, x: cx, y: cy, inView: false, hitEl: null };
    }
    const vw = window.innerWidth || (document.documentElement ? document.documentElement.clientWidth : 0) || 0;
    const vh = window.innerHeight || (document.documentElement ? document.documentElement.clientHeight : 0) || 0;
    const inView = box.cx >= 0 && box.cy >= 0 && (vw === 0 || box.cx <= vw) && (vh === 0 || box.cy <= vh);
    const hasEfp = typeof document.elementFromPoint === "function";
    const hasEsfp = typeof document.elementsFromPoint === "function";
    if (!hasEfp && !hasEsfp) {
      return { hitTestable: true, occluded: false, hitChecked: false, x: cx, y: cy, inView, hitEl: null };
    }
    if (!inView) {
      return { hitTestable: true, occluded: false, hitChecked: false, x: cx, y: cy, inView: false, hitEl: null };
    }
    const topAt = (px, py) => {
      if (hasEfp) {
        const direct = document.elementFromPoint(px, py);
        if (direct) return direct;
      }
      if (hasEsfp) {
        const stack = document.elementsFromPoint(px, py);
        if (Array.isArray(stack) && stack.length > 0) return stack[0] || null;
      }
      return null;
    };
    const insetX = Math.min(box.width * 0.25, 12);
    const insetY = Math.min(box.height * 0.25, 8);
    const points = [
      [box.cx, box.cy],
      [box.left + insetX, box.cy],
      [box.right - insetX, box.cy],
      [box.cx, box.top + insetY],
      [box.cx, box.bottom - insetY]
    ];
    let centerHit = null;
    for (let i = 0; i < points.length; i += 1) {
      const px = points[i][0];
      const py = points[i][1];
      if (px < 0 || py < 0 || (vw > 0 && px > vw) || (vh > 0 && py > vh)) continue;
      const hit = topAt(px, py);
      if (i === 0) centerHit = hit;
      if (hitMatchesTarget(hit, el)) {
        return {
          hitTestable: true,
          occluded: false,
          hitChecked: true,
          x: Math.round(px),
          y: Math.round(py),
          inView: true,
          hitEl: hit
        };
      }
    }
    return {
      hitTestable: false,
      occluded: true,
      hitChecked: true,
      x: cx,
      y: cy,
      inView: true,
      hitEl: centerHit
    };
  };
  const sameRectApprox = (a, b) =>
    Math.abs(a.left - b.left) <= 6 &&
    Math.abs(a.top - b.top) <= 6 &&
    Math.abs(a.width - b.width) <= 10 &&
    Math.abs(a.height - b.height) <= 10;
  const dedupePreferInnermost = (list) => {
    if (!list || list.length <= 1) return list || [];
    const memberSet = new Set(list);
    const dropped = new Set();
    const textCache = new WeakMap();
    const cachedText = (node) => {
      if (textCache.has(node)) return textCache.get(node);
      const t = normLower(elementText(node));
      textCache.set(node, t);
      return t;
    };
    for (let i = 0; i < list.length; i += 1) {
      const other = list[i];
      let cur = getParent(other);
      let depth = 0;
      while (cur && depth < 64) {
        if (memberSet.has(cur) && !dropped.has(cur)) {
          if (isTableContainerNode(cur)) {
            dropped.add(cur);
          } else {
            const tCur = cachedText(cur);
            if (tCur !== "" && cachedText(other) === tCur) {
              dropped.add(cur);
            }
          }
        }
        if (cur === document.body || cur === document.documentElement) break;
        cur = getParent(cur);
        depth += 1;
      }
    }
    return dropped.size === 0 ? list : list.filter((el) => !dropped.has(el));
  };
  const filterHitTestableCandidates = (candidates) => {
    const visible = candidates.filter((el) => isVisibleElement(el));
    if (visible.length === 0) return [];
    const deduped = visible.length > 1 ? dedupePreferInnermost(visible) : visible;
    const nonOccluded = [];
    let hasAnyFixed = false;
    for (let i = 0; i < deduped.length; i += 1) {
      const el = deduped[i];
      const box = getBox(el);
      if (isClippedByScrollContainer(el, box)) continue;
      const probe = probeHitPoint(el);
      if (probe.hitChecked && probe.occluded) continue;
      const inFixed = isInFixedTableOverlay(el);
      const inBody = inFixed ? false : isInTableBodyWrapper(el);
      if (inFixed) hasAnyFixed = true;
      const meta = inFixed || inBody ? findTableRowAndRoot(el) : { tableRoot: null, rowIndex: -1 };
      nonOccluded.push({
        el,
        box,
        inFixed,
        inBody,
        tableRoot: meta.tableRoot,
        rowIndex: meta.rowIndex,
        normText: null
      });
    }
    if (nonOccluded.length <= 1 || !hasAnyFixed) return nonOccluded.map((v) => v.el);
    // Drop underlying table body clones shadowed by a fixed-column overlay clone
    // (works when off-viewport AND when horizontally scrolled to a different x offset).
    const getItemText = (item) => {
      if (item.normText === null) item.normText = normLower(elementText(item.el));
      return item.normText;
    };
    const fixedItems = nonOccluded.filter((v) => v.inFixed);
    return nonOccluded
      .filter((item) => {
        if (!item.inBody || item.inFixed) return true;
        const itemText = getItemText(item);
        return !fixedItems.some((f) => {
          if (sameRectApprox(item.box, f.box)) return true;
          const fText = getItemText(f);
          if (
            item.tableRoot !== null &&
            item.tableRoot === f.tableRoot &&
            (item.rowIndex >= 0 && item.rowIndex === f.rowIndex || Math.abs(item.box.top - f.box.top) <= 12) &&
            (itemText === fText || itemText === "" || fText === "")
          ) {
            return true;
          }
          if (
            itemText !== "" &&
            itemText === fText &&
            Math.abs(item.box.top - f.box.top) <= 10
          ) {
            return true;
          }
          return false;
        });
      })
      .map((v) => v.el);
  };
  const rankByAnchors = (candidates, anchors) => {
    if (!anchors || anchors.length === 0) return candidates;
    return candidates
      .map((cand, idx) => {
        const cb = controlBox(cand);
        let bestScore = Infinity;
        for (let j = 0; j < anchors.length; j += 1) {
          const ab = getBox(anchors[j]);
          const d = rectDist(cb, ab);
          const cd = centerDist(cb, ab);
          const score = d * 1000 + cd;
          if (score < bestScore) bestScore = score;
        }
        return { cand, idx, score: bestScore };
      })
      .sort((a, b) => (a.score !== b.score ? a.score - b.score : a.idx - b.idx))
      .map((item) => item.cand);
  };
  const selectCandidate = (candidates, anchors, nth, actionHint) => {
    const pool =
      actionHint === "upload"
        ? candidates
        : filterHitTestableCandidates(candidates);
    if (pool.length === 0) return { el: null, matchCount: 0 };
    const ordered = rankByAnchors(pool, anchors);
    const idx = typeof nth === "number" ? nth : 0;
    if (idx < 0 || idx >= ordered.length) {
      return { el: null, reason: "nth_out_of_range", matchCount: ordered.length, nth: idx };
    }
    return { el: ordered[idx], matchCount: ordered.length, matchedIndex: idx };
  };
  const pickClosestToAnchors = (candidates, anchors) => {
    const ordered = rankByAnchors(candidates, anchors);
    return ordered.length > 0 ? ordered[0] : null;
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
    const hasRole = typeof locator.role === "string" && locator.role.length > 0;
    const hasNth = typeof locator.nth === "number" && Number.isInteger(locator.nth) && locator.nth >= 0;
    const nth = hasNth ? locator.nth : undefined;
    const wantedRole = hasRole ? normLower(locator.role) : "";
    const filterByRole = (list) => {
      if (!hasRole) return list;
      return list.filter((el) => getElementRole(el) === wantedRole);
    };

    // Fast path: plain CSS selector without any semantic/proximity/role/nth locator.
    if (hasSel && !hasText && !hasLabel && !hasPlaceholder && !hasNear && !hasRole && !hasNth) {
      return findBySelector(locator.selector, actionHint);
    }

    let nearAnchors = null;
    if (hasNear) {
      const all = getAllElements();
      const foundNear = findDeepestTextMatches(all, locator.near, false);
      const rawNear = foundNear.exact.length > 0 ? foundNear.exact : foundNear.partial;
      const visibleNear = filterHitTestableCandidates(rawNear);
      nearAnchors = visibleNear.length > 0 ? visibleNear : rawNear;
      if (nearAnchors.length === 0) return { el: null, detail: "near_not_found" };
    }

    // Mode 1: CSS selector (+ optional role / text / near / nth disambiguator)
    if (hasSel) {
      const filterSelectorMatches = (rawList) => {
        let filtered = rawList;
        if (hasRole) filtered = filterByRole(filtered);
        if (hasText) {
          const needle = normLower(locator.text);
          const exact = filtered.filter((el) => normLower(elementText(el)) === needle);
          filtered = exact.length > 0 ? exact : filtered.filter((el) => normLower(elementText(el)).includes(needle));
        }
        return filtered;
      };
      const directRes = queryDirect(locator.selector);
      if (directRes.invalidSelector) return directRes;
      let list = filterSelectorMatches(directRes.list || []);
      // Only traverse the full DOM for shadow roots when direct light-DOM matches
      // cannot satisfy the query (empty or fewer matches than requested --nth).
      if (list.length === 0 || (hasNth && list.length <= nth)) {
        const deep = queryAllDeep(locator.selector, allElementsCache);
        if (deep.invalidSelector) return deep;
        list = filterSelectorMatches(deep.list || []);
      }
      if (list.length === 0) return { el: null, matchCount: 0, hasAlternateCandidates: false };
      if (actionHint === "upload") {
        const vis = list.filter((el) => isVisibleElement(el));
        return selectCandidate(vis.length > 0 ? vis : list, nearAnchors, nth, actionHint);
      }
      const selected = selectCandidate(list, nearAnchors, nth, actionHint);
      if (selected.el || selected.reason === "nth_out_of_range") return selected;
      // Fallback when all matches were hidden/off-screen and no nth was requested
      if (!hasNth) return { el: list[0], matchCount: list.length, matchedIndex: 0, hasAlternateCandidates: list.length > 1 };
      return selected;
    }

    const all = getAllElements();

    // Mode 2: Semantic label (<label>, aria-label, aria-labelledby, or visual proximity <= 120px)
    if (hasLabel) {
      const needle = stripLabelDecor(locator.label);
      const exactDirect = [];
      const partialDirect = [];
      const seenDirect = new Set();
      const pushDirect = (el, exact) => {
        if (!el || seenDirect.has(el)) return;
        if (actionHint !== "upload" && !isVisibleElement(el)) return;
        if (hasRole && getElementRole(el) !== wantedRole) return;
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
        return selectCandidate(directPool, nearAnchors, nth, actionHint);
      }

      // Visual proximity fallback for unlinked Vue/React form labels:
      const labelMatches = findDeepestTextMatches(all, locator.label, true);
      const labelAnchors = (labelMatches.exact.length > 0 ? labelMatches.exact : labelMatches.partial)
        .filter((el) => !isEditableControl(el));
      if (labelAnchors.length > 0) {
        const controls = filterByRole(collectCandidateControls(all, actionHint));
        const scored = [];
        const seenCtrl = new Map();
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
            const prev = seenCtrl.get(ctrl);
            if (prev === undefined || score < prev) seenCtrl.set(ctrl, score);
          }
        }
        for (const [ctrl, score] of seenCtrl.entries()) scored.push({ ctrl, score });
        scored.sort((a, b) => a.score - b.score);
        if (scored.length > 0) {
          const ordered = scored.map((s) => s.ctrl);
          return selectCandidate(ordered, null, nth, actionHint);
        }
      }
      return { el: null, matchCount: 0 };
    }

    // Mode 3: Semantic placeholder ([placeholder], [data-placeholder], or custom SPA placeholder text)
    if (hasPlaceholder) {
      const needle = normLower(locator.placeholder);
      const exactAttr = [];
      const partialAttr = [];
      for (let i = 0; i < all.length; i += 1) {
        const el = all[i];
        if (!isVisibleElement(el)) continue;
        if (hasRole && getElementRole(el) !== wantedRole) continue;
        const ph = typeof el.getAttribute === "function"
          ? normLower(el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || "")
          : "";
        if (!ph) continue;
        if (ph === needle) exactAttr.push(el);
        else if (ph.includes(needle)) partialAttr.push(el);
      }
      const attrPool = exactAttr.length > 0 ? exactAttr : partialAttr;
      if (attrPool.length > 0) {
        return selectCandidate(attrPool, nearAnchors, nth, actionHint);
      }
      const textFound = findDeepestTextMatches(all, locator.placeholder, false);
      const rawPool = textFound.exact.length > 0 ? textFound.exact : textFound.partial;
      if (rawPool.length > 0) {
        const promoted = [];
        const seen = new Set();
        for (let i = 0; i < rawPool.length; i += 1) {
          const target = promoteToClickable(rawPool[i]);
          if (target && !seen.has(target)) {
            if (hasRole && getElementRole(target) !== wantedRole) continue;
            seen.add(target);
            promoted.push(target);
          }
        }
        if (actionHint === "fill" || actionHint === "type") {
          const editables = promoted.filter((el) => isEditableControl(el));
          if (editables.length > 0) return selectCandidate(editables, nearAnchors, nth, actionHint);
        }
        return selectCandidate(promoted, nearAnchors, nth, actionHint);
      }
      return { el: null, matchCount: 0 };
    }

    // Mode 4: Visible text match (exact preferred over substring; prefers clickable/interactive & topmost hit-testable)
    if (hasText) {
      const found = findDeepestTextMatches(all, locator.text, false);
      const rankPool = (list) => {
        const hitFirst = filterHitTestableCandidates(list);
        const source = hitFirst.length > 0 ? hitFirst : list;
        const interactive = [];
        const fallback = [];
        const seen = new Set();
        for (let i = 0; i < source.length; i += 1) {
          const rawEl = source[i];
          const target = promoteToClickable(rawEl);
          // Never promote a table cell action span up to a table container (TD/TH/TR/TABLE/cell)
          // or to a wider container with extra text when the leaf itself is hit-testable.
          const rawTextNorm = normLower(elementText(rawEl));
          const targetTextNorm = target ? normLower(elementText(target)) : "";
          const chosen =
            target &&
            target !== rawEl &&
            (isTableCellWrapperNode(target) || (rawTextNorm !== "" && targetTextNorm !== rawTextNorm))
              ? rawEl
              : target;
          if (!chosen || seen.has(chosen)) continue;
          if (hasRole && getElementRole(chosen) !== wantedRole && getElementRole(rawEl) !== wantedRole) continue;
          const finalEl = hasRole && getElementRole(chosen) !== wantedRole ? rawEl : chosen;
          if (seen.has(finalEl)) continue;
          seen.add(finalEl);
          if (isInteractiveEl(finalEl)) interactive.push(finalEl);
          else fallback.push(finalEl);
        }
        return interactive.length > 0 ? interactive : fallback;
      };
      const exactPool = rankPool(found.exact);
      if (exactPool.length > 0) return selectCandidate(exactPool, nearAnchors, nth, actionHint);
      const partialPool = rankPool(found.partial);
      if (partialPool.length > 0) return selectCandidate(partialPool, nearAnchors, nth, actionHint);
      return { el: null, matchCount: 0 };
    }

    // Mode 4.5: Semantic role locator (--role <role>, optionally combined with --near / --nth)
    if (hasRole) {
      const roleMatches = [];
      for (let i = 0; i < all.length; i += 1) {
        const el = all[i];
        const tag = (el.tagName || "").toUpperCase();
        if (tag === "HTML" || tag === "BODY" || tag === "HEAD" || tag === "SCRIPT" || tag === "STYLE") continue;
        if (!isVisibleElement(el)) continue;
        if (getElementRole(el) === wantedRole) roleMatches.push(el);
      }
      if (roleMatches.length > 0) {
        return selectCandidate(roleMatches, nearAnchors, nth, actionHint);
      }
      return { el: null, matchCount: 0 };
    }

    // Mode 5: Proximity anchor only (--near "<text>")
    if (hasNear && nearAnchors) {
      const controls = collectCandidateControls(all, actionHint);
      const scored = [];
      const seenCtrl = new Map();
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
          const prev = seenCtrl.get(ctrl);
          if (prev === undefined || score < prev) seenCtrl.set(ctrl, score);
        }
      }
      for (const [ctrl, score] of seenCtrl.entries()) scored.push({ ctrl, score });
      scored.sort((a, b) => a.score - b.score);
      if (scored.length > 0) {
        return selectCandidate(scored.map((s) => s.ctrl), null, nth, actionHint);
      }
      // Fallback: if the anchor itself is inside a clickable container, promote it.
      const promotedAnchors = [];
      const seenP = new Set();
      for (let i = 0; i < nearAnchors.length; i += 1) {
        const promoted = promoteToClickable(nearAnchors[i]);
        if (promoted && isInteractiveEl(promoted) && !seenP.has(promoted)) {
          seenP.add(promoted);
          promotedAnchors.push(promoted);
        }
      }
      if (promotedAnchors.length > 0) return selectCandidate(promotedAnchors, null, nth, actionHint);
      return { el: null, matchCount: 0 };
    }

    return { el: null, matchCount: 0 };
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
  const collectVisibleDomText = (root, maxLen = 8000) => {
    if (!root) return "";
    const parts = [];
    let totalLen = 0;
    const isClipHidden = (el, st) => {
      if (!st) return false;
      const clip = String(st.clip || "").replace(/\\s+/g, "");
      if (clip === "rect(0px,0px,0px,0px)" || clip === "rect(0,0,0,0)") return true;
      const cp = String(st.clipPath || "").replace(/\\s+/g, "").toLowerCase();
      if (cp === "inset(50%)" || cp === "inset(100%)") return true;
      const ov = String(st.overflow || "");
      const ovX = String(st.overflowX || ov);
      const ovY = String(st.overflowY || ov);
      if (ovX === "hidden" || ovX === "clip" || ovY === "hidden" || ovY === "clip") {
        const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
        if (r && (r.width <= 1 || r.height <= 1)) return true;
      }
      return false;
    };
    const isContainerVisible = (el) => {
      if (!el || el.nodeType !== 1 || el.isConnected === false) return false;
      if (typeof el.hasAttribute === "function" && el.hasAttribute("hidden")) return false;
      const tag = (el.tagName || "").toUpperCase();
      if (
        tag === "SCRIPT" ||
        tag === "STYLE" ||
        tag === "NOSCRIPT" ||
        tag === "TEMPLATE" ||
        tag === "HEAD" ||
        tag === "TEXTAREA" ||
        tag === "INPUT"
      ) {
        return false;
      }
      const st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
      if (st) {
        if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse") return false;
        const op = parseFloat(st.opacity || "1");
        if (!Number.isNaN(op) && op <= 0) return false;
        if (isClipHidden(el, st)) return false;
      }
      return true;
    };
    const hasVisibleTextBox = (el) => {
      const st = typeof window.getComputedStyle === "function" ? window.getComputedStyle(el) : null;
      if (st && st.display === "contents") return true;
      const r = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      if (!r) return true;
      if (r.width <= 1 || r.height <= 1) return false;
      const right = typeof r.right === "number" ? r.right : r.left + r.width;
      const bottom = typeof r.bottom === "number" ? r.bottom : r.top + r.height;
      if (right <= -100 || bottom <= -100) return false;
      return true;
    };
    const walk = (el, depth) => {
      if (!el || depth > 40 || totalLen >= maxLen) return;
      if (el.nodeType !== 1) return;
      if (!isContainerVisible(el)) return;
      if (el.shadowRoot && el.shadowRoot.children) {
        const sKids = Array.from(el.shadowRoot.children);
        for (let i = 0; i < sKids.length && totalLen < maxLen; i += 1) {
          walk(sKids[i], depth + 1);
        }
      }
      if (el.childNodes && el.childNodes.length > 0) {
        let directText = "";
        const kids = el.childNodes;
        for (let i = 0; i < kids.length && totalLen < maxLen; i += 1) {
          const child = kids[i];
          if (!child) continue;
          if (child.nodeType === 3) {
            const t = String(child.nodeValue || child.textContent || "").trim();
            if (t) directText += (directText ? " " : "") + t;
          } else if (child.nodeType === 1) {
            if (directText && hasVisibleTextBox(el)) {
              parts.push(directText);
              totalLen += directText.length + 1;
            }
            directText = "";
            walk(child, depth + 1);
          }
        }
        if (directText && hasVisibleTextBox(el)) {
          parts.push(directText);
          totalLen += directText.length + 1;
        }
      } else if (el.children && el.children.length > 0) {
        for (let i = 0; i < el.children.length && totalLen < maxLen; i += 1) {
          walk(el.children[i], depth + 1);
        }
      } else {
        const raw =
          typeof el.innerText === "string" && el.innerText.length > 0
            ? el.innerText
            : (typeof el.textContent === "string" ? el.textContent : "");
        const t = raw.trim();
        if (t && hasVisibleTextBox(el)) {
          parts.push(t);
          totalLen += t.length + 1;
        }
      }
    };
    walk(root, 0);
    return parts.join(" ").replace(/\\s+/g, " ").trim().slice(0, maxLen);
  };
  const detectVisibleChallenge = (preCollectedElements) => {
    const pageUrl =
      typeof location === "object" && location && typeof location.href === "string"
        ? location.href
        : "";
    const pageTitle =
      typeof document === "object" && document && typeof document.title === "string"
        ? document.title
        : "";
    let cachedVisibleBodyText = null;
    const getVisibleBodyText = () => {
      if (cachedVisibleBodyText === null) {
        const root = typeof document === "object" && document ? (document.body || document.documentElement) : null;
        cachedVisibleBodyText = collectVisibleDomText(root, 5000);
      }
      return cachedVisibleBodyText;
    };
    const makeResult = (provider, signal) => ({
      provider,
      signal,
      url: pageUrl,
      title: pageTitle
    });
    const turnstileTokenPresent = (() => {
      try {
        if (typeof document !== "undefined" && document && typeof document.querySelectorAll === "function") {
          const nodes = document.querySelectorAll(
            'input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]'
          );
          for (let i = 0; i < nodes.length; i += 1) {
            if (nodes[i] && typeof nodes[i].value === "string" && nodes[i].value.length > 0) return true;
          }
        }
        if (typeof window !== "undefined" && window && window.turnstile && typeof window.turnstile.getResponse === "function") {
          const resp = window.turnstile.getResponse();
          if (resp && String(resp).length > 0) return true;
        }
      } catch (e) {}
      return false;
    })();
    const hasTurnstileInput = (() => {
      try {
        if (typeof document === "undefined" || !document || typeof document.querySelector !== "function") {
          return false;
        }
        return document.querySelector(
          'input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]'
        ) !== null;
      } catch (e) {
        return false;
      }
    })();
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
        if (!turnstileTokenPresent && srcLower.includes("challenges.cloudflare.com") && isVisibleBox(el)) {
          return makeResult("cloudflare_turnstile", 'iframe[src*="challenges.cloudflare.com"]');
        }
        if (!turnstileTokenPresent && srcLower.includes("turnstile") && isVisibleBox(el)) {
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
      if (!turnstileTokenPresent && hasClass(cls, "cf-turnstile") && isVisibleBox(el)) {
        return makeResult("cloudflare_turnstile", ".cf-turnstile");
      }
      if (!turnstileTokenPresent && id.startsWith("cf-chl-widget") && isVisibleBox(el)) {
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
      if (
        !turnstileTokenPresent &&
        hasTurnstileInput &&
        (/^(?:请稍候|please wait)[.…。!！?？]*$/i.test(trimmedTitle) ||
          /(?:正在进行安全验证|验证您是真人|正在进行人机验证|verify you are human)/i.test(getVisibleBodyText()))
      ) {
        return makeResult("cloudflare_turnstile", 'input[name="cf-turnstile-response"]');
      }
    if (trimmedTitle) {
      if (
        /^(?:请稍候|please wait)[.…。!！?？]*$/i.test(trimmedTitle) &&
        /(?:验证您是真人|verify you are human|performing security verification|正在验证您的浏览器|checking your browser)/i.test(getVisibleBodyText())
      ) {
        return makeResult("cloudflare_turnstile", "title:" + trimmedTitle);
      }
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

/**
 * Read-only DOM visibility verifier for AXTree `text:*` challenge matches.
 * Confirms whether an AXTree-matched challenge phrase (such as `text:验证您是真人`
 * or `text:Verify you are human`) corresponds to a genuinely visible challenge
 * widget/iframe/container or visibly rendered DOM text — suppressing false
 * positives caused by hidden/0x0/collapsed background containers or iframes.
 */
export function buildDomVerifyTextChallengeScript(signal: string): string {
  return `() => {
  const signal = ${JSON.stringify(signal)};
  ${DETECT_VISIBLE_CHALLENGE_SNIPPET}
  const domChallenge = detectVisibleChallenge();
  if (domChallenge !== null) {
    return { ok: true, verified: true, reason: "visible_dom_challenge", challenge: domChallenge };
  }
  const turnstileSolved = (() => {
    try {
      if (typeof document !== "undefined" && document && typeof document.querySelectorAll === "function") {
        const nodes = document.querySelectorAll(
          'input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]'
        );
        for (let i = 0; i < nodes.length; i += 1) {
          if (nodes[i] && typeof nodes[i].value === "string" && nodes[i].value.length > 0) return true;
        }
      }
      if (typeof window !== "undefined" && window && window.turnstile && typeof window.turnstile.getResponse === "function") {
        const resp = window.turnstile.getResponse();
        if (resp && String(resp).length > 0) return true;
      }
    } catch {}
    return false;
  })();
  if (turnstileSolved) {
    return { ok: true, verified: false, reason: "turnstile_solved" };
  }

  const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();
  const root = typeof document === "object" && document ? (document.body || document.documentElement) : null;
  const visibleText = norm(collectVisibleDomText(root, 16000));
  const rawNeedle = signal.startsWith("text:") ? signal.slice(5) : signal;
  const needle = norm(rawNeedle);

  let visibleTextMatched = false;
  if (needle === "cloudflare+checking if the site connection is secure") {
    visibleTextMatched = visibleText.includes("cloudflare") && visibleText.includes("checking if the site connection is secure");
  } else if (needle === "cloudflare+ray id") {
    visibleTextMatched = visibleText.includes("cloudflare") && visibleText.includes("ray id");
  } else if (needle === "cloudflare+cf-challenge") {
    visibleTextMatched =
      visibleText.includes("cloudflare") &&
      /\\b(?:attention required|just a moment|verify|challenge|blocked|checking)\\b/i.test(visibleText);
  } else if (needle !== "") {
    visibleTextMatched = visibleText.includes(needle);
  }
  if (visibleTextMatched) {
    return { ok: true, verified: true, reason: "visible_text" };
  }

  // Also check for any genuinely visible (>= 20x20, not CSS-hidden) challenge
  // iframe or closed-shadow Turnstile host container that may render its text
  // exclusively inside a cross-origin frame / closed shadow root.
  const getAttr = (el, name) => (el && typeof el.getAttribute === "function" ? el.getAttribute(name) : null);
  const getParentNode = (el) => {
    if (!el) return null;
    if (el.parentElement) return el.parentElement;
    if (typeof el.getRootNode === "function") {
      const rn = el.getRootNode();
      if (rn && rn.host) return rn.host;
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
        if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse") return false;
        const op = parseFloat(st.opacity || "1");
        if (!Number.isNaN(op) && op <= 0) return false;
        const ov = String(st.overflow || "");
        const ovX = String(st.overflowX || ov);
        const ovY = String(st.overflowY || ov);
        if (ovX === "hidden" || ovX === "clip" || ovY === "hidden" || ovY === "clip") {
          const cr = typeof cur.getBoundingClientRect === "function" ? cur.getBoundingClientRect() : null;
          if (cr && (cr.width <= 1 || cr.height <= 1)) return false;
        }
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
    if (rect.width < 20 || rect.height < 20) return false;
    const right = typeof rect.right === "number" ? rect.right : rect.left + rect.width;
    const bottom = typeof rect.bottom === "number" ? rect.bottom : rect.top + rect.height;
    if (right <= -100 || bottom <= -100) return false;
    return true;
  };
  const isInsideRecaptchaBadge = (el) => {
    let cur = el;
    let depth = 0;
    while (cur && depth < 12) {
      const cls = typeof cur.className === "string" ? cur.className : String(getAttr(cur, "class") || "");
      if (cls.split(/\\s+/).includes("grecaptcha-badge")) return true;
      if (cur === document.body || cur === document.documentElement) break;
      cur = getParentNode(cur);
      depth += 1;
    }
    return false;
  };

  if (root) {
    const stack = [root];
    let visited = 0;
    while (stack.length > 0 && visited < 10000) {
      const el = stack.pop();
      if (!el || el.nodeType !== 1) continue;
      visited += 1;
      const tag = (el.tagName || "").toUpperCase();
      if (tag === "IFRAME" && isVisibleBox(el)) {
        const src = String(getAttr(el, "src") || "");
        const srcLower = src.toLowerCase();
        const title = String(getAttr(el, "title") || "");
        const id = String(el.id || getAttr(el, "id") || "");
        const cls = typeof el.className === "string" ? el.className : String(getAttr(el, "class") || "");
        const invisibleRecaptcha =
          isInsideRecaptchaBadge(el) || (srcLower.includes("size=invisible") && !srcLower.includes("bframe"));
        if (
          !invisibleRecaptcha &&
          /(?:turnstile|cloudflare|captcha|challenge|verify|human|robot|geetest|yidun|baxia|punish)/i.test(
            src + " " + title + " " + id + " " + cls
          )
        ) {
          return { ok: true, verified: true, reason: "visible_challenge_iframe" };
        }
      }
      if (el.shadowRoot && el.shadowRoot.children) {
        const sKids = Array.from(el.shadowRoot.children);
        for (let i = sKids.length - 1; i >= 0; i -= 1) stack.push(sKids[i]);
      }
      if (el.children) {
        const kids = Array.from(el.children);
        for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
      }
    }
  }

  // Check for an anonymous visible closed-shadow Turnstile widget container
  // adjacent to an unsolved input[name="cf-turnstile-response"].
  try {
    const tsInputs =
      typeof document !== "undefined" && document && typeof document.querySelectorAll === "function"
        ? document.querySelectorAll('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]')
        : [];
    const SKIP_WRAPPER_TAGS = new Set(["FORM", "BODY", "HTML", "MAIN", "SECTION", "ARTICLE"]);
    for (let i = 0; i < tsInputs.length; i += 1) {
      const inp = tsInputs[i];
      const parent = getParentNode(inp);
      if (!parent || SKIP_WRAPPER_TAGS.has((parent.tagName || "").toUpperCase())) continue;
      const kids = parent.children ? Array.from(parent.children) : [];
      for (let j = 0; j < kids.length; j += 1) {
        const sib = kids[j];
        if (!sib || sib === inp || sib.nodeType !== 1) continue;
        const sibTag = (sib.tagName || "").toUpperCase();
        if (sibTag === "INPUT" || sibTag === "SCRIPT" || sibTag === "STYLE") continue;
        const isEmptyHost =
          (!sib.children || sib.children.length === 0) &&
          String(sib.textContent || "").trim() === "";
        if (isEmptyHost && isVisibleBox(sib)) {
          return { ok: true, verified: true, reason: "visible_turnstile_host" };
        }
      }
      if (
        (parent.tagName || "").toUpperCase() === "DIV" &&
        kids.length <= 2 &&
        String(parent.textContent || "").trim() === "" &&
        isVisibleBox(parent)
      ) {
        return { ok: true, verified: true, reason: "visible_turnstile_host" };
      }
    }
  } catch {}

  return { ok: true, verified: false, reason: "hidden_text_only" };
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
    if (found.reason === "nth_out_of_range") {
      return { ok: false, reason: "nth_out_of_range", matchCount: found.matchCount || 0, nth: found.nth };
    }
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
export function buildDomInteractiveScanScript(options: { maxNodes?: number; query?: string } = {}): string {
  const rawMax = options.maxNodes ?? 200;
  const maxNodes = Number.isFinite(rawMax) ? Math.max(1, Math.min(500, Math.trunc(rawMax))) : 200;
  const queryTokens =
    typeof options.query === "string"
      ? options.query
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .filter((token) => token.length > 0)
      : [];
  return `() => {
  const maxNodes = ${JSON.stringify(maxNodes)};
  const queryTokens = ${JSON.stringify(queryTokens)};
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
  const getClassStr = (el) => {
    if (!el) return "";
    if (typeof el.className === "string") return el.className;
    if (typeof el.getAttribute === "function") {
      const c = el.getAttribute("class");
      return typeof c === "string" ? c : "";
    }
    return "";
  };
  const hasClassToken = (el, token) => {
    const cls = getClassStr(el);
    if (!cls) return false;
    const parts = cls.split(/\\s+/);
    for (let i = 0; i < parts.length; i += 1) {
      if (parts[i] === token) return true;
    }
    return false;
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
  const isTableRowEl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const t = (el.tagName || "").toUpperCase();
    if (t === "TR") return true;
    const r = typeof el.getAttribute === "function" ? String(el.getAttribute("role") || "").trim().toLowerCase() : "";
    return r === "row";
  };
  const isTableCellEl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const t = (el.tagName || "").toUpperCase();
    if (t === "TD" || t === "TH") return true;
    const r = typeof el.getAttribute === "function" ? String(el.getAttribute("role") || "").trim().toLowerCase() : "";
    if (r === "cell" || r === "gridcell") return true;
    const cls = getClassStr(el);
    return /(?:^|\\s)(?:el-table__cell|ant-table-cell)(?:\\s|$)/.test(cls);
  };
  const isTableContainerEl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const t = (el.tagName || "").toUpperCase();
    if (t === "TR" || t === "TD" || t === "TH" || t === "TABLE" || t === "TBODY" || t === "THEAD") return true;
    const r = typeof el.getAttribute === "function" ? String(el.getAttribute("role") || "").trim().toLowerCase() : "";
    if (r === "row" || r === "cell" || r === "gridcell" || r === "table" || r === "grid" || r === "rowgroup") return true;
    return false;
  };
  const findEnclosingTableCell = (el) => {
    let cur = el;
    let depth = 0;
    while (cur && depth < 12) {
      if (isTableCellEl(cur)) return cur;
      if (isTableRowEl(cur) || cur === document.body || cur === document.documentElement) break;
      cur = getParent(cur);
      depth += 1;
    }
    return null;
  };
  const findEnclosingTableRow = (el) => {
    let cur = el;
    let depth = 0;
    while (cur && depth < 16) {
      if (isTableRowEl(cur)) return cur;
      if (cur === document.body || cur === document.documentElement) break;
      cur = getParent(cur);
      depth += 1;
    }
    return null;
  };
  const FIXED_OVERLAY_CLASS_RE =
    /(?:^|\\s)(?:el-table__fixed|el-table__fixed-right|el-table__fixed-left|el-table__fixed-body-wrapper|el-table-fixed-column--right|el-table-fixed-column--left|ant-table-fixed-right|ant-table-fixed-left|ant-table-cell-fix-right|ant-table-cell-fix-left|vxe-table--fixed-right-wrapper|vxe-table--fixed-left-wrapper|ivu-table-fixed|ivu-table-fixed-right)(?:\\s|$)/;
  const inFixedCache = new WeakMap();
  const isInFixedColumnOverlay = (el) => {
    if (!el) return false;
    if (inFixedCache.has(el)) return inFixedCache.get(el);
    let cur = el;
    let depth = 0;
    let found = false;
    while (cur && depth < 16) {
      if (inFixedCache.has(cur)) {
        found = inFixedCache.get(cur);
        break;
      }
      const cls = getClassStr(cur);
      if (cls && FIXED_OVERLAY_CLASS_RE.test(cls)) {
        found = true;
        break;
      }
      if (cur === document.body || cur === document.documentElement) break;
      cur = getParent(cur);
      depth += 1;
    }
    inFixedCache.set(el, found);
    return found;
  };
  const isInTableBodyMain = (el) => {
    let cur = el;
    let depth = 0;
    while (cur && depth < 16) {
      const cls = getClassStr(cur);
      if (cls && /(?:^|\\s)(?:el-table__body-wrapper|ant-table-body|vxe-table--body-wrapper|ivu-table-body)(?:\\s|$)/.test(cls)) return true;
      if (cur === document.body || cur === document.documentElement) break;
      cur = getParent(cur);
      depth += 1;
    }
    return false;
  };
  const findEnclosingTableRoot = (el) => {
    let cur = el;
    let depth = 0;
    while (cur && depth < 18) {
      const cls = getClassStr(cur);
      if (cls && /(?:^|\\s)(?:el-table|ant-table|ant-table-wrapper|vxe-table|ivu-table)(?:\\s|$)/.test(cls)) {
        return cur;
      }
      if (cur === document.body || cur === document.documentElement) break;
      cur = getParent(cur);
      depth += 1;
    }
    return null;
  };
  const isMediaEl = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const t = (el.tagName || "").toUpperCase();
    return t === "IMG" || t === "CANVAS" || t === "VIDEO";
  };
  const hasBackgroundImage = (style) => {
    if (!style || typeof style.backgroundImage !== "string") return false;
    const bg = style.backgroundImage.trim().toLowerCase();
    return bg !== "" && bg !== "none" && bg.includes("url(");
  };
  const isIconOnlyEl = (el, rect) => {
    if (!el || el.nodeType !== 1) return false;
    const t = (el.tagName || "").toUpperCase();
    if (t === "SVG" || t === "ICON") return true;
    if (t === "IMG") {
      const r = rect !== undefined
        ? rect
        : (typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null);
      if (!r || r.width <= 0 || r.height <= 0) return true;
      return r.width <= 36 && r.height <= 36;
    }
    if (t === "I") {
      const txt = norm(el.innerText || el.textContent || "");
      return txt.length === 0 || txt.length <= 1;
    }
    return false;
  };
  const readMediaAttrLabel = (el) => {
    if (!el || typeof el.getAttribute !== "function") return "";
    return norm(
      el.getAttribute("aria-label") ||
      el.getAttribute("alt") ||
      el.getAttribute("title") ||
      ""
    );
  };
  const findContainedMedia = (el, box) => {
    if (!el || !box || box.width < 24 || box.height < 24) return null;
    const cArea = box.width * box.height;
    if (cArea <= 0) return null;
    if (isMediaEl(el)) {
      return { mediaEl: el, mediaCount: 1, altText: readMediaAttrLabel(el) };
    }
    const st = getStyle(el);
    const selfBg = hasBackgroundImage(st) && box.width >= 40 && box.height >= 40;
    let mediaEl = selfBg ? el : null;
    let mediaArea = selfBg ? cArea : 0;
    let mediaCount = selfBg ? 1 : 0;
    let altText = selfBg ? readMediaAttrLabel(el) : "";
    let nestedControls = 0;
    const q = [];
    const initKids = getChildren(el);
    for (let i = 0; i < initKids.length; i += 1) q.push({ node: initKids[i], depth: 1 });
    let visited = 0;
    while (q.length > 0 && visited < 48) {
      const item = q.shift();
      const cur = item.node;
      if (!cur || cur.nodeType !== 1) continue;
      visited += 1;
      const ct = (cur.tagName || "").toUpperCase();
      if (SKIP_TAGS.has(ct) || SVG_CHILD_TAGS.has(ct)) continue;
      const cst = getStyle(cur);
      if (cst && (cst.display === "none" || cst.visibility === "hidden")) continue;
      if (ct === "INPUT" || ct === "TEXTAREA" || ct === "SELECT") {
        const inpType = ct === "INPUT" ? String(cur.type || "").toLowerCase() : "";
        if (inpType !== "file" && inpType !== "hidden") nestedControls += 1;
      } else if (ct === "BUTTON") {
        nestedControls += 1;
      }
      const cr = typeof cur.getBoundingClientRect === "function" ? cur.getBoundingClientRect() : null;
      const cVisible = cr && cr.width >= 24 && cr.height >= 24;
      if (cVisible && (isMediaEl(cur) || (hasBackgroundImage(cst) && cr.width >= 40 && cr.height >= 40))) {
        const area = cr.width * cr.height;
        if (area > mediaArea) {
          mediaEl = cur;
          mediaArea = area;
        }
        mediaCount += 1;
        if (!altText) altText = readMediaAttrLabel(cur);
      }
      if (item.depth < 5) {
        const ck = getChildren(cur);
        for (let j = 0; j < ck.length; j += 1) q.push({ node: ck[j], depth: item.depth + 1 });
      }
    }
    if (!mediaEl) return null;
    if (nestedControls >= 2) return null;
    const mediaRatio = mediaArea / cArea;
    if (cArea > 400000 && mediaRatio < 0.35) return null;
    if (mediaRatio < 0.15 && (box.width > 480 || box.height > 480)) return null;
    return { mediaEl, mediaCount, altText, mediaRatio };
  };
  const NON_OVERLAY_HIDDEN_ROLES = new Set([
    "menu", "menubar", "listbox", "dialog", "alertdialog", "tooltip", "tabpanel"
  ]);
  const NON_OVERLAY_HIDDEN_CLASS_RE =
    /(?:^|[\\s_-])(dropdown|popover|popper|tooltip|modal|dialog|drawer|menu-list|select-dropdown|cascader)(?:$|[\\s_-])/i;
  const isNodeHiddenOrCollapsed = (node, st, r) => {
    if (!node || node.isConnected === false) return true;
    if (typeof node.hasAttribute === "function" && node.hasAttribute("hidden")) return true;
    const t = (node.tagName || "").toUpperCase();
    if ((t === "TD" || t === "TH") && hasClassToken(node, "is-hidden")) return true;
    if (st) {
      if (st.display === "none" || st.visibility === "hidden") return true;
      const op = parseFloat(st.opacity || "1");
      if (!Number.isNaN(op) && op <= 0) return true;
    }
    if (!r || r.width <= 0 || r.height <= 0) return true;
    return false;
  };
  const isDisallowedHiddenOverlayNode = (node) => {
    if (!node || node.nodeType !== 1) return false;
    const r = typeof node.getAttribute === "function"
      ? String(node.getAttribute("role") || "").trim().toLowerCase()
      : "";
    if (r !== "" && NON_OVERLAY_HIDDEN_ROLES.has(r)) return true;
    const cls = getClassStr(node);
    return cls !== "" && NON_OVERLAY_HIDDEN_CLASS_RE.test(cls);
  };
  const hasJsClickHandler = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (typeof el.onclick === "function") return true;
    try {
      const vei = el._vei;
      if (vei && typeof vei === "object") {
        if (typeof vei.onClick === "function" || typeof vei.onClickCapture === "function") return true;
      }
      const keys = Object.keys(el);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        if (k.startsWith("__reactProps$")) {
          const props = el[k];
          if (
            props &&
            typeof props === "object" &&
            (typeof props.onClick === "function" || typeof props.onClickCapture === "function")
          ) {
            return true;
          }
        }
      }
    } catch {}
    return false;
  };
  const findVisibleMediaWrapperForHoverOverlay = (el, style, rect) => {
    if (!el || el.isConnected === false) return null;
    if (typeof el.hasAttribute === "function" && el.hasAttribute("hidden")) return null;
    const elTag = (el.tagName || "").toUpperCase();
    if (
      SKIP_TAGS.has(elTag) ||
      SVG_CHILD_TAGS.has(elTag) ||
      elTag === "INPUT" ||
      elTag === "SELECT" ||
      elTag === "TEXTAREA" ||
      elTag === "OPTION" ||
      elTag === "IMG" ||
      elTag === "VIDEO" ||
      elTag === "CANVAS"
    ) {
      return null;
    }
    if (isDisallowedHiddenOverlayNode(el)) return null;
    const hasPositiveRect = !!(rect && rect.width > 0 && rect.height > 0);
    // Reject tiny non-zero spacers / 1x1 tracking pixels; allow 0x0 elements because
    // display:none hover overlays always report a 0x0 bounding rect until :hover / v-show.
    if (hasPositiveRect && (rect.width < 16 || rect.height < 16)) return null;

    let sawHidden = false;
    let highestHiddenDepth = -1;
    if (isNodeHiddenOrCollapsed(el, style, rect)) {
      sawHidden = true;
      highestHiddenDepth = 0;
    }
    let visAnc = null;
    let visBox = null;
    let visMedia = null;
    let cur = getParent(el);
    let depth = 1;
    while (cur && depth <= 24) {
      if (typeof cur.hasAttribute === "function" && cur.hasAttribute("hidden")) return null;
      const cTag = (cur.tagName || "").toUpperCase();
      if ((cTag === "TD" || cTag === "TH") && hasClassToken(cur, "is-hidden")) return null;
      const cStyle = getStyle(cur);
      const cRect = typeof cur.getBoundingClientRect === "function" ? cur.getBoundingClientRect() : null;
      const curHidden = isNodeHiddenOrCollapsed(cur, cStyle, cRect);
      if (curHidden) {
        if (visAnc !== null) {
          // An ancestor above the media wrapper is hidden (e.g. closed modal or inactive tab).
          return null;
        }
        if (isDisallowedHiddenOverlayNode(cur)) return null;
        sawHidden = true;
        highestHiddenDepth = depth;
        if (highestHiddenDepth > 3) return null;
      } else if (sawHidden && visAnc === null && highestHiddenDepth <= 3 && depth <= 4) {
        if (cur !== document.body && cur !== document.documentElement && cRect && cRect.width >= 24 && cRect.height >= 24) {
          const candBox = {
            left: cRect.left,
            top: cRect.top,
            right: typeof cRect.right === "number" ? cRect.right : cRect.left + cRect.width,
            bottom: typeof cRect.bottom === "number" ? cRect.bottom : cRect.top + cRect.height,
            width: cRect.width,
            height: cRect.height
          };
          const candMedia = findContainedMedia(cur, candBox);
          if (candMedia !== null) {
            visAnc = cur;
            visBox = candBox;
            visMedia = candMedia;
          }
        }
      }
      if (cur === document.body || cur === document.documentElement) break;
      cur = getParent(cur);
      depth += 1;
    }
    if (!sawHidden || highestHiddenDepth > 3 || !visAnc || !visBox || !visMedia) return null;
    if (hasPositiveRect) {
      const elRight = typeof rect.right === "number" ? rect.right : rect.left + rect.width;
      const elBottom = typeof rect.bottom === "number" ? rect.bottom : rect.top + rect.height;
      const iw = Math.max(0, Math.min(elRight, visBox.right) - Math.max(rect.left, visBox.left));
      const ih = Math.max(0, Math.min(elBottom, visBox.bottom) - Math.max(rect.top, visBox.top));
      if (iw * ih <= 0) return null;
    } else {
      // For display:none / 0x0 hover overlays, require a compact media-dominant card so
      // hidden menus inside headers or page-wide wrappers with small avatars never match.
      if (visBox.width < 48 || visBox.height < 48 || visBox.width > 900 || visBox.height > 900) return null;
      if (typeof visMedia.mediaRatio === "number" && visMedia.mediaRatio < 0.25) return null;
    }
    return { wrapper: visAnc, wrapperBox: visBox, mediaInfo: visMedia, hasOwnBox: hasPositiveRect };
  };
  const isClippedByScrollParent = (el, box) => {
    if (!el || !box || box.width <= 0 || box.height <= 0) return false;
    let cur = getParent(el);
    let depth = 0;
    while (cur && depth < 16) {
      const t = (cur.tagName || "").toUpperCase();
      if (t === "BODY" || t === "HTML") break;
      const st = getStyle(cur);
      if (st) {
        const ovX = st.overflowX || st.overflow || "";
        const ovY = st.overflowY || st.overflow || "";
        const clipsX = ovX === "hidden" || ovX === "auto" || ovX === "scroll" || ovX === "clip";
        const clipsY = ovY === "hidden" || ovY === "auto" || ovY === "scroll" || ovY === "clip";
        if (clipsX || clipsY) {
          const cr = typeof cur.getBoundingClientRect === "function" ? cur.getBoundingClientRect() : null;
          if (cr && cr.width > 0 && cr.height > 0) {
            const crRight = typeof cr.right === "number" ? cr.right : cr.left + cr.width;
            const crBottom = typeof cr.bottom === "number" ? cr.bottom : cr.top + cr.height;
            if (clipsX && (box.right <= cr.left + 1 || box.left >= crRight - 1)) return true;
            if (clipsY && (box.bottom <= cr.top + 1 || box.top >= crBottom - 1)) return true;
          }
        }
      }
      cur = getParent(cur);
      depth += 1;
    }
    return false;
  };
  const isHiddenEl = (el, style, rect) => {
    if (!el || el.isConnected === false) return true;
    if (typeof el.hasAttribute === "function" && el.hasAttribute("hidden")) return true;
    if (style) {
      if (style.display === "none" || style.visibility === "hidden") return true;
      const op = parseFloat(style.opacity || "1");
      if (!Number.isNaN(op) && op <= 0) return true;
    }
    if (!rect || rect.width <= 0 || rect.height <= 0) return true;
    let anc = getParent(el);
    let depth = 0;
    while (anc && depth < 24) {
      if (typeof anc.hasAttribute === "function" && anc.hasAttribute("hidden")) return true;
      const aTag = (anc.tagName || "").toUpperCase();
      if ((aTag === "TD" || aTag === "TH") && hasClassToken(anc, "is-hidden")) return true;
      const aStyle = getStyle(anc);
      if (aStyle) {
        if (aStyle.display === "none" || aStyle.visibility === "hidden") return true;
        const aOp = parseFloat(aStyle.opacity || "1");
        if (!Number.isNaN(aOp) && aOp <= 0) return true;
      }
      if (anc === document.body || anc === document.documentElement) break;
      anc = getParent(anc);
      depth += 1;
    }
    return false;
  };
  const vw = window.innerWidth || (document.documentElement ? document.documentElement.clientWidth : 0) || 0;
  const vh = window.innerHeight || (document.documentElement ? document.documentElement.clientHeight : 0) || 0;
  const hasHitTestApi = typeof document.elementFromPoint === "function" || typeof document.elementsFromPoint === "function";
  const topHitAt = (px, py) => {
    if (typeof document.elementFromPoint === "function") {
      const h = document.elementFromPoint(px, py);
      if (h) return h;
    }
    if (typeof document.elementsFromPoint === "function") {
      const list = document.elementsFromPoint(px, py);
      if (Array.isArray(list) && list.length > 0) return list[0] || null;
    }
    return null;
  };
  const isOccludedInViewport = (el, box) => {
    if (!hasHitTestApi) return false;
    const cx = box.left + box.width / 2;
    const cy = box.top + box.height / 2;
    if (cx < 0 || cy < 0 || (vw > 0 && cx > vw) || (vh > 0 && cy > vh)) return false;
    const insetX = Math.min(box.width * 0.25, 12);
    const insetY = Math.min(box.height * 0.25, 8);
    const pts = [
      [cx, cy],
      [box.left + insetX, cy],
      [box.right - insetX, cy],
      [cx, box.top + insetY],
      [cx, box.bottom - insetY]
    ];
    for (let i = 0; i < pts.length; i += 1) {
      const px = pts[i][0];
      const py = pts[i][1];
      if (px < 0 || py < 0 || (vw > 0 && px > vw) || (vh > 0 && py > vh)) continue;
      const hit = topHitAt(px, py);
      if (!hit) continue;
      if (hit === el || isDescendantOf(hit, el)) return false;
      if (isDescendantOf(el, hit)) {
        const hTag = (hit.tagName || "").toUpperCase();
        if (hTag !== "BODY" && hTag !== "HTML") {
          const hr = typeof hit.getBoundingClientRect === "function" ? hit.getBoundingClientRect() : null;
          const elArea = box.width * box.height;
          const hitArea = hr ? hr.width * hr.height : 0;
          const st = getStyle(el);
          if ((st && st.pointerEvents === "none") || (elArea > 0 && hitArea > 0 && hitArea <= elArea * 2.5)) {
            return false;
          }
        }
      }
      // Do not treat a transparent (opacity:0) hover-overlay sibling inside the same media
      // wrapper as an opaque modal occluding a clickable <img>/<canvas>/<video>.
      if (isMediaEl(el)) {
        const elParent = getParent(el);
        if (elParent && isDescendantOf(hit, elParent)) {
          let hc = hit;
          let hd = 0;
          let transparentHit = false;
          while (hc && hc !== elParent && hd < 4) {
            const hst = getStyle(hc);
            if (hst) {
              const hop = parseFloat(hst.opacity || "1");
              if (!Number.isNaN(hop) && hop <= 0) {
                transparentHit = true;
                break;
              }
            }
            hc = getParent(hc);
            hd += 1;
          }
          if (transparentHit) return false;
        }
      }
    }
    return true;
  };
  const extractRowMeta = (el, ownName) => {
    const row = findEnclosingTableRow(el);
    if (!row) return null;
    const rowParent = getParent(row);
    let rowIndex = 0;
    if (rowParent) {
      const sibs = getChildren(rowParent).filter((c) => isTableRowEl(c));
      const idx = sibs.indexOf(row);
      if (idx >= 0) rowIndex = idx;
    }
    const cleanSummary = (raw) => {
      let s = norm(raw);
      if (!s) return "";
      const own = norm(ownName);
      if (own && s.toLowerCase() === own.toLowerCase()) return "";
      if (own) {
        const escaped = own.replace(/[.*+?^$"{}()|[\\]\\\\]/g, "\\\\$&");
        try {
          s = norm(s.replace(new RegExp(escaped, "gi"), " "));
        } catch {
          s = norm(s.split(own).join(" "));
        }
      }
      // Drop standalone placeholder dashes (e.g. empty table column "-")
      s = norm(s.replace(/(?:^|\\s)[-—–]+(?=\\s|$)/g, " "));
      return clip(s, 60);
    };
    const fixedSummary = cleanSummary(row.innerText || row.textContent || "");
    let summary = fixedSummary;
    if (isInFixedColumnOverlay(row)) {
      const tableRoot = findEnclosingTableRoot(row);
      if (tableRoot && typeof tableRoot.querySelectorAll === "function") {
        try {
          const selectors = [
            ".el-table__body-wrapper tbody tr",
            ".ant-table-body tbody tr",
            ".vxe-table--body-wrapper tbody tr",
            ".ivu-table-body tbody tr",
            ".el-table__body-wrapper tr",
            ".ant-table-body tr"
          ];
          let mainRows = [];
          for (let si = 0; si < selectors.length; si += 1) {
            const found = Array.from(tableRoot.querySelectorAll(selectors[si]));
            if (found.length > 0) {
              mainRows = found;
              break;
            }
          }
          if (rowIndex >= 0 && rowIndex < mainRows.length) {
            const mainSummary = cleanSummary(mainRows[rowIndex].innerText || mainRows[rowIndex].textContent || "");
            if (mainSummary) {
              if (fixedSummary && !mainSummary.toLowerCase().includes(fixedSummary.toLowerCase())) {
                summary = clip(mainSummary + " · " + fixedSummary, 60);
              } else {
                summary = mainSummary;
              }
            }
          }
        } catch {}
      }
    }
    return { rowIndex, rowContext: summary };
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
  const isCssHiddenNode = (node) => {
    const st = getStyle(node);
    if (!st) return false;
    if (st.display === "none" || st.visibility === "hidden") return true;
    const op = parseFloat(st.opacity || "1");
    return !Number.isNaN(op) && op <= 0;
  };
  const readHoverOverlayText = (el, box) => {
    if (!el || el.nodeType !== 1) return "";
    const collectHiddenText = (rootEl) => {
      const q = [];
      const init = getChildren(rootEl);
      for (let i = 0; i < init.length; i += 1) q.push({ node: init[i], depth: 1, underHidden: false });
      let visited = 0;
      let fallbackHidden = "";
      while (q.length > 0 && visited < 48) {
        const item = q.shift();
        const cur = item.node;
        if (!cur || cur.nodeType !== 1) continue;
        visited += 1;
        const ct = (cur.tagName || "").toUpperCase();
        if (SKIP_TAGS.has(ct) || ct === "SVG" || SVG_CHILD_TAGS.has(ct) || ct === "INPUT") continue;
        const hiddenHere = item.underHidden || isCssHiddenNode(cur);
        if (hiddenHere) {
          const aria = typeof cur.getAttribute === "function"
            ? norm(cur.getAttribute("aria-label") || cur.getAttribute("title") || "")
            : "";
          const rawTxt = norm(cur.textContent || "");
          const txt = aria || rawTxt;
          if (txt && txt.length <= 80) {
            const kids = getChildren(cur);
            if (kids.length === 0) return txt;
            if (!fallbackHidden) fallbackHidden = txt;
          }
        }
        if (item.depth < 5) {
          const ck = getChildren(cur);
          for (let j = 0; j < ck.length; j += 1) {
            q.push({ node: ck[j], depth: item.depth + 1, underHidden: hiddenHere });
          }
        }
      }
      return fallbackHidden;
    };
    const inner = collectHiddenText(el);
    if (inner) return inner;
    // For bare media elements (<img>/<canvas>/<video>, which cannot have children),
    // check overlapping hidden/opacity:0 hover-overlay siblings inside the immediate wrapper.
    if (isMediaEl(el) && box) {
      const p = getParent(el);
      if (p) {
        const sibs = getChildren(p);
        for (let i = 0; i < sibs.length; i += 1) {
          const sib = sibs[i];
          if (!sib || sib === el || !isCssHiddenNode(sib)) continue;
          const st = (sib.tagName || "").toUpperCase();
          if (SKIP_TAGS.has(st) || st === "SVG" || st === "INPUT") continue;
          const sr = typeof sib.getBoundingClientRect === "function" ? sib.getBoundingClientRect() : null;
          if (sr && sr.width > 0 && sr.height > 0) {
            const sRight = typeof sr.right === "number" ? sr.right : sr.left + sr.width;
            const sBottom = typeof sr.bottom === "number" ? sr.bottom : sr.top + sr.height;
            const iw = Math.max(0, Math.min(box.right, sRight) - Math.max(box.left, sr.left));
            const ih = Math.max(0, Math.min(box.bottom, sBottom) - Math.max(box.top, sr.top));
            if (iw * ih <= 0) continue;
          }
          const txt = norm(sib.textContent || "");
          if (txt && txt.length <= 80) return txt;
        }
      }
    }
    return "";
  };
  const containsInteractiveControl = (node) => {
    if (!node || node.nodeType !== 1) return false;
    const q = [node];
    let visited = 0;
    while (q.length > 0 && visited < 24) {
      const cur = q.shift();
      if (!cur || cur.nodeType !== 1) continue;
      visited += 1;
      const t = (cur.tagName || "").toUpperCase();
      if (t === "BUTTON" || t === "INPUT" || t === "SELECT" || t === "TEXTAREA") return true;
      if (t === "A" && typeof cur.hasAttribute === "function" && cur.hasAttribute("href")) return true;
      const r = typeof cur.getAttribute === "function" ? String(cur.getAttribute("role") || "").trim().toLowerCase() : "";
      if (r !== "" && KNOWN_INTERACTIVE_ROLES.has(r)) return true;
      const ck = getChildren(cur);
      for (let i = 0; i < ck.length; i += 1) q.push(ck[i]);
    }
    return false;
  };
  const findExplicitHeadingText = (node) => {
    if (!node || node.nodeType !== 1) return "";
    const HEADING_CLS_RE = /(?:^|[\\s_-])(title|header|heading|label)(?:$|[\\s_-])/i;
    const q = [{ el: node, depth: 0 }];
    let visited = 0;
    while (q.length > 0 && visited < 20) {
      const item = q.shift();
      const cur = item.el;
      if (!cur || cur.nodeType !== 1) continue;
      visited += 1;
      if (isCssHiddenNode(cur)) continue;
      const t = (cur.tagName || "").toUpperCase();
      if (SKIP_TAGS.has(t)) continue;
      const r = typeof cur.getAttribute === "function" ? String(cur.getAttribute("role") || "").trim().toLowerCase() : "";
      const isHeadingNode =
        /^H[1-6]$/.test(t) ||
        r === "heading" ||
        t === "LABEL" ||
        t === "LEGEND" ||
        HEADING_CLS_RE.test(getClassStr(cur));
      if (isHeadingNode) {
        const txt = readOwnText(cur);
        if (txt && txt.length <= 40 && !/[。？！!?]/.test(txt)) return txt;
      }
      if (item.depth < 3) {
        const ck = getChildren(cur);
        for (let i = 0; i < ck.length; i += 1) q.push({ el: ck[i], depth: item.depth + 1 });
      }
    }
    return "";
  };
  const readPrecedingSectionHeading = (el, box) => {
    let cur = el;
    for (let depth = 0; depth < 5 && cur; depth += 1) {
      const tag = (cur.tagName || "").toUpperCase();
      if (tag === "BODY" || tag === "HTML" || tag === "MAIN" || tag === "FORM") break;
      let explicitMatch = "";
      let conciseMatch = "";
      let fallbackMatch = "";
      let prev = cur.previousElementSibling;
      let steps = 0;
      while (prev && steps < 5) {
        steps += 1;
        const pTag = (prev.tagName || "").toUpperCase();
        if (
          !SKIP_TAGS.has(pTag) &&
          !isCssHiddenNode(prev) &&
          !containsInteractiveControl(prev)
        ) {
          const pStyle = getStyle(prev);
          if (!pStyle || pStyle.cursor !== "pointer") {
            let withinRange = true;
            if (box && typeof prev.getBoundingClientRect === "function") {
              const pr = prev.getBoundingClientRect();
              if (pr && pr.height > 0) {
                const pBottom = typeof pr.bottom === "number" ? pr.bottom : pr.top + pr.height;
                if (box.top - pBottom > 280 || pr.top > box.bottom + 40) withinRange = false;
              }
            }
            if (withinRange) {
              if (!explicitMatch) {
                const h = findExplicitHeadingText(prev);
                if (h) explicitMatch = h;
              }
              const txt = readOwnText(prev);
              if (txt) {
                const isSentence = /[。？！!?]|\\.\\s/.test(txt);
                if (!conciseMatch && txt.length <= 30 && !isSentence) {
                  conciseMatch = txt;
                } else if (!fallbackMatch && txt.length <= 60) {
                  fallbackMatch = txt;
                }
              }
            }
          }
        }
        prev = prev.previousElementSibling;
      }
      if (explicitMatch) return explicitMatch;
      if (conciseMatch) return conciseMatch;
      if (fallbackMatch && depth >= 1) return fallbackMatch;
      cur = getParent(cur);
    }
    return "";
  };
  const readNearbyLabel = (el, isFile, isMedia) => {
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
    const siblings = isMedia
      ? [el.previousElementSibling, el.nextElementSibling]
      : [el.nextElementSibling, el.previousElementSibling];
    for (let i = 0; i < siblings.length; i += 1) {
      const sib = siblings[i];
      if (!sib || sib.nodeType !== 1) continue;
      const sTag = (sib.tagName || "").toUpperCase();
      if (sTag === "INPUT" || sTag === "SELECT" || sTag === "TEXTAREA") continue;
      if (!isFile && sTag === "BUTTON") continue;
      if (isMedia && containsInteractiveControl(sib)) continue;
      const sStyle = getStyle(sib);
      if (!isFile && sStyle && sStyle.cursor === "pointer") continue;
      const t = readOwnText(sib);
      if (t && t.length <= (isMedia ? 40 : 80)) return t;
    }
    if (isFile) {
      const parent = getParent(el);
      if (parent && parent !== document.body && parent !== document.documentElement) {
        const pt = readOwnText(parent);
        if (pt && pt.length <= 80) return pt;
      }
    }
    return "";
  };
  const extractName = (el, isFile, hidden, mediaInfo, box, headingAnchor) => {
    const aria = typeof el.getAttribute === "function" ? norm(el.getAttribute("aria-label") || "") : "";
    const labelled = norm(readAriaLabelledBy(el));
    const placeholder = typeof el.getAttribute === "function"
      ? norm(el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || "")
      : "";
    const title = typeof el.getAttribute === "function" ? norm(el.getAttribute("title") || "") : "";
    const ownText = isFile ? "" : readOwnText(el);
    let base = aria || labelled || placeholder || title || ownText;
    if (!isFile && mediaInfo) {
      const overlayText = readHoverOverlayText(el, box);
      if (overlayText) {
        if (!base) {
          base = overlayText;
        } else if (
          overlayText.length <= 40 &&
          base.length <= 40 &&
          !base.toLowerCase().includes(overlayText.toLowerCase()) &&
          !overlayText.toLowerCase().includes(base.toLowerCase())
        ) {
          base = overlayText + " · " + base;
        }
      }
    } else if (!base && !isFile) {
      base = readHoverOverlayText(el, box);
    }
    if (!base && !isFile && mediaInfo && mediaInfo.altText) {
      base = mediaInfo.altText;
    }
    if (!base && !isFile && mediaInfo) {
      base = readPrecedingSectionHeading(headingAnchor || el, box);
    }
    if (!base) {
      base = readNearbyLabel(headingAnchor || el, isFile, !!mediaInfo);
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
  const MAX_VISIT = 25000;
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

  const matchesQueryTokens = (text) => {
    if (queryTokens.length === 0) return false;
    const lower = norm(text).toLowerCase();
    if (!lower) return false;
    for (let qi = 0; qi < queryTokens.length; qi += 1) {
      if (!lower.includes(queryTokens[qi])) return false;
    }
    return true;
  };

  const selectedRects = new WeakMap();
  const selectedNames = new WeakMap();
  const candidates = [];
  const normalCap = maxNodes * 2;
  const hardCap = Math.max(maxNodes * 5, 1000);
  let normalCount = 0;
  let seq = 0;

  for (let i = 0; i < all.length && candidates.length < hardCap; i += 1) {
    const el = all[i];
    const tag = (el.tagName || "").toUpperCase();
    if (SKIP_TAGS.has(tag)) continue;

    const isFileInput = tag === "INPUT" && String(el.type || "").toLowerCase() === "file";
    const inFixed = isFileInput ? false : isInFixedColumnOverlay(el);
    // Once general page chrome reaches normalCap, still continue scanning high-priority
    // regions (file inputs, fixed-column table overlays, and query matches) so table
    // actions at the end of the DOM are never cut off by an early cap.
    if (normalCount >= normalCap && !isFileInput && !inFixed) {
      if (queryTokens.length === 0) continue;
      const qHaystack =
        (el.textContent || "") +
        " " +
        (typeof el.getAttribute === "function"
          ? (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "") + " " + (el.getAttribute("alt") || "")
          : "");
      if (!matchesQueryTokens(qHaystack)) continue;
    }

    const style = getStyle(el);
    const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;

    if (isFileInput) {
      const hidden = isHiddenEl(el, style, rect);
      const name = extractName(el, true, hidden, null, null);
      const entry = {
        el,
        role: "file-input",
        name,
        hidden,
        tagName: tag,
        inFixed: false,
        inBodyMain: false,
        tableRoot: null,
        priority: true
      };
      if (rect && rect.width > 0 && rect.height > 0) {
        entry.rect = {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        };
      }
      candidates.push(entry);
      continue;
    }

    let hoverOverlay = null;
    if (isHiddenEl(el, style, rect)) {
      hoverOverlay = findVisibleMediaWrapperForHoverOverlay(el, style, rect);
      if (hoverOverlay === null) continue;
    }

    // Skip standard visible native controls that CDP AXTree already exposes cleanly
    // (keep hidden hover-overlay native buttons/links over media cards since AXTree
    // omits display:none / visibility:hidden / opacity:0 triggers until :hover;
    // mergeDomInteractiveNodes deduplicates if present).
    if (hoverOverlay === null) {
      if (NATIVE_INTERACTIVE_TAGS.has(tag)) continue;
      if (tag === "INPUT") continue;
      if (tag === "A" && typeof el.hasAttribute === "function" && el.hasAttribute("href")) continue;
    } else if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "OPTION") {
      continue;
    }

    const explicitRole = typeof el.getAttribute === "function"
      ? String(el.getAttribute("role") || "").trim().toLowerCase()
      : "";
    const hasExplicitOnClick = typeof el.hasAttribute === "function" && el.hasAttribute("onclick");
    if (SVG_CHILD_TAGS.has(tag) && !hasExplicitOnClick && explicitRole === "") continue;
    // Skip decorative icons inside a clickable parent wrapper unless they are standalone
    // labeled icon buttons with their own non-inherited cursor:pointer. Larger <img>
    // thumbnails (> 36px) are treated as media elements, not decorative icons.
    if (isIconOnlyEl(el, rect) && !hasExplicitOnClick && explicitRole === "") {
      const iconParent = getParent(el);
      const iconParentStyle = iconParent ? getStyle(iconParent) : null;
      const iconAria = typeof el.getAttribute === "function"
        ? norm((el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "") + " " + (el.getAttribute("alt") || ""))
        : "";
      const ownIconPointer = !!(style && style.cursor === "pointer" && (!iconParentStyle || iconParentStyle.cursor !== "pointer"));
      if (!ownIconPointer || iconAria === "") continue;
    }
    // Skip table structural wrappers (TABLE/THEAD/TBODY/TFOOT/TR) unless explicitly marked with an interactive role;
    // CDP AXTree already exposes rows, and table-cell action elements inside cells are emitted individually.
    if (
      (tag === "TABLE" || tag === "THEAD" || tag === "TBODY" || tag === "TFOOT" || tag === "TR") &&
      !(explicitRole !== "" && KNOWN_INTERACTIVE_ROLES.has(explicitRole))
    ) {
      continue;
    }

    const kids = getChildren(el);
    const hasExplicitInteractiveRole = explicitRole !== "" && KNOWN_INTERACTIVE_ROLES.has(explicitRole);
    // Skip TD/TH and generic .cell table cell wrappers when they contain child elements with text,
    // so inner action wrappers/spans (e.g. <span class="action"><svg/><span>下载日志</span></span>)
    // are emitted cleanly instead of a whole-cell container.
    if (
      (tag === "TD" || tag === "TH" || hasClassToken(el, "cell")) &&
      !hasExplicitInteractiveRole &&
      !hasExplicitOnClick &&
      kids.some((k) => !isIconOnlyEl(k) && readOwnText(k) !== "")
    ) {
      continue;
    }

    const parent = getParent(el);
    const editableSelf = isContentEditableEl(el);
    const editableRoot = editableSelf && !(parent && isContentEditableEl(parent));
    const hasTabIndex = typeof el.hasAttribute === "function" && el.hasAttribute("tabindex")
      && parseInt(el.getAttribute("tabindex") || "", 10) >= 0;
    const parentStyle = parent ? getStyle(parent) : null;
    const hasNonInheritedPointer = !!(style && style.cursor === "pointer" && (!parentStyle || parentStyle.cursor !== "pointer"));

    const enclosingCell = findEnclosingTableCell(el);
    const inTableCell = enclosingCell !== null && el !== enclosingCell;
    const inBodyMain = isInTableBodyMain(el);

    // Table-cell action elements inside clickable rows/cells (supports both leaf spans like
    // <span>下载日志</span> and icon+text wrappers like <span class="action"><svg/><span>下载日志</span></span>):
    let hasTableCellPointerAction = false;
    if (!hasNonInheritedPointer && inTableCell && style && style.cursor === "pointer") {
      const ownT = readOwnText(el);
      const isGenericCellWrapper = hasClassToken(el, "cell") || hasClassToken(el, "el-table__cell") || hasClassToken(el, "ant-table-cell");
      const clsLower = getClassStr(el).toLowerCase();
      const parentClsLower = parent ? getClassStr(parent).toLowerCase() : "";
      const actionClsRe = /(?:btn|button|link|action|operate|op-|download|delete|edit|view|detail|click)/;
      const looksActionClass = actionClsRe.test(clsLower);
      const parentLooksActionClass = actionClsRe.test(parentClsLower);
      if (ownT !== "" && ownT.length <= 60 && (!isGenericCellWrapper || looksActionClass)) {
        const nonIconKids = kids.filter((k) => !isIconOnlyEl(k));
        const textBearingNonIconKids = nonIconKids.filter((k) => readOwnText(k) !== "");
        const hasIconChild = kids.some((k) => isIconOnlyEl(k));
        const isLeafTextAction = textBearingNonIconKids.length === 0;
        const isIconPlusSingleLeafText =
          hasIconChild &&
          textBearingNonIconKids.length === 1 &&
          norm(readOwnText(textBearingNonIconKids[0])).toLowerCase() === ownT.toLowerCase() &&
          getChildren(textBearingNonIconKids[0]).filter((gk) => !isIconOnlyEl(gk) && readOwnText(gk) !== "").length === 0;
        if (isLeafTextAction || isIconPlusSingleLeafText) {
          const parentKidsWithText = parent ? getChildren(parent).filter((k) => !isIconOnlyEl(k) && readOwnText(k) !== "").length : 0;
          if (parentKidsWithText >= 2 || inFixed || looksActionClass || parentLooksActionClass || isIconPlusSingleLeafText) {
            hasTableCellPointerAction = true;
          }
        }
      }
    }

    const isHoverOverlayNativeTrigger =
      hoverOverlay !== null &&
      (tag === "BUTTON" || (tag === "A" && typeof el.hasAttribute === "function" && el.hasAttribute("href")));
    const isHoverOverlayJsHandler = hoverOverlay !== null && hasJsClickHandler(el);

    if (
      !editableRoot &&
      !hasNonInheritedPointer &&
      !hasTableCellPointerAction &&
      !hasTabIndex &&
      !hasExplicitOnClick &&
      !hasExplicitInteractiveRole &&
      !isHoverOverlayNativeTrigger &&
      !isHoverOverlayJsHandler
    ) {
      continue;
    }

    // If an enclosing clickable media wrapper (or outer overlay) was already selected,
    // do not emit duplicate inner hidden hover-overlay elements.
    if (hoverOverlay !== null) {
      let alreadyCoveredByAncestor = false;
      let ancCheck = parent;
      while (ancCheck) {
        if (selectedRects.has(ancCheck)) {
          alreadyCoveredByAncestor = true;
          break;
        }
        if (ancCheck === hoverOverlay.wrapper) break;
        ancCheck = getParent(ancCheck);
      }
      if (alreadyCoveredByAncestor) continue;
    }

    const box = hoverOverlay !== null && !hoverOverlay.hasOwnBox
      ? hoverOverlay.wrapperBox
      : {
          left: rect.left,
          top: rect.top,
          right: typeof rect.right === "number" ? rect.right : rect.left + rect.width,
          bottom: typeof rect.bottom === "number" ? rect.bottom : rect.top + rect.height,
          width: rect.width,
          height: rect.height
        };
    const visibilityAnchor = hoverOverlay !== null ? hoverOverlay.wrapper : el;
    const visibilityBox = hoverOverlay !== null ? hoverOverlay.wrapperBox : box;

    // Skip elements clipped completely outside a scrollable ancestor (e.g. horizontally scrolled
    // .el-table__body-wrapper cells hidden beneath .el-table__fixed-right).
    if (isClippedByScrollParent(visibilityAnchor, visibilityBox)) continue;

    // Occlusion / topmost hit-test guard: skip elements occluded by a higher-z-index layer
    // (such as ElementUI .el-table__body-wrapper covered by .el-table__fixed-right, or media
    // cards behind an open modal). For hidden hover overlays (display:none / visibility:hidden /
    // opacity:0 with pointer-events:none), test occlusion against the visible media wrapper.
    if (isOccludedInViewport(visibilityAnchor, visibilityBox)) continue;

    let role = "clickable";
    if (editableRoot) role = "textbox";
    else if (explicitRole !== "" && KNOWN_INTERACTIVE_ROLES.has(explicitRole)) role = explicitRole;
    else if (isHoverOverlayNativeTrigger) role = tag === "BUTTON" ? "button" : "link";
    else if (typeof el.getAttribute === "function" && el.getAttribute("aria-checked") !== null) role = "checkbox";

    const mediaInfo = hoverOverlay !== null
      ? hoverOverlay.mediaInfo
      : findContainedMedia(el, box);
    const name = extractName(el, false, false, mediaInfo, visibilityBox, visibilityAnchor);
    const normNameLower = norm(name).toLowerCase();

    // Prevent emitting duplicate inner text span when its enclosing action wrapper in the
    // same table cell (e.g. <span class="action"><svg/><span>下载日志</span></span>) was already selected.
    if (inTableCell && normNameLower !== "") {
      let dupInCell = false;
      let anc = parent;
      while (anc && anc !== enclosingCell && !isTableContainerEl(anc)) {
        const ancName = selectedNames.get(anc);
        if (ancName !== undefined && ancName === normNameLower) {
          dupInCell = true;
          break;
        }
        anc = getParent(anc);
      }
      if (dupInCell) continue;
    }

    const isDistinctControl = editableRoot || explicitRole !== "" || hasTableCellPointerAction;

    // 99% same-size parent-bounds containment deduplication: prune redundant clickable
    // wrappers nested >=99% inside a similarly-sized already-selected clickable ancestor,
    // without pruning small action spans inside large table rows/cells.
    if (!isDistinctControl) {
      const cArea = box.width * box.height;
      let redundant = false;
      let anc = parent;
      while (anc) {
        const pBox = selectedRects.get(anc);
        if (pBox && cArea > 0 && !isTableContainerEl(anc)) {
          const pArea = pBox.width * pBox.height;
          const ix1 = Math.max(box.left, pBox.left);
          const iy1 = Math.max(box.top, pBox.top);
          const ix2 = Math.min(box.right, pBox.right);
          const iy2 = Math.min(box.bottom, pBox.bottom);
          const interW = Math.max(0, ix2 - ix1);
          const interH = Math.max(0, iy2 - iy1);
          if ((interW * interH) / cArea >= 0.99 && pArea / cArea <= 1.25) {
            redundant = true;
            break;
          }
        }
        anc = getParent(anc);
      }
      if (redundant) continue;
    }

    selectedRects.set(el, box);
    if (normNameLower !== "") selectedNames.set(el, normNameLower);

    const rowMeta = inTableCell || isTableCellEl(el) ? extractRowMeta(el, name) : null;
    const tableRoot = inFixed || inBodyMain || inTableCell ? findEnclosingTableRoot(el) : null;
    const isPriority = inFixed || matchesQueryTokens(name);
    if (!isPriority) normalCount += 1;
    candidates.push({
      el,
      role,
      name,
      editable: editableRoot,
      rect: {
        x: Math.round(box.left),
        y: Math.round(box.top),
        width: Math.round(box.width),
        height: Math.round(box.height)
      },
      tagName: tag,
      inTableCell: inTableCell || isTableCellEl(el),
      ...(rowMeta !== null ? { rowIndex: rowMeta.rowIndex, rowContext: rowMeta.rowContext } : {}),
      inFixed,
      inBodyMain,
      tableRoot,
      priority: isPriority
    });
  }

  // Drop underlying main-table body clones shadowed by fixed-column overlay clones
  // (works off-viewport AND when horizontally scrolled to a different x coordinate).
  const fixedOverlayEntries = candidates.filter((c) => c.inFixed && c.rect);
  const filtered = candidates.filter((c) => {
    if (!c.inBodyMain || c.inFixed || !c.rect || fixedOverlayEntries.length === 0) return true;
    const cName = norm(c.name || "").toLowerCase();
    return !fixedOverlayEntries.some((f) => {
      if (
        f.rect &&
        Math.abs(f.rect.x - c.rect.x) <= 6 &&
        Math.abs(f.rect.y - c.rect.y) <= 6 &&
        Math.abs(f.rect.width - c.rect.width) <= 10 &&
        Math.abs(f.rect.height - c.rect.height) <= 10
      ) {
        return true;
      }
      const fName = norm(f.name || "").toLowerCase();
      if (
        c.tableRoot !== null &&
        c.tableRoot === f.tableRoot &&
        ((typeof c.rowIndex === "number" && c.rowIndex === f.rowIndex) || (f.rect && Math.abs(f.rect.y - c.rect.y) <= 12)) &&
        (cName === fName || cName === "" || fName === "")
      ) {
        return true;
      }
      if (cName !== "" && cName === fName && f.rect && Math.abs(f.rect.y - c.rect.y) <= 10) {
        return true;
      }
      return false;
    });
  });

  // If filtered exceeds maxNodes, guarantee priority items (file inputs, fixed-column
  // table actions, query matches) survive truncation while preserving DOM order.
  let chosen = filtered;
  if (filtered.length > maxNodes) {
    const keep = new Array(filtered.length).fill(false);
    let keptCount = 0;
    for (let i = 0; i < filtered.length && keptCount < maxNodes; i += 1) {
      if (filtered[i].priority) {
        keep[i] = true;
        keptCount += 1;
      }
    }
    for (let i = 0; i < filtered.length && keptCount < maxNodes; i += 1) {
      if (!keep[i]) {
        keep[i] = true;
        keptCount += 1;
      }
    }
    chosen = filtered.filter((_, idx) => keep[idx]);
  }

  // Count duplicate table-row action labels so identical buttons across rows receive concise row context.
  const labelCounts = new Map();
  for (let i = 0; i < chosen.length; i += 1) {
    const key = norm(chosen[i].name || "").toLowerCase();
    if (!key) continue;
    labelCounts.set(key, (labelCounts.get(key) || 0) + 1);
  }

  const items = [];
  for (let i = 0; i < chosen.length && items.length < maxNodes; i += 1) {
    const cand = chosen[i];
    const refId = "dom-" + (++seq);
    try { cand.el.setAttribute("data-any-ref", refId); } catch {}
    let finalName = cand.name || "";
    const normKey = norm(finalName).toLowerCase();
    if (
      finalName !== "" &&
      cand.inTableCell &&
      typeof cand.rowIndex === "number" &&
      (labelCounts.get(normKey) || 0) > 1
    ) {
      const suffix = cand.rowContext
        ? " [row " + (cand.rowIndex + 1) + ": " + cand.rowContext + "]"
        : " [row " + (cand.rowIndex + 1) + "]";
      finalName = clip(finalName + suffix, 120);
    }
    const entry = {
      refId,
      role: cand.role,
      ...(finalName !== "" ? { name: finalName } : {}),
      ...(cand.editable ? { editable: true } : {}),
      ...(cand.hidden ? { hidden: true } : {}),
      ...(cand.rect ? { rect: cand.rect } : {}),
      tagName: cand.tagName,
      ...(cand.inTableCell ? { inTableCell: true } : {}),
      ...(typeof cand.rowIndex === "number" ? { rowIndex: cand.rowIndex } : {}),
      ...(cand.rowContext ? { rowContext: cand.rowContext } : {})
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
  let targetEl = found.el;
  let matchCount = found.matchCount;
  let matchedIndex = found.matchedIndex;
  let probe = probeHitPoint(targetEl);
  if (!probe.inView || probe.occluded) {
    scrollAndCenter(targetEl);
    probe = probeHitPoint(targetEl);
    if (probe.occluded && found.hasAlternateCandidates !== false) {
      // Scrolling brought the off-viewport target into view where elementFromPoint can
      // distinguish topmost overlays from occluded clones; re-resolve to pick the visible element.
      const retried = resolveTarget(locator, actionHint);
      if (retried && retried.el) {
        targetEl = retried.el;
        if (typeof retried.matchCount === "number") matchCount = retried.matchCount;
        if (typeof retried.matchedIndex === "number") matchedIndex = retried.matchedIndex;
        probe = probeHitPoint(targetEl);
        if (!probe.inView || probe.occluded) {
          scrollAndCenter(targetEl);
          probe = probeHitPoint(targetEl);
        }
      }
    }
  }
  const hitEl = probe.hitEl;
  const hiddenByStyle = isHiddenBySelfOrAncestor(targetEl);
  return {
    ok: true,
    x: probe.x,
    y: probe.y,
    inViewport: probe.inView,
    hitTested: probe.hitChecked === true,
    occluded: probe.occluded === true,
    ...(hiddenByStyle ? { hiddenByStyle: true } : {}),
    tagName: targetEl.tagName || "",
    text: elementText(targetEl).slice(0, 120),
    ...(hitEl ? { hitTagName: hitEl.tagName || "", hitText: elementText(hitEl).slice(0, 120) } : {}),
    ...(typeof matchCount === "number" ? { matchCount } : {}),
    ...(typeof matchedIndex === "number" ? { matchedIndex } : {})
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
  let box = scrollNearest(el);
  let hoverAncestor = null;
  if (box.width <= 0 || box.height <= 0) {
    let anc = el.parentElement;
    for (let depth = 0; depth < 4 && anc; depth += 1) {
      const aTag = (anc.tagName || "").toUpperCase();
      if (aTag === "BODY" || aTag === "HTML") break;
      const ar = typeof anc.getBoundingClientRect === "function" ? anc.getBoundingClientRect() : null;
      if (ar && ar.width > 0 && ar.height > 0) {
        hoverAncestor = anc;
        box = scrollNearest(anc);
        break;
      }
      anc = anc.parentElement;
    }
  }
  const commonInit = { bubbles: true, cancelable: true, composed: true, clientX: box.x, clientY: box.y };
  const dispatchPointerOn = (node, type, bubbles = true) => {
    if (typeof PointerEvent === "function") {
      try { node.dispatchEvent(new PointerEvent(type, { ...commonInit, bubbles, pointerType: "mouse", isPrimary: true })); } catch {}
    }
  };
  const dispatchMouseOn = (node, type, detail = 1, bubbles = true) => {
    if (typeof MouseEvent === "function") {
      try { node.dispatchEvent(new MouseEvent(type, { ...commonInit, bubbles, button: 0, buttons: type.includes("down") ? 1 : 0, detail })); } catch {}
    }
  };
  const dispatchPointer = (type, bubbles = true) => dispatchPointerOn(el, type, bubbles);
  const dispatchMouse = (type, detail = 1, bubbles = true) => dispatchMouseOn(el, type, detail, bubbles);
  if (action === "focus") {
    if (typeof el.focus === "function") {
      try { el.focus({ preventScroll: true }); } catch { el.focus(); }
    }
    return { ok: true, action, x: box.x, y: box.y, tagName: el.tagName || "", challenge: detectVisibleChallenge() };
  }
  if (action === "hover") {
    if (hoverAncestor) {
      dispatchPointerOn(hoverAncestor, "pointerover", true);
      dispatchPointerOn(hoverAncestor, "pointerenter", false);
      dispatchMouseOn(hoverAncestor, "mouseover", 0, true);
      dispatchMouseOn(hoverAncestor, "mouseenter", 0, false);
    }
    dispatchPointer("pointerover", true);
    dispatchPointer("pointerenter", false);
    dispatchMouse("mouseover", 0, true);
    dispatchMouse("mouseenter", 0, false);
    dispatchMouse("mousemove", 0, true);
    return { ok: true, action, x: box.x, y: box.y, tagName: el.tagName || "", challenge: detectVisibleChallenge() };
  }
  const performClick = (detail) => {
    // For display:none hover-overlay triggers inside a visible media wrapper, hover the
    // visible ancestor first so frameworks listening to mouseenter/mouseover can react
    // before the overlay click fires.
    if (hoverAncestor) {
      dispatchPointerOn(hoverAncestor, "pointerover", true);
      dispatchPointerOn(hoverAncestor, "pointerenter", false);
      dispatchMouseOn(hoverAncestor, "mouseover", 0, true);
      dispatchMouseOn(hoverAncestor, "mouseenter", 0, false);
      dispatchMouseOn(hoverAncestor, "mousemove", 0, true);
    }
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

const HTML_NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  amp: "&"
};

/**
 * Derive clean plain text from an HTML snippet with a single `\n` between
 * block-level elements (used as the `text/plain` companion on synthetic
 * `ClipboardEvent('paste')` DataTransfer when `req.html` is supplied without
 * explicit `req.text`).
 */
export function htmlToPlainText(html: string): string {
  if (typeof html !== "string" || html === "") return "";
  const stripped = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(
      /<\/?(?:p|div|section|article|header|footer|aside|main|nav|h[1-6]|li|ul|ol|blockquote|pre|tr|table|thead|tbody|tfoot|figure|figcaption|hr|dt|dd|dl)\b[^>]*>/gi,
      "\n"
    )
    .replace(/<\/(?:td|th)\s*>/gi, " ")
    .replace(/<[^>]+>/g, "");
  const decoded = stripped.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(nbsp|lt|gt|quot|apos|amp));/gi,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      }
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      }
      if (named !== undefined) {
        return HTML_NAMED_ENTITIES[named.toLowerCase()] ?? match;
      }
      return match;
    }
  );
  return decoded
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

export interface DomFillScriptOptions {
  /** When true on fill of a non-empty contenteditable, select all and return needsCdpClear so caller can clear via real CDP Backspace before paste. */
  deferClearToCdp?: boolean;
  /** Optional rich HTML payload for contenteditable paste (sets both text/html and text/plain on DataTransfer). */
  html?: string;
  /** When true on fill, do not clear existing editor contents; collapse caret to the end and append cleanly. */
  append?: boolean;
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

  const htmlPayload = typeof options.html === "string" ? options.html : null;
  const append = mode === "fill" && options.append === true;
  const effectivePlain = value !== "" || htmlPayload === null ? value : htmlToPlainText(htmlPayload);

  return `${header}
  const value = ${JSON.stringify(effectivePlain)};
  const htmlPayload = ${JSON.stringify(htmlPayload)};
  const mode = ${JSON.stringify(mode)};
  const append = ${JSON.stringify(append)};
  const isAppendMode = mode === "type" || append;
  const deferClearToCdp = ${JSON.stringify(options.deferClearToCdp === true && !append)};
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
    const nonEditTag = (target.tagName || "").toUpperCase();
    const nonEditInputType = nonEditTag === "INPUT" ? String(target.type || "text").toLowerCase() : "";
    const nonEditRole = typeof target.getAttribute === "function" ? String(target.getAttribute("role") || "").trim().toLowerCase() : "";
    return {
      ok: false,
      reason: "not_editable",
      tagName: target.tagName || "",
      ...(nonEditInputType ? { inputType: nonEditInputType } : {}),
      ...(nonEditRole ? { role: nonEditRole } : {})
    };
  }
  scrollAndCenter(target);
  if (typeof target.focus === "function") {
    try { target.focus({ preventScroll: true }); } catch { target.focus(); }
  }
  const emitInput = (inputType, data) => {
    try {
      if (typeof InputEvent === "function") {
        target.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, composed: true, inputType, data }));
        return;
      }
    } catch {}
    target.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  };
  const emitChange = () => {
    target.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  };

  if (isInput) {
    const prevValue = String(target.value || "");
    const nextValue = isAppendMode ? prevValue + value : value;
    const isTextarea = (target.tagName || "").toUpperCase() === "TEXTAREA";
    const view =
      (target.ownerDocument && target.ownerDocument.defaultView) ||
      (typeof window !== "undefined" ? window : null);
    const proto = isTextarea
      ? (view && view.HTMLTextAreaElement
          ? view.HTMLTextAreaElement.prototype
          : (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : null))
      : (view && view.HTMLInputElement
          ? view.HTMLInputElement.prototype
          : (typeof HTMLInputElement !== "undefined" ? HTMLInputElement.prototype : null));
    const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(target, nextValue);
    } else {
      target.value = nextValue;
    }
    const tracker = target._valueTracker;
    if (tracker && typeof tracker.setValue === "function") {
      // Force React 16/17/18/19 controlled inputs to observe a value delta even
      // if an earlier raw assignment had already mutated _valueTracker.
      tracker.setValue(prevValue === nextValue ? "" : prevValue);
    }
    emitInput(
      !isAppendMode && nextValue === "" ? "deleteContentBackward" : "insertText",
      isAppendMode ? value : nextValue
    );
    emitChange();
    const actual = String(target.value || "");
    const normalizedExpected = isTextarea ? nextValue.replace(/\\r\\n?/g, "\\n") : nextValue;
    return {
      ok: true,
      kind: "input",
      verified: actual === nextValue || actual === normalizedExpected,
      length: actual.length,
      tagName: target.tagName || "",
      challenge: detectVisibleChallenge()
    };
  }

  // ContentEditable rich-text editor path (WangEditor / Slate.js / ProseMirror / TipTap / Quill / Draft.js).
  // Background-tab safe, zero OS clipboard mutation.
  const normalizeText = (raw) => String(raw || "").replace(/\\r\\n?/g, "\\n");
  const readEditableText = () => {
    const inner = typeof target.innerText === "string" ? target.innerText : null;
    const content = typeof target.textContent === "string" ? target.textContent : "";
    return normalizeText(inner !== null && inner.length > 0 ? inner : content);
  };
  const beforeText = readEditableText();
  const normalizedValue = normalizeText(value);
  const hasHtml = htmlPayload !== null && htmlPayload !== "";
  const expectedLines = normalizedValue.split("\\n").map((line) => line.trim()).filter((line) => line.length > 0);
  const textReflectsExpected = (actualText) => {
    if (!isAppendMode && normalizedValue === "" && !hasHtml) return actualText.trim() === "";
    if (expectedLines.length === 0) return actualText.includes(normalizedValue);
    return expectedLines.every((line) => actualText.includes(line));
  };

  // Select all children on replace fill (cross-OS, no Ctrl vs Meta divergence) or collapse caret to end on type / append fill.
  try {
    const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (sel) {
      if (!isAppendMode && typeof sel.selectAllChildren === "function") {
        sel.selectAllChildren(target);
      } else if (typeof document.createRange === "function") {
        const range = document.createRange();
        range.selectNodeContents(target);
        if (isAppendMode) range.collapse(false);
        if (typeof sel.removeAllRanges === "function") sel.removeAllRanges();
        if (typeof sel.addRange === "function") sel.addRange(range);
      } else if (isAppendMode && typeof sel.collapseToEnd === "function") {
        sel.collapseToEnd();
      }
      if (typeof document.dispatchEvent === "function" && typeof Event === "function") {
        try { document.dispatchEvent(new Event("selectionchange")); } catch {}
      }
    }
  } catch {}

  // When filling a non-empty rich editor in replace mode from CDP, let the caller clear the AST cleanly via
  // real CDP press_key("Backspace") on the selected children before dispatching paste.
  if (mode === "fill" && !append && deferClearToCdp && beforeText.trim() !== "") {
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
  // clipboardData.getData("text/html") / getData("text/plain"), call preventDefault(), and atomically sync internal AST + v-model.
  if (
    (normalizedValue !== "" || hasHtml) &&
    typeof ClipboardEvent === "function" &&
    typeof DataTransfer === "function"
  ) {
    try {
      const dt = new DataTransfer();
      if (htmlPayload !== null) {
        dt.setData("text/html", htmlPayload);
      }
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
        (isAppendMode
          ? (afterPaste.length >= beforeText.length + (expectedLines[0] ? expectedLines[0].length : normalizedValue.length) ||
             (expectedLines.length > 0 && afterPaste.length > beforeText.length && textReflectsExpected(afterPaste)))
          : textReflectsExpected(afterPaste));
      if (pastePrevented || pasteChangedDom) {
        return {
          ok: true,
          kind: "contenteditable",
          astSync: "paste",
          verified: pastePrevented || textReflectsExpected(afterPaste),
          usedFallback: false,
          ...(htmlPayload !== null ? { hasHtml: true } : {}),
          ...(append ? { append: true } : {}),
          length: afterPaste.length,
          tagName: target.tagName || "",
          challenge: detectVisibleChallenge()
        };
      }
    } catch {}
  }

  // Secondary AST-Sync Path: beforeinput -> execCommand("insertHTML"/"insertText") (strictly mutually exclusive
  // so editors that intercept beforeinput never receive a duplicate execCommand insertion).
  let beforeInputHandled = false;
  try {
    if (typeof InputEvent === "function") {
      const biEvent = new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        composed: true,
        inputType: isAppendMode
          ? "insertText"
          : (normalizedValue === "" ? "deleteContentBackward" : "insertReplacementText"),
        data: normalizedValue === "" ? null : normalizedValue
      });
      const notCancelled = target.dispatchEvent(biEvent);
      const afterBi = readEditableText();
      beforeInputHandled =
        notCancelled === false ||
        biEvent.defaultPrevented === true ||
        (normalizedValue !== "" && afterBi !== beforeText) ||
        (!isAppendMode && normalizedValue === "" && beforeText.trim() !== "" && afterBi.trim() === "");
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
      ...(htmlPayload !== null ? { hasHtml: true } : {}),
      ...(append ? { append: true } : {}),
      length: afterBi.length,
      tagName: target.tagName || "",
      challenge: detectVisibleChallenge()
    };
  }

  let execOk = false;
  if (typeof document.execCommand === "function") {
    try {
      if (!isAppendMode && normalizedValue === "" && !hasHtml) {
        execOk = document.execCommand("delete", false);
      } else if (hasHtml) {
        execOk = document.execCommand("insertHTML", false, htmlPayload);
        if (!execOk && normalizedValue !== "") {
          execOk = document.execCommand("insertText", false, normalizedValue);
        }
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
    isAppendMode
      ? (!execOk || (normalizedValue.length > 0 && afterExec === beforeText))
      : (!execOk || !textReflectsExpected(afterExec));

  if (needsFallback) {
    usedFallback = true;
    const lines = normalizedValue.split("\\n");
    if (!isAppendMode) {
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
    ...(htmlPayload !== null ? { hasHtml: true } : {}),
    ...(append ? { append: true } : {}),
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
