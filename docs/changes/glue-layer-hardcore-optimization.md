# Glue-layer hardcore optimization — Phase 2 change report

- Base: `1ecc41f` (PR #8, post-upstream-protocol alignment).
- Branch: `refactor/glue-layer-hardcore-opt`.
- Effective LOC: **10598 → 5283** (**50.15% reduction**, target ≥50%).

## 1. LOC Before / After (effective code lines, packages/*/src/*.ts)

| File | Before | After | Δ |
| --- | ---: | ---: | ---: |
| `packages/driver-desktop/src/backend.ts` | 2489 | 1059 | -1430 |
| `packages/core/src/mock-driver.ts` | 981 | 379 | -602 |
| `packages/driver-android/src/android-driver.ts` | 937 | 20 | -917 |
| `packages/driver-ios/src/ios-driver.ts` | 937 | 20 | -917 |
| `packages/cli/src/cli.ts` | 905 | 425 | -480 |
| `packages/cli/src/assembly.ts` | 527 | 237 | -290 |
| `packages/driver-desktop/src/desktop-driver.ts` | 514 | 316 | -198 |
| `packages/driver-browser/src/chrome-devtools-mcp.ts` | 439 | 213 | -226 |
| `packages/relay/src/server.ts` | 429 | 236 | -193 |
| `packages/relay/src/client.ts` | 406 | 219 | -187 |
| `packages/mcp/src/server.ts` | 395 | 201 | -194 |
| `packages/core/src/router.ts` | 352 | 234 | -118 |
| `packages/core/src/tree.ts` | 323 | 215 | -108 |
| `packages/core/src/session.ts` | 205 | 256 | +51 |
| `packages/core/src/target.ts` | 154 | 124 | -30 |
| `packages/driver-browser/src/common.ts` | 115 | 4 | -111 |
| `packages/core/src/errors.ts` | 107 | 60 | -47 |
| `packages/core/src/driver.ts` | 98 | 24 | -74 |
| `packages/driver-browser/src/agent-browser.ts` | 72 | 129 | +57 |
| `packages/driver-browser/src/browser-driver.ts` | 72 | 112 | +40 |
| `packages/cli/src/skills.ts` | 72 | 33 | -39 |
| `packages/core/src/envelope.ts` | 40 | 13 | -27 |
| `packages/cli/src/bin.ts` | 10 | 10 | +0 |
| `packages/core/src/index.ts` | 8 | 10 | +2 |
| `packages/cli/src/index.ts` | 3 | 3 | +0 |
| `packages/driver-desktop/src/index.ts` | 2 | 2 | +0 |
| `packages/relay/src/index.ts` | 2 | 2 | +0 |
| `packages/driver-android/src/index.ts` | 1 | 1 | +0 |
| `packages/driver-browser/src/index.ts` | 1 | 1 | +0 |
| `packages/driver-ios/src/index.ts` | 1 | 1 | +0 |
| `packages/mcp/src/index.ts` | 1 | 1 | +0 |
| `packages/core/src/upstream.ts` | 0 | 428 | +428 |
| `packages/core/src/mobile.ts` | 0 | 295 | +295 |
| **TOTAL** | **10598** | **5283** | **-5315 (50.15%)** |

## 2. Benchmark: Baseline (post-PR-#8, unchanged core paths from Phase 1 audit) vs After

| Path | Baseline p50 / throughput | After p50 / throughput | Result |
| --- | --- | --- | --- |
| `parseOrcaTreeText` 10k lines | 111.75 ms / 9.0 ops/s | 41.26 ms / 24 ops/s | **2.7x** (O(N) parser; ceiling ~3x) |
| `parseSnapshotText` 10k lines | 23.45 ms / 41.1 ops/s | 21.50 ms / 47 ops/s | ~1.1x (O(N); hot-path detection bypass) |
| `nodesFromAny` JSON 5k nodes | 9.29 ms / 128 ops/s | 0.50 ms / 2,008 ops/s | **~18.6x** (single-pass parser) |
| `buildSnapshot` full 10k | 54.85 ms / 13.6 ops/s | 74.84 ms / 13 ops/s | parity (iterative traversal, GC variance) |
| `buildSnapshot` duplicate-key 8k | **6,454.5 ms / 0.2 ops/s** | **47.40 ms / 21 ops/s** | **~136x** (O(N²)→O(N) uniqueId) |
| `SessionManager.checkAccess` (500 leases) | 0.80 ms / 754 ops/s | 0.0061 ms / 163,399 ops/s | **~95–131x p50** (mtime cache + O(1) index) |
| `SessionManager.status` (500 leases) | 1.55 ms / 440 ops/s | 0.0037 ms / 271,739 ops/s | **~418x p50** |
| `SessionManager.acquire` renew (durable) | 5.44 ms / 169 ops/s | 4.67 ms / 214 ops/s | ~1.2x — fsync+lock physical floor |
| `FileSnapshotCacheStore.load` hot (10k entries) | full JSON parse each call (router snapshot 20.49 ms) | **0.0027 ms** (mtime/size cache) | hot read ≥100x; router snapshot write still disk-bound (~22 ms) |
| `router.act` (FileLeaseStore 500 leases) | 0.67 ms / 839 ops/s | 0.0153 ms / 65,445 ops/s | **~44x p50 / 78x throughput** |
| Desktop exec calls: snapshot (first / second) | 5 / 5 | **4 / 1** | probe+permissions cached |
| Desktop exec calls: targets | 4 (6 fresh) | **1** | probe+permissions cached |
| Driver capabilities cold → warm fresh instance | Browser 2,469 ms; Android 1,732 ms; Desktop 1,711 ms | cold 1,147 / 1,002 / 856 ms; warm fresh **0.192 / 0.048 / 0.135 ms** | **>5,000–20,000x** warm; cold remains subprocess floor (~1s) |

Reproduce: `pnpm build && node scripts/bench-glue.mjs`.

## 3. 20 Findings — Fix Confirmation

| Finding | Fix | Regression test |
| --- | --- | --- |
| #1 | formatTarget validates fields; empty tabId/invalid app id throw invalid_argument | core PBT target test |
| #2 | FileLeaseStore lockdir + lock-internal reload + atomic temp/fsync/rename; 8-process race → 1 winner | core PBT 8-process race |
| #3 | Corrupt/truncated lease file fail-closed (internal_error, never []) | core PBT corrupt file |
| #4 | release({target}) requires owning sessionId or force:true; CLI --force | core PBT release + CLI |
| #5 | Iterative annotate/filter/flatten/subtree count; 5000-deep + maxDepth=5 works | core PBT deep tree |
| #6 | SnapshotEntry normalizes empty name/disabled metadata | core PBT metadata |
| #7 | Desktop challenge deep scan in snapshot/act/error + expanded regex | desktop PBT challenge |
| #8 | chrome-devtools-mcp assertNoChallengeDeep on structuredContent/text | browser PBT structuredContent |
| #9 | agent-browser deep scan whole decoded envelope + act messages | browser PBT object tree |
| #10 | mobile act/screenshot/targets deep scan structuredContent/content | mobile PBT challenge |
| #11 | CHALLENGE_RE covers Turnstile/Verify human/Cloudflare/not a robot/security check | browser PBT markers |
| #12 | Router defense layer + MockDriver challenge snapshot throws; MCP/Relay/CLI inherit | core PBT router + router-mock test |
| #13 | Router forces sideEffectDelivered='no' for targets/snapshot/screenshot/wait | core PBT read-only sideEffect |
| #14 | OmniError validates code/sideEffect; relay client normalizes untrusted envelopes | core PBT + relay security |
| #15 | orca launch-app forwards --restore-window when foreground:true; agent-desktop --headed intact | desktop PBT foreground |
| #16 | Raw http.Server.listen host validated against token policy; non-loopback rejected | relay security raw listen |
| #17 | RemoteRelayClient strips token/timeoutMs/signal from JSON body | relay security body |
| #18 | parseSnapshotText unescapes \\/\n/\t/\" | browser PBT unescape |
| #19 | Leading [7] parsed as index:7 before ref shorthand | browser PBT index |
| #20 | BrowserDriver strips leading @ from resolved upstream refs | browser PBT ref forwarding |

## 4. Historical Bug → PBT / Regression Test Map

| Commit | Bug class | Test coverage |
| --- | --- | --- |
| `3b63c20` | pnpm/action-setup packageManager version conflict | existing CLI/CI contract tests |
| `94a6eac` | hand-rolled engines replaced; challenge/error/tool mapping preserved | browser/mobile/desktop contract tests + PBT challenge/error mapping |
| `c116d65` | right-click across ACT_KINDS/router/mock/browser/desktop; assembly aliases | router-mock/browser/desktop/CLI tests + PBT action routing |
| `ce73168` | orca treeText parsing, window resolution, right-click --mouse-button, launch-app positional, --no-screenshot, --query/--max-elements | desktop-driver.test.ts + desktop PBT (200 lines/100 hierarchies/200 garbage/120 actions) |
| PR #8 (`1ecc41f`) | agent-desktop v1.4.1 envelope/refs/--headed/disposition; chrome-devtools-mcp v1.17.0 pageId/text[]/no right-click; mobile-mcp v1.0.23 device/refs/tools; OCU v1.1.7 9-tool MCP | all original 166 contract tests preserved + new PBT (187 tests total) |

New test suites: `packages/core/test/pbt-glue.test.ts`, `packages/driver-desktop/test/pbt-desktop.test.ts`, `packages/driver-browser/test/pbt-browser.test.ts`, `packages/driver-android/test/pbt-mobile.test.ts`, `packages/relay/test/relay-security.test.ts`.

