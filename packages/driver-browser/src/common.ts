import {
  badArg,
  compact,
  type ActRequest,
  type ActResult,
  type DriverTargetInfo,
} from "@omni-use/core";

export {
  defaultExecCommand,
  mapUpstreamError,
  parseSnapshotText,
  type ExecCommandFn,
  type ExecCommandOptions,
  type ExecCommandResult,
  type McpToolCaller,
  type McpToolResult,
  type WaitClock,
} from "@omni-use/core";

export const needBrowserArg = (val: string | undefined, kind: string, flag: string): string => {
  if (!val) throw badArg(`act "${kind}" requires --${flag}.`);
  return val;
};

export const browserTargetInfo = (
  browser: "chrome" | "edge",
  id: string,
  active: boolean,
  meta: Record<string, unknown>,
  title?: string,
  url?: string,
): DriverTargetInfo =>
  compact({
    target: `browser:${browser}:${id}`,
    surface: "browser" as const,
    active,
    meta,
    title,
    url,
  });

export const browserActResult = (req: ActRequest, upstream: string, tool: string): ActResult =>
  compact({
    kind: req.kind,
    ref: req.ref,
    sideEffectDelivered: "yes" as const,
    message: `${upstream} ${tool} completed`,
    data: { upstream, tool },
  });
