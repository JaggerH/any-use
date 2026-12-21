import { OmniError } from "@omni-use/core";
import type { A11yNode, A11yRect } from "@omni-use/core";

/** Android screen bounds parsed from `uiautomator` `bounds="[x1,y1][x2,y2]"`. */
export interface UiBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Bounds plus the tap point at the center of the element. */
export interface UiBoundsWithCenter extends UiBounds {
  center: { x: number; y: number };
}

const BOUNDS_PATTERN = /^\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]\s*\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]$/;

/**
 * Parse an Android `bounds="[x1,y1][x2,y2]"` attribute into `{x,y,width,height}`
 * plus its center point. Returns `undefined` for missing or malformed bounds.
 */
export function parseBounds(raw: string | undefined | null): UiBoundsWithCenter | undefined {
  if (typeof raw !== "string") return undefined;
  const match = BOUNDS_PATTERN.exec(raw.trim());
  if (!match) return undefined;
  const x1 = Number(match[1]);
  const y1 = Number(match[2]);
  const x2 = Number(match[3]);
  const y2 = Number(match[4]);
  if (![x1, y1, x2, y2].every((value) => Number.isFinite(value))) return undefined;
  const x = Math.min(x1, x2);
  const y = Math.min(y1, y2);
  const width = Math.max(0, Math.abs(x2 - x1));
  const height = Math.max(0, Math.abs(y2 - y1));
  return {
    x,
    y,
    width,
    height,
    center: { x: x + width / 2, y: y + height / 2 }
  };
}

/** Center point of an `A11yRect`. */
export function boundsCenter(rect: A11yRect): { x: number; y: number } {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

interface RawAttributeMap {
  [name: string]: string;
}

interface RawTag {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  attrs: RawAttributeMap;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0"
};

/** Decode XML character/entity references used by uiautomator dumps. */
export function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    const named = NAMED_ENTITIES[entity.toLowerCase()];
    return named !== undefined ? named : whole;
  });
}

function parseAttributes(source: string): RawAttributeMap {
  const attrs: RawAttributeMap = {};
  const pattern = /([A-Za-z_][A-Za-z0-9_:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const name = match[1] as string;
    const rawValue = match[2] !== undefined ? match[2] : (match[3] ?? "");
    attrs[name] = decodeXmlEntities(rawValue);
  }
  return attrs;
}

function parseRawTag(raw: string): RawTag | null {
  let body = raw.trim();
  if (body.length === 0) return null;
  let closing = false;
  if (body.startsWith("/")) {
    closing = true;
    body = body.slice(1).trimStart();
  }
  let selfClosing = false;
  if (body.endsWith("/")) {
    selfClosing = true;
    body = body.slice(0, -1).trimEnd();
  }
  const nameMatch = /^([A-Za-z_][A-Za-z0-9_:.-]*)/.exec(body);
  if (!nameMatch) return null;
  const name = nameMatch[1] as string;
  const rest = body.slice(nameMatch[0].length);
  if (closing) {
    return { name, closing: true, selfClosing: false, attrs: {} };
  }
  return { name, closing: false, selfClosing, attrs: parseAttributes(rest) };
}

/** Scan the tag stream of an XML document (handles declaration/comments/quoted `>`). */
function tokenizeTags(xml: string): RawTag[] {
  const tags: RawTag[] = [];
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) break;
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt) || xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    let j = lt + 1;
    let quote: string | null = null;
    for (; j < xml.length; j += 1) {
      const ch = xml[j] as string;
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
    }
    if (j >= xml.length) break;
    const tag = parseRawTag(xml.slice(lt + 1, j));
    if (tag !== null) tags.push(tag);
    i = j + 1;
  }
  return tags;
}

/** Map an Android view class name to a stable, ARIA-ish role string. */
export function roleFromAndroidClass(className: string): string {
  const trimmed = className.trim();
  if (trimmed.length === 0) return "view";
  const short = trimmed.slice(trimmed.lastIndexOf(".") + 1).replace(/\$/g, "");
  const lower = short.toLowerCase();
  if (lower.includes("radiobutton") || lower.includes("radiogroup") || lower.includes("radio")) return "radio";
  if (lower.includes("checkbox") || lower.includes("checkedtextview")) return "checkbox";
  if (lower.includes("togglebutton") || lower.includes("switch") || lower.includes("materialswitch")) return "switch";
  if (lower.includes("imagebutton") || lower.includes("button")) return "button";
  if (lower.includes("edittext") || lower.includes("textinput") || lower.includes("searchview")) return "textbox";
  if (lower.includes("autocompletetextview")) return "combobox";
  if (lower.includes("spinner") || lower.includes("dropdown")) return "combobox";
  if (lower.includes("seekbar") || lower.includes("ratingbar") || lower.includes("slider")) return "slider";
  if (lower.includes("textview")) return "text";
  if (lower.includes("imageview") || lower.includes("image")) return "image";
  if (lower.includes("webview")) return "webview";
  if (lower.includes("horizontal")) return "scroll"; // HorizontalScrollView
  if (lower.includes("scrollview") || lower.includes("scroll")) return "scroll";
  if (lower.includes("recyclerview") || lower.includes("listview") || lower.includes("gridview")) return "list";
  if (lower.includes("progressbar") || lower.includes("progress")) return "progressbar";
  if (lower.includes("toolbar") || lower.includes("actionbar")) return "toolbar";
  if (lower.includes("tabwidget") || lower.includes("tablayout") || lower.includes("tabbar")) return "tablist";
  if (lower.includes("tab")) return "tab";
  if (lower.includes("viewpager")) return "panel";
  if (lower.includes("layout") || lower.includes("viewgroup") || lower.includes("container")) return "container";
  if (lower.includes("dialog")) return "dialog";
  if (lower.includes("decorview") || lower.includes("rootview") || lower === "view") return "view";
  return lower.length > 0 ? lower : "view";
}

const INTERACTIVE_ROLE_SET: ReadonlySet<string> = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "combobox",
  "tab",
  "listbox",
  "menuitem",
  "option"
]);

function isInteractiveAttributes(role: string, className: string, attrs: RawAttributeMap): boolean {
  if (attrs.clickable === "true" || attrs["long-clickable"] === "true" || attrs.checkable === "true") return true;
  if (INTERACTIVE_ROLE_SET.has(role)) return true;
  const short = className.slice(className.lastIndexOf(".") + 1).toLowerCase();
  return (
    short.includes("button") ||
    short.includes("edittext") ||
    short.includes("checkbox") ||
    short.includes("switch") ||
    short.includes("radiobutton") ||
    short.includes("togglebutton") ||
    short.includes("seekbar") ||
    short.includes("spinner")
  );
}

interface ParseContext {
  resourceIdCounts: Map<string, number>;
}

function convertNode(attrs: RawAttributeMap, ctx: ParseContext): A11yNode {
  const className = attrs.class ?? attrs["android:class"] ?? attrs.className ?? "";
  let role = roleFromAndroidClass(className);

  const clickable = attrs.clickable === "true";
  const longClickable = attrs["long-clickable"] === "true";
  const checkable = attrs.checkable === "true";
  const scrollable = attrs.scrollable === "true";
  const text = attrs.text ?? "";
  const contentDesc = attrs["content-desc"] ?? "";
  const resourceId = attrs["resource-id"] ?? "";

  if (scrollable && (role === "view" || role === "container")) {
    role = "scroll";
  }

  const interactive = isInteractiveAttributes(role, className, attrs);
  const name = contentDesc.length > 0 ? contentDesc : text.length > 0 ? text : undefined;
  const isTextInput = role === "textbox" || role === "searchbox" || role === "combobox";

  const node: A11yNode = {
    role,
    interactive
  };
  if (name !== undefined) node.name = name;
  if ((isTextInput || role === "text") && text.length > 0) {
    node.value = text;
  }
  if (attrs.enabled !== undefined) {
    if (attrs.enabled === "false" || attrs.enabled === "0") node.disabled = true;
    else node.disabled = false;
  }
  if (attrs.focused === "true") node.focused = true;
  if (resourceId.length > 0) {
    const count = ctx.resourceIdCounts.get(resourceId) ?? 0;
    ctx.resourceIdCounts.set(resourceId, count + 1);
    node.key = count === 0 ? resourceId : `${resourceId}#${count}`;
  }
  const bounds = parseBounds(attrs.bounds);
  if (bounds !== undefined) {
    node.rect = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  }
  // Attributes extracted for completeness / debugging parity.
  void clickable;
  void longClickable;
  void checkable;
  return node;
}

interface Frame {
  kind: "root" | "node" | "other";
  node?: A11yNode;
}

/**
 * Parse the XML emitted by `adb exec-out uiautomator dump /dev/tty` into
 * `@omni-use/core` `A11yNode[]` roots (children of `<hierarchy>`).
 */
export function parseUiAutomatorXml(xml: string): A11yNode[] {
  if (typeof xml !== "string" || xml.trim() === "") {
    throw new OmniError("invalid_argument", "uiautomator XML is empty.", {
      hint: "Run `adb exec-out uiautomator dump /dev/tty` and pass its XML output."
    });
  }
  const tags = tokenizeTags(xml);
  const roots: A11yNode[] = [];
  const ctx: ParseContext = { resourceIdCounts: new Map() };
  const stack: Frame[] = [{ kind: "root" }];
  let nodeCount = 0;

  const append = (node: A11yNode): void => {
    const parent = stack[stack.length - 1] as Frame;
    if (parent.kind === "node" && parent.node !== undefined) {
      (parent.node.children ??= []).push(node);
    } else if (parent.kind === "root") {
      roots.push(node);
    }
  };

  for (const tag of tags) {
    const lowerName = tag.name.toLowerCase();
    if (tag.closing) {
      if (lowerName === "node") {
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if ((stack[i] as Frame).kind === "node") {
            stack.splice(i, 1);
            break;
          }
        }
      } else if (lowerName === "hierarchy") {
        if (stack.length > 1) {
          const top = stack[stack.length - 1] as Frame;
          if (top.kind === "root" || top.kind === "other") stack.pop();
        }
      } else if (stack.length > 1) {
        const top = stack[stack.length - 1] as Frame;
        if (top.kind === "other") stack.pop();
      }
      continue;
    }
    if (lowerName === "node") {
      const node = convertNode(tag.attrs, ctx);
      append(node);
      nodeCount += 1;
      if (!tag.selfClosing) stack.push({ kind: "node", node });
    } else if (lowerName === "hierarchy") {
      if (!tag.selfClosing) stack.push({ kind: "root" });
    } else if (!tag.selfClosing) {
      stack.push({ kind: "other" });
    }
  }

  if (nodeCount === 0) {
    throw new OmniError("invalid_argument", "uiautomator XML did not contain any <node> elements.", {
      hint: "Ensure `uiautomator dump` succeeded and returned a <hierarchy> document."
    });
  }
  return roots;
}
