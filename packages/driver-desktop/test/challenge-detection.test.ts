import { describe, expect, it } from "vitest";
import { CHALLENGE_INTERVENTION_HINT, parseTarget } from "@any-use/core";
import { DesktopA11yDriver } from "../src/index.js";

describe("Desktop bilingual challenge detection", () => {
  it("detects Chinese and English challenges on agent-desktop snapshot while ignoring ordinary SMS login text", async () => {
    const challengeDriver = new DesktopA11yDriver({
      platform: "linux",
      exec: async (_cmd, args) => {
        if (args.includes("--version")) return { exitCode: 0, stdout: "agent-desktop 0.1.0", stderr: "" };
        if (args.includes("snapshot")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                tree: {
                  role: "Window",
                  name: "安全验证",
                  children: [{ role: "StaticText", name: "请拖动滑块完成拼图" }]
                }
              }
            }),
            stderr: ""
          };
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
      }
    });

    await expect(challengeDriver.snapshot(parseTarget("desktop:app/Browser"))).rejects.toMatchObject({
      code: "challenge_detected",
      sideEffectDelivered: "no",
      hint: CHALLENGE_INTERVENTION_HINT,
      details: {
        provider: "yidun_or_slider",
        signal: "text:拖动滑块",
        target: "desktop:app/Browser"
      }
    });
    await challengeDriver.close();

    // Ordinary Chinese SMS 2FA dialog titled "安全验证" and HackerOne "Attention required" modal must NOT false-positive
    const normalDriver = new DesktopA11yDriver({
      platform: "linux",
      exec: async (_cmd, args) => {
        if (args.includes("--version")) return { exitCode: 0, stdout: "agent-desktop 0.1.0", stderr: "" };
        if (args.includes("snapshot")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                tree: {
                  role: "Window",
                  name: "安全验证",
                  children: [
                    { role: "Dialog", name: "Attention required" },
                    { role: "StaticText", name: "请完成验证以继续登录（短信验证码）" },
                    { role: "TextField", name: "请输入手机号" },
                    { role: "Button", name: "获取短信验证码" }
                  ]
                }
              }
            }),
            stderr: ""
          };
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
      }
    });

    const snap = await normalDriver.snapshot(parseTarget("desktop:app/LoginApp"));
    expect(snap.text).toContain("获取短信验证码");
    await normalDriver.close();

    // Desktop browser window showing HackerOne policy prose MUST NOT false-positive
    const policyDriver = new DesktopA11yDriver({
      platform: "linux",
      exec: async (_cmd, args) => {
        if (args.includes("--version")) return { exitCode: 0, stdout: "agent-desktop 0.1.0", stderr: "" };
        if (args.includes("snapshot")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                tree: {
                  role: "Window",
                  name: "Submit Report to Chia Network - HackerOne",
                  children: [
                    {
                      role: "StaticText",
                      name: "Out of scope: Do not report missing CAPTCHA, reCAPTCHA configuration, Turnstile headers, or security check bypasses on public forms"
                    },
                    {
                      role: "StaticText",
                      name: "禁止提交缺少安全验证机制或获取短信验证码的问题"
                    },
                    { role: "Button", name: "Submit report" }
                  ]
                }
              }
            }),
            stderr: ""
          };
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
      }
    });

    const policySnap = await policyDriver.snapshot(parseTarget("desktop:app/Browser"));
    expect(policySnap.text).toContain("Submit report");
    await policyDriver.close();
  });
});
