import type { A11yRect } from "./tree.js";

/** Bounded native handle pinned for an `@eN` snapshot ref. */
export interface HandlePin {
  ref: string;
  /** Upstream stable key (uid / qualified ref / cli-index key). */
  key?: string;
  /** Upstream native unique id (e.g. chrome-devtools-mcp uid). */
  uid?: string;
  /** Numeric upstream element index when available. */
  index?: number;
  rect?: A11yRect;
  role: string;
  name?: string;
}

export interface HandlePinInput {
  ref: string;
  key?: string;
  uid?: string;
  index?: number;
  rect?: A11yRect;
  role: string;
  name?: string;
}

export const DEFAULT_MAX_HANDLES_PER_TARGET = 256;

export interface HandlePinTableStats {
  targets: number;
  entries: number;
  maxPerTarget: number;
}

function cloneRect(rect: A11yRect | undefined): A11yRect | undefined {
  return rect === undefined ? undefined : { ...rect };
}

function clonePin(pin: HandlePin): HandlePin {
  const out: HandlePin = { ref: pin.ref, role: pin.role };
  if (pin.key !== undefined) out.key = pin.key;
  if (pin.uid !== undefined) out.uid = pin.uid;
  if (pin.index !== undefined) out.index = pin.index;
  if (pin.rect !== undefined) out.rect = cloneRect(pin.rect);
  if (pin.name !== undefined) out.name = pin.name;
  return out;
}

/**
 * Very small per-target LRU of pinned ref handles. Bounded at 256 entries per
 * target by default (a few KB) so consecutive actions can talk straight to the
 * upstream native element id without re-listing windows or re-snapshotting.
 */
export class HandlePinTable {
  private targets = new Map<string, Map<string, HandlePin>>();
  private readonly maxPerTarget: number;

  constructor(maxPerTarget: number = DEFAULT_MAX_HANDLES_PER_TARGET) {
    this.maxPerTarget = Math.max(1, Math.trunc(maxPerTarget));
  }

  /** Replace the pinned handles for one target with the latest snapshot refs. */
  replace(target: string, pins: HandlePinInput[]): void {
    const map = new Map<string, HandlePin>();
    // Keep the most recent refs when the snapshot exceeds the bound.
    const start = Math.max(0, pins.length - this.maxPerTarget);
    for (let i = start; i < pins.length; i += 1) {
      const pin = pins[i] as HandlePinInput;
      if (!pin || typeof pin.ref !== "string" || pin.ref === "") continue;
      const cloned = clonePin(pin);
      map.delete(cloned.ref);
      map.set(cloned.ref, cloned);
      while (map.size > this.maxPerTarget) {
        const oldest = map.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }
    this.targets.delete(target);
    if (map.size > 0) this.targets.set(target, map);
  }

  /** Look up (and LRU-touch) a pinned handle for ref on target. */
  get(target: string, ref: string): HandlePin | null {
    const map = this.targets.get(target);
    if (map === undefined) return null;
    const pin = map.get(ref);
    if (pin === undefined) return null;
    map.delete(ref);
    map.set(ref, pin);
    return pin;
  }

  /**
   * Return the handle only when `role + name` uniquely identifies exactly one
   * explicit (named) control in the target's pinned table. Never guesses for
   * unnamed or duplicate controls.
   */
  uniqueByRoleAndName(target: string, role: string, name: string | undefined): HandlePin | null {
    if (name === undefined || name === "") return null;
    const map = this.targets.get(target);
    if (map === undefined) return null;
    const loweredRole = role.toLowerCase();
    let found: HandlePin | null = null;
    for (const pin of map.values()) {
      if (
        pin.role.toLowerCase() === loweredRole &&
        pin.name === name
      ) {
        if (found !== null) return null;
        found = pin;
      }
    }
    return found === null ? null : clonePin(found);
  }

  /** Count pinned handles matching role + name (diagnostics/tests). */
  countByRoleAndName(target: string, role: string, name: string | undefined): number {
    if (name === undefined || name === "") return 0;
    const map = this.targets.get(target);
    if (map === undefined) return 0;
    const loweredRole = role.toLowerCase();
    let count = 0;
    for (const pin of map.values()) {
      if (pin.role.toLowerCase() === loweredRole && pin.name === name) count += 1;
    }
    return count;
  }

  /** Forget one target. */
  invalidate(target: string): void {
    this.targets.delete(target);
  }

  clear(): void {
    this.targets.clear();
  }

  sizeFor(target: string): number {
    return this.targets.get(target)?.size ?? 0;
  }

  stats(): HandlePinTableStats {
    let entries = 0;
    for (const map of this.targets.values()) entries += map.size;
    return { targets: this.targets.size, entries, maxPerTarget: this.maxPerTarget };
  }
}
