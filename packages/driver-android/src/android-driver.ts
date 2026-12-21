import { MobileBase, type MobileDeviceInfo, type MobileDriverOptions } from "@omni-use/core";

export {
  MOBILE_MCP_ARGS, createMobileMcpCaller
} from "@omni-use/core";
export type {
  MobileDeviceInfo, MobileDriverCapabilities, MobileDriverOptions, MobileExecFn, MobileMcpCaller, MobileMcpToolResult
} from "@omni-use/core";

export const MOBILE_MCP_INSTALL_HINT =
  'Official upstream missing: run `npx -y @mobilenext/mobile-mcp@latest` (one-line MCP config: command `npx`, args `["-y", "@mobilenext/mobile-mcp@latest"]`). Requires Android platform-tools (adb) and an emulator/USB device with USB debugging enabled.';

export class AndroidDriver extends MobileBase {
  readonly surface = "android" as const;
  protected hint(): string { return MOBILE_MCP_INSTALL_HINT; }
  protected format(device: MobileDeviceInfo): { target: string; title?: string } {
    return {
      target: `android:${device.id}`,
      ...(device.name !== undefined ? { title: device.name } : {})
    };
  }
}

export function createAndroidDriver(options: MobileDriverOptions = {}): AndroidDriver { return new AndroidDriver(options); }
