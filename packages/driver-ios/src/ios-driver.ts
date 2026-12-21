import {
  MobileBase,
  compact,
  type MobileDeviceInfo,
  type MobileDriverOptions,
} from "@omni-use/core";

export { MOBILE_MCP_ARGS, createMobileMcpCaller } from "@omni-use/core";
export type {
  MobileDeviceInfo,
  MobileDriverCapabilities,
  MobileDriverOptions,
  MobileExecFn,
  MobileMcpCaller,
  MobileMcpToolResult,
} from "@omni-use/core";

export const MOBILE_MCP_INSTALL_HINT =
  'Official upstream missing: run `npx -y @mobilenext/mobile-mcp@latest` (one-line MCP config: command `npx`, args `["-y", "@mobilenext/mobile-mcp@latest"]`). Requires Xcode + an iOS Simulator (or a paired physical iOS device).';

export class IosDriver extends MobileBase {
  readonly surface = "ios" as const;
  protected hint = () => MOBILE_MCP_INSTALL_HINT;
  protected format = (d: MobileDeviceInfo) =>
    compact({ target: `ios:${d.kind ?? "sim"}/${d.id}`, title: d.name });
}

export const createIosDriver = (options: MobileDriverOptions = {}) => new IosDriver(options);
