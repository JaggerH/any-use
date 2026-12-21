import { describe, expect, it } from "vitest";
import { OmniError } from "@omni-use/core";
import {
  defaultUserDataDirs,
  resolveCdpEndpoint,
  TARGET_OFFLINE_HINT,
  type DiscoveryFs
} from "../src/discovery.js";
import { FakeCdpServer } from "./fake-cdp-server.js";

function virtualFs(files: Record<string, string>): DiscoveryFs {
  return {
    readFileSync(path: string): string {
      if (Object.prototype.hasOwnProperty.call(files, path)) return files[path] as string;
      const error = new Error(`ENOENT: no such file or directory, open '${path}'`) as Error & { code: string };
      error.code = "ENOENT";
      throw error;
    }
  };
}

async function expectTargetOffline(run: () => Promise<unknown>): Promise<OmniError> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(OmniError);
  const omni = caught as OmniError;
  expect(omni.code).toBe("target_offline");
  expect(omni.retryable).toBe(true);
  expect(omni.sideEffectDelivered).toBe("no");
  expect(omni.hint).toBe(TARGET_OFFLINE_HINT);
  return omni;
}

describe("resolveCdpEndpoint discovery", () => {
  it("returns an explicit ws:// cdpUrl directly", async () => {
    const endpoint = await resolveCdpEndpoint({
      cdpUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
      fs: virtualFs({})
    });
    expect(endpoint).toEqual({
      wsUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
      browser: "chrome",
      source: "cdp-url"
    });
  });

  it("honors an explicit browser with ws:// cdpUrl and rejects unknown schemes", async () => {
    const edge = await resolveCdpEndpoint({
      browser: "edge",
      cdpUrl: "wss://127.0.0.1:9444/devtools/browser/edge"
    });
    expect(edge.browser).toBe("edge");
    expect(edge.wsUrl).toBe("wss://127.0.0.1:9444/devtools/browser/edge");

    await expect(resolveCdpEndpoint({ cdpUrl: "ftp://127.0.0.1:9222" })).rejects.toMatchObject({
      name: "OmniError",
      code: "invalid_argument"
    });
  });

  it("queries /json/version for an http:// cdpUrl and infers chrome/edge", async () => {
    const server = new FakeCdpServer({ browserVersion: "Chrome/144.0.1.0" });
    await server.start();
    try {
      const chrome = await resolveCdpEndpoint({ cdpUrl: server.httpUrl });
      expect(chrome.wsUrl).toBe(server.wsUrl);
      expect(chrome.browser).toBe("chrome");
      expect(chrome.browserVersion).toBe("Chrome/144.0.1.0");

      const edgeServer = new FakeCdpServer({ browserVersion: "Edg/144.0.1.0" });
      await edgeServer.start();
      try {
        const edge = await resolveCdpEndpoint({ cdpUrl: `${edgeServer.httpUrl}/json/version` });
        expect(edge.wsUrl).toBe(edgeServer.wsUrl);
        expect(edge.browser).toBe("edge");
      } finally {
        await edgeServer.stop();
      }
    } finally {
      await server.stop();
    }
  });

  it("rejects unreachable http cdpUrl endpoints with target_offline", async () => {
    await expectTargetOffline(async () => {
      await resolveCdpEndpoint({
        cdpUrl: "http://127.0.0.1:1",
        fetch: async () => {
          throw new Error("ECONNREFUSED");
        }
      });
    });
  });

  it("reads DevToolsActivePort from the Linux Chrome user data dir", async () => {
    const dir = "/home/u/.config/google-chrome";
    const endpoint = await resolveCdpEndpoint({
      platform: "linux",
      env: { HOME: "/home/u" },
      fs: virtualFs({
        [`${dir}/DevToolsActivePort`]: "9222\n/devtools/browser/linux-uuid\n"
      })
    });
    expect(endpoint).toEqual({
      wsUrl: "ws://127.0.0.1:9222/devtools/browser/linux-uuid",
      browser: "chrome",
      source: "devtools-active-port",
      port: 9222,
      userDataDir: dir
    });
  });

  it("honors XDG_CONFIG_HOME on Linux and can discover Edge", async () => {
    const endpoint = await resolveCdpEndpoint({
      browser: "edge",
      platform: "linux",
      env: { HOME: "/home/u", XDG_CONFIG_HOME: "/cfg" },
      fs: virtualFs({
        "/cfg/microsoft-edge/DevToolsActivePort": "9333\n/devtools/browser/edge-uuid\n"
      })
    });
    expect(endpoint.browser).toBe("edge");
    expect(endpoint.userDataDir).toBe("/cfg/microsoft-edge");
    expect(endpoint.wsUrl).toBe("ws://127.0.0.1:9333/devtools/browser/edge-uuid");
  });

  it("reads DevToolsActivePort from the macOS Chrome user data dir", async () => {
    const dir = "/Users/u/Library/Application Support/Google/Chrome";
    const endpoint = await resolveCdpEndpoint({
      platform: "darwin",
      env: { HOME: "/Users/u" },
      fs: virtualFs({
        [`${dir}/DevToolsActivePort`]: "9444\n/devtools/browser/mac-uuid\n"
      })
    });
    expect(endpoint.browser).toBe("chrome");
    expect(endpoint.userDataDir).toBe(dir);
    expect(endpoint.wsUrl).toBe("ws://127.0.0.1:9444/devtools/browser/mac-uuid");
  });

  it("reads DevToolsActivePort from the Windows Chrome user data dir", async () => {
    const env = { USERPROFILE: "C:\\Users\\u", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" };
    const dirs = defaultUserDataDirs("chrome", "win32", env);
    expect(dirs[0]).toBe("C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data");
    const endpoint = await resolveCdpEndpoint({
      platform: "win32",
      env,
      fs: virtualFs({
        [`${dirs[0]}\\DevToolsActivePort`]: "9555\n/devtools/browser/win-uuid\n"
      })
    });
    expect(endpoint.browser).toBe("chrome");
    expect(endpoint.port).toBe(9555);
    expect(endpoint.wsUrl).toBe("ws://127.0.0.1:9555/devtools/browser/win-uuid");
  });

  it("probes the Windows profile from inside WSL", async () => {
    const expectedPath = "/mnt/c/Users/WinUser/AppData/Local/Google/Chrome/User Data/DevToolsActivePort";
    const endpoint = await resolveCdpEndpoint({
      browser: "chrome",
      platform: "linux",
      env: {
        HOME: "/home/u",
        WSL_DISTRO_NAME: "Ubuntu",
        USERPROFILE: "C:\\Users\\WinUser"
      },
      fs: virtualFs({
        [expectedPath]: "9666\n/devtools/browser/wsl-uuid\n"
      })
    });
    expect(endpoint.userDataDir).toBe("/mnt/c/Users/WinUser/AppData/Local/Google/Chrome/User Data");
    expect(endpoint.wsUrl).toBe("ws://127.0.0.1:9666/devtools/browser/wsl-uuid");
  });

  it("falls back from Chrome to Edge when Chrome has no active port", async () => {
    const endpoint = await resolveCdpEndpoint({
      platform: "linux",
      env: { HOME: "/home/u" },
      fs: virtualFs({
        "/home/u/.config/microsoft-edge/DevToolsActivePort": "9777\n/devtools/browser/edge-fallback\n"
      })
    });
    expect(endpoint.browser).toBe("edge");
    expect(endpoint.wsUrl).toBe("ws://127.0.0.1:9777/devtools/browser/edge-fallback");
  });

  it("supports an explicit userDataDir override", async () => {
    const endpoint = await resolveCdpEndpoint({
      browser: "chrome",
      userDataDir: "/custom/profile",
      platform: "linux",
      env: {},
      fs: virtualFs({
        "/custom/profile/DevToolsActivePort": "9888\n/devtools/browser/custom\n"
      })
    });
    expect(endpoint.userDataDir).toBe("/custom/profile");
    expect(endpoint.port).toBe(9888);
  });

  it("throws target_offline with the inspect hint when no browser endpoint is found", async () => {
    const error = await expectTargetOffline(() =>
      resolveCdpEndpoint({ platform: "linux", env: { HOME: "/home/u" }, fs: virtualFs({}) })
    );
    expect(error.message).toContain("No Chrome/Edge DevToolsActivePort");
    expect(error.hint).toContain("chrome://inspect/#remote-debugging");
    expect(error.hint).toContain("--cdp-url");
  });

  it("skips malformed DevToolsActivePort files and throws target_offline", async () => {
    await expectTargetOffline(() =>
      resolveCdpEndpoint({
        platform: "linux",
        env: { HOME: "/home/u" },
        fs: virtualFs({
          "/home/u/.config/google-chrome/DevToolsActivePort": "not-a-port\n/devtools/browser/x\n"
        })
      })
    );
  });
});
