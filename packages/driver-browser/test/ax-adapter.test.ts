import { describe, expect, it } from "vitest";
import { OmniError, type A11yNode } from "@omni-use/core";
import {
  assertNoBrowserChallenge,
  axTreeToA11yNodes,
  convertAxTree,
  detectBrowserChallenge,
  type CdpAXTree
} from "../src/ax-adapter.js";

const sampleTree: CdpAXTree = {
  nodes: [
    {
      nodeId: "1",
      role: { value: "RootWebArea" },
      name: { value: "Example" },
      backendDOMNodeId: 1,
      childIds: ["2", "ignored-3", "4", "5"]
    },
    {
      nodeId: "2",
      role: { value: "TextField" },
      name: { value: "Search" },
      backendDOMNodeId: 2,
      parentId: "1",
      properties: [
        { name: "focusable", value: { type: "boolean", value: true } },
        { name: "focused", value: { type: "boolean", value: true } }
      ]
    },
    {
      nodeId: "ignored-3",
      ignored: true,
      backendDOMNodeId: 3,
      parentId: "1",
      childIds: ["6"]
    },
    {
      nodeId: "6",
      role: { value: "Button" },
      name: { value: "Submit order" },
      backendDOMNodeId: 6,
      parentId: "ignored-3",
      properties: [
        { name: "disabled", value: { type: "boolean", value: true } },
        { name: "focusable", value: { type: "boolean", value: true } }
      ]
    },
    {
      nodeId: "4",
      role: { value: "StaticText" },
      name: { value: "Welcome" },
      backendDOMNodeId: 4,
      parentId: "1"
    },
    {
      nodeId: "5",
      role: { value: "Link" },
      name: { value: "Help" },
      backendDOMNodeId: 5,
      parentId: "1",
      value: { value: "https://example.com/help" }
    }
  ]
};

describe("ax-adapter: CDP AX tree conversion", () => {
  it("converts CDP AX nodes to A11yNode[], preserving roles, names, values and state", () => {
    const converted = convertAxTree(sampleTree);
    expect(converted.nodes).toHaveLength(1);
    const root = converted.nodes[0] as A11yNode;
    expect(root.role).toBe("WebArea");
    expect(root.name).toBe("Example");
    expect(root.key).toBe("dom-1");
    expect(root.interactive).toBe(false);
    expect(root.children?.map((node) => node.role)).toEqual(["textbox", "button", "text", "link"]);

    const textbox = root.children?.[0] as A11yNode;
    expect(textbox.name).toBe("Search");
    expect(textbox.focused).toBe(true);
    expect(textbox.interactive).toBe(true);
    expect(textbox.key).toBe("dom-2");

    const button = root.children?.[1] as A11yNode;
    expect(button.name).toBe("Submit order");
    expect(button.disabled).toBe(true);
    expect(button.interactive).toBe(true);
    expect(button.key).toBe("dom-6");

    const link = root.children?.[3] as A11yNode;
    expect(link.value).toBe("https://example.com/help");

    expect(converted.backendByKey.get("dom-1")).toBe(1);
    expect(converted.backendByKey.get("dom-2")).toBe(2);
    expect(converted.backendByKey.get("dom-6")).toBe(6);
    expect(converted.backendByKey.get("dom-5")).toBe(5);

    const buttonMeta = converted.byBackendId.get(6);
    expect(buttonMeta?.disabled).toBe(true);
    expect(buttonMeta?.role).toBe("button");
    expect(axTreeToA11yNodes(sampleTree)).toEqual(converted.nodes);
  });

  it("handles empty or missing trees", () => {
    expect(convertAxTree(undefined).nodes).toEqual([]);
    expect(convertAxTree({ nodes: [] }).flat).toEqual([]);
    expect(axTreeToA11yNodes([])).toEqual([]);
  });

  it("skips empty InlineTextBox noise and lifts ignored wrappers", () => {
    const tree: CdpAXTree = {
      nodes: [
        { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "T" }, backendDOMNodeId: 1, childIds: ["ign", "static"] },
        { nodeId: "ign", ignored: true, backendDOMNodeId: 2, parentId: "r", childIds: ["btn"] },
        { nodeId: "btn", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: 3, parentId: "ign" },
        { nodeId: "static", role: { value: "StaticText" }, name: { value: "Hello" }, backendDOMNodeId: 4, parentId: "r", childIds: ["inline"] },
        { nodeId: "inline", role: { value: "InlineTextBox" }, backendDOMNodeId: 4, parentId: "static" }
      ]
    };
    const converted = convertAxTree(tree);
    const root = converted.nodes[0] as A11yNode;
    expect(root.children?.map((node) => `${node.role}:${node.name}`)).toEqual(["button:Go", "text:Hello"]);
  });
});

describe("ax-adapter: challenge detection", () => {
  it("detects challenge URLs", () => {
    expect(detectBrowserChallenge({ url: "https://example.com/account/access" })).toBe("account-access");
    expect(detectBrowserChallenge({ url: "https://example.com/captcha?next=/x" })).toBe("captcha");
    expect(detectBrowserChallenge({ url: "https://challenges.cloudflare.com/turnstile/v0/api.js" })).toBe("cloudflare-turnstile");
    expect(detectBrowserChallenge({ url: "https://example.com/normal" })).toBeNull();
  });

  it("detects Cloudflare Turnstile, hCaptcha, reCAPTCHA, GeeTest and Arkose markers", () => {
    expect(detectBrowserChallenge({ title: "Just a moment..." })).toBe("cloudflare-turnstile");
    expect(detectBrowserChallenge({ title: "Checking if the site connection is secure" })).toBe("cloudflare-turnstile");
    expect(detectBrowserChallenge({ nodes: [{ role: "text", name: "Please complete the hCaptcha" }] })).toBe("hcaptcha");
    expect(detectBrowserChallenge({ nodes: [{ role: "text", name: "Protected by reCAPTCHA" }] })).toBe("recaptcha");
    expect(detectBrowserChallenge({ nodes: [{ role: "text", name: "GeeTest verification" }] })).toBe("geetest");
    expect(detectBrowserChallenge({ nodes: [{ role: "text", name: "Arkose Labs challenge" }] })).toBe("arkose");
  });

  it("detects generic human-verification / CAPTCHA nodes", () => {
    expect(
      detectBrowserChallenge({
        title: "Verification required",
        nodes: [{ role: "WebArea", name: "Verification required", children: [{ role: "button", name: "Verify you are human" }] }]
      })
    ).toBe("captcha");
    expect(detectBrowserChallenge({
      nodes: [{ role: "text", name: "I'm not a robot" }]
    })).toBe("captcha");
    expect(detectBrowserChallenge({ title: "Welcome", nodes: [{ role: "button", name: "Search" }] })).toBeNull();
  });

  it("assertNoBrowserChallenge throws non-retryable challenge_detected with sideEffectDelivered no", () => {
    let caught: unknown;
    try {
      assertNoBrowserChallenge({ url: "https://example.com/captcha" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(OmniError);
    const omni = caught as OmniError;
    expect(omni.code).toBe("challenge_detected");
    expect(omni.retryable).toBe(false);
    expect(omni.sideEffectDelivered).toBe("no");
    expect(omni.hint).toContain("Do not solve");
    expect(() => assertNoBrowserChallenge({ title: "Normal page" })).not.toThrow();
  });
});
