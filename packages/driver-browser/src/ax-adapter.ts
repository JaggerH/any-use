import { INTERACTIVE_ROLES, OmniError, type A11yNode } from "@omni-use/core";

export interface CdpAXValue {
  type?: string;
  value?: string | number | boolean;
}

export interface CdpAXProperty {
  name?: string;
  value?: CdpAXValue;
}

export interface CdpAXNode {
  nodeId?: string;
  ignored?: boolean;
  role?: CdpAXValue;
  name?: CdpAXValue;
  description?: CdpAXValue;
  value?: CdpAXValue;
  properties?: CdpAXProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
  parentId?: string;
}

export interface CdpAXTree {
  nodes?: CdpAXNode[];
}

export interface ConvertedAxNode {
  nodeId: string;
  role: string;
  rawRole: string;
  name?: string;
  value?: string | number | boolean;
  disabled?: boolean;
  focused?: boolean;
  interactive: boolean;
  backendDOMNodeId?: number;
  key?: string;
  node: A11yNode;
}

export interface ConvertedAxTree {
  /** Accessibility tree converted into core A11yNode roots. */
  nodes: A11yNode[];
  /** Flat list preserving backendDOMNodeId / state metadata alongside each A11yNode. */
  flat: ConvertedAxNode[];
  /** Snapshot A11yNode.key -> CDP backendDOMNodeId. */
  backendByKey: Map<string, number>;
  /** CDP backendDOMNodeId -> converted node (first occurrence wins). */
  byBackendId: Map<number, ConvertedAxNode>;
}

const ROLE_MAP: Record<string, string> = {
  RootWebArea: "WebArea",
  WebArea: "WebArea",
  StaticText: "text",
  InlineTextBox: "text",
  LineBreak: "text",
  TextField: "textbox",
  SearchBox: "searchbox",
  TextArea: "textarea",
  ComboBox: "combobox",
  CheckBox: "checkbox",
  RadioButton: "radio",
  ToggleButton: "switch",
  Slider: "slider",
  SpinButton: "spinbutton",
  ListBox: "listbox",
  ListBoxOption: "option",
  MenuItem: "menuitem",
  MenuItemCheckBox: "menuitemcheckbox",
  MenuItemRadio: "menuitemradio",
  Tab: "tab",
  TreeItem: "treeitem",
  Button: "button",
  Link: "link",
  Heading: "heading",
  Image: "img",
  Dialog: "dialog",
  Alert: "alert",
  List: "list",
  ListItem: "listitem",
  Paragraph: "paragraph",
  Group: "group",
  GenericContainer: "generic",
  Banner: "banner",
  Navigation: "navigation",
  Main: "main",
  Form: "form",
  Table: "table",
  Row: "row",
  Cell: "cell",
  Status: "status",
  Tooltip: "tooltip",
  ProgressBar: "progressbar",
  ScrollBar: "scrollbar"
};

function normalizeRole(rawRole: string): string {
  if (rawRole === "") return "generic";
  const mapped = ROLE_MAP[rawRole];
  if (mapped !== undefined) return mapped;
  if (rawRole === rawRole.toLowerCase()) return rawRole;
  const lowerMapped = ROLE_MAP[rawRole.charAt(0).toUpperCase() + rawRole.slice(1)];
  if (lowerMapped !== undefined) return lowerMapped;
  return rawRole.toLowerCase();
}

function primitiveValue(value: CdpAXValue | undefined): string | number | boolean | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = value.value;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") return raw;
  return String(raw);
}

function nodeNameOf(axNode: CdpAXNode): string | undefined {
  const raw = primitiveValue(axNode.name);
  if (raw === undefined) return undefined;
  const text = String(raw);
  return text === "" ? undefined : text;
}

function propertyMap(axNode: CdpAXNode): Map<string, string | number | boolean> {
  const props = new Map<string, string | number | boolean>();
  if (!Array.isArray(axNode.properties)) return props;
  for (const prop of axNode.properties) {
    if (prop === null || typeof prop !== "object" || typeof prop.name !== "string") continue;
    const value = primitiveValue(prop.value);
    if (value !== undefined) props.set(prop.name, value);
  }
  return props;
}

/**
 * Convert CDP `Accessibility.getFullAXTree` nodes into core `A11yNode[]`,
 * preserving backendDOMNodeId mapping, disabled/focused state and interactive inference.
 */
export function convertAxTree(input: CdpAXTree | CdpAXNode[] | undefined | null): ConvertedAxTree {
  const rawNodes: CdpAXNode[] = Array.isArray(input)
    ? input
    : input !== null && input !== undefined && Array.isArray(input.nodes)
      ? input.nodes
      : [];

  const byId = new Map<string, CdpAXNode>();
  const orderedIds: string[] = [];
  for (const node of rawNodes) {
    if (node === null || typeof node !== "object" || typeof node.nodeId !== "string" || node.nodeId === "") continue;
    if (!byId.has(node.nodeId)) {
      byId.set(node.nodeId, node);
      orderedIds.push(node.nodeId);
    }
  }

  const parentOf = new Map<string, string>();
  const explicitChildren = new Map<string, string[]>();
  for (const id of orderedIds) {
    const node = byId.get(id) as CdpAXNode;
    if (Array.isArray(node.childIds)) {
      const valid: string[] = [];
      for (const childId of node.childIds) {
        if (typeof childId === "string" && byId.has(childId)) {
          valid.push(childId);
          if (childId !== id && !parentOf.has(childId)) parentOf.set(childId, id);
        }
      }
      if (valid.length > 0) explicitChildren.set(id, valid);
    }
    if (typeof node.parentId === "string" && byId.has(node.parentId) && node.parentId !== id) {
      parentOf.set(id, node.parentId);
    }
  }

  const derivedChildren = new Map<string, string[]>();
  for (const id of orderedIds) {
    const parent = parentOf.get(id);
    if (parent === undefined) continue;
    const list = derivedChildren.get(parent);
    if (list === undefined) derivedChildren.set(parent, [id]);
    else list.push(id);
  }

  const getChildren = (id: string): string[] => {
    const explicit = explicitChildren.get(id);
    const derived = derivedChildren.get(id);
    if (explicit === undefined) return derived ?? [];
    if (derived === undefined || derived.length === 0) return explicit;
    const merged = [...explicit];
    for (const child of derived) {
      if (!merged.includes(child)) merged.push(child);
    }
    return merged;
  };

  const roots = orderedIds.filter((id) => !parentOf.has(id));
  if (roots.length === 0 && orderedIds.length > 0) roots.push(orderedIds[0] as string);

  const flat: ConvertedAxNode[] = [];
  const backendByKey = new Map<string, number>();
  const byBackendId = new Map<number, ConvertedAxNode>();
  const keyUseCount = new Map<string, number>();
  const seen = new Set<string>();

  function convertList(ids: string[]): A11yNode[] {
    const result: A11yNode[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const axNode = byId.get(id);
      if (axNode === undefined) continue;
      const children = getChildren(id);

      if (axNode.ignored === true) {
        result.push(...convertList(children));
        continue;
      }

      const rawRole = primitiveValue(axNode.role);
      if (rawRole === undefined) {
        result.push(...convertList(children));
        continue;
      }
      const rawRoleText = String(rawRole);

      const convertedChildren = convertList(children);

      // Inline text runs repeat their StaticText parent's content; skip empty noise.
      if (rawRoleText === "InlineTextBox" && nodeNameOf(axNode) === undefined) {
        result.push(...convertedChildren);
        continue;
      }

      const role = normalizeRole(rawRoleText);
      const roleLower = role.toLowerCase();
      const name = nodeNameOf(axNode);
      const value = primitiveValue(axNode.value);
      const props = propertyMap(axNode);
      const interactive = INTERACTIVE_ROLES.has(roleLower) ||
        props.get("focusable") === true ||
        props.get("clickable") === true ||
        props.get("editable") === true;
      const disabled = props.get("disabled") === true ? true : undefined;
      const focused = props.get("focused") === true ? true : undefined;
      const backendDOMNodeId = typeof axNode.backendDOMNodeId === "number" && Number.isFinite(axNode.backendDOMNodeId)
        ? axNode.backendDOMNodeId
        : undefined;

      const baseKey = backendDOMNodeId !== undefined ? `dom-${backendDOMNodeId}` : `ax-${id}`;
      const keyUse = keyUseCount.get(baseKey) ?? 0;
      keyUseCount.set(baseKey, keyUse + 1);
      const key = keyUse === 0 ? baseKey : `${baseKey}-${id}`;

      const a11yNode: A11yNode = {
        role,
        interactive,
        key
      };
      if (name !== undefined) a11yNode.name = name;
      if (value !== undefined && value !== "") a11yNode.value = value;
      if (disabled === true) a11yNode.disabled = true;
      if (focused === true) a11yNode.focused = true;
      if (convertedChildren.length > 0) a11yNode.children = convertedChildren;

      const converted: ConvertedAxNode = {
        nodeId: id,
        role,
        rawRole: rawRoleText,
        interactive,
        key,
        node: a11yNode
      };
      if (name !== undefined) converted.name = name;
      if (value !== undefined) converted.value = value;
      if (disabled === true) converted.disabled = true;
      if (focused === true) converted.focused = true;
      if (backendDOMNodeId !== undefined) {
        converted.backendDOMNodeId = backendDOMNodeId;
        backendByKey.set(key, backendDOMNodeId);
        const existing = byBackendId.get(backendDOMNodeId);
        if (existing === undefined || (existing.value === undefined && value !== undefined)) {
          byBackendId.set(backendDOMNodeId, converted);
        }
      }

      flat.push(converted);
      result.push(a11yNode);
    }
    return result;
  }

  const nodes = convertList(roots);

  // Guard against disconnected cycles / nodes not reachable from detected roots.
  for (const id of orderedIds) {
    if (seen.has(id)) continue;
    const remaining = convertList([id]);
    nodes.push(...remaining);
  }

  return { nodes, flat, backendByKey, byBackendId };
}

/** Convenience wrapper returning only the A11yNode[] roots. */
export function axTreeToA11yNodes(input: CdpAXTree | CdpAXNode[] | undefined | null): A11yNode[] {
  return convertAxTree(input).nodes;
}

export type BrowserChallengeType =
  | "cloudflare-turnstile"
  | "hcaptcha"
  | "recaptcha"
  | "geetest"
  | "arkose"
  | "account-access"
  | "captcha";

export interface BrowserChallengeInfo {
  url?: string;
  title?: string;
  nodes?: A11yNode[];
}

function flattenNodeText(nodes: A11yNode[] | undefined): string {
  if (!Array.isArray(nodes)) return "";
  const parts: string[] = [];
  const stack: A11yNode[] = [...nodes].reverse();
  let guard = 0;
  while (stack.length > 0 && guard < 20_000) {
    guard += 1;
    const node = stack.pop();
    if (node === undefined) continue;
    if (typeof node.role === "string") parts.push(node.role);
    if (typeof node.name === "string") parts.push(node.name);
    if (node.value !== undefined) parts.push(String(node.value));
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        const child = node.children[i];
        if (child !== undefined) stack.push(child);
      }
    }
  }
  return parts.join(" ");
}

function safePathname(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname.toLowerCase();
  } catch {
    return rawUrl.toLowerCase();
  }
}

/**
 * Detect common human-verification / security challenge pages.
 * Returns the challenge type, or null when none is present.
 */
export function detectBrowserChallenge(info: BrowserChallengeInfo): BrowserChallengeType | null {
  const url = info.url ?? "";
  const title = info.title ?? "";
  const nodeText = flattenNodeText(info.nodes);
  const combined = `${url}\n${title}\n${nodeText}`;

  // Explicit URL markers first.
  if (/challenges\.cloudflare\.com|\/cdn-cgi\/challenge-platform/i.test(url)) return "cloudflare-turnstile";
  if (/\/account\/access(?:[/?#]|$)/i.test(url) || /account\/access/i.test(safePathname(url))) return "account-access";
  const pathname = safePathname(url);
  if (/\/(?:captcha|challenge|verify)(?:[/?#]|$)/i.test(url) || /\/(?:captcha|challenge|verify)(?:\/|$)/i.test(pathname)) {
    return "captcha";
  }

  // Named verification vendors.
  if (/geetest|gt_captcha/i.test(combined)) return "geetest";
  if (/arkose|funcaptcha|arkoselabs/i.test(combined)) return "arkose";
  if (/hcaptcha/i.test(combined)) return "hcaptcha";
  if (/recaptcha|g-recaptcha|google\.com\/recaptcha/i.test(combined)) return "recaptcha";
  if (/turnstile|cf-turnstile|cf_chl|cf-chl|just a moment|checking if the site connection is secure|attention required!\s*\|\s*cloudflare|cloudflare ray id/i.test(combined)) {
    return "cloudflare-turnstile";
  }
  if (/\bcloudflare\b/i.test(combined) && /(verify|challenge|security|connection|human)/i.test(combined)) {
    return "cloudflare-turnstile";
  }

  // Generic human verification / CAPTCHA markers (title or AX tree text).
  const markerText = `${title}\n${nodeText}`;
  if (
    /\bcaptcha\b|i'?m not a robot|verify (?:that )?you are (?:a )?human|verify you are human|human verification|complete the (?:human )?verification|verification required|please verify|security check|robot check|are you a robot/i
      .test(markerText)
  ) {
    return "captcha";
  }

  return null;
}

/** Build the standard non-bypassable challenge_detected OmniError. */
export function challengeDetectedError(type: BrowserChallengeType): OmniError {
  return new OmniError(
    "challenge_detected",
    `Human verification / CAPTCHA challenge detected (${type}).`,
    {
      retryable: false,
      sideEffectDelivered: "no",
      hint: "Do not solve, click, retry or bypass the challenge. Ask the user to complete it manually, then take a fresh snapshot."
    }
  );
}

/** Throw OmniError('challenge_detected') immediately when a challenge page is detected. */
export function assertNoBrowserChallenge(info: BrowserChallengeInfo): void {
  const challenge = detectBrowserChallenge(info);
  if (challenge !== null) throw challengeDetectedError(challenge);
}
