export interface DragPoint {
  /** Horizontal displacement from the drag origin in CSS pixels. */
  x: number;
  /** Vertical displacement from the drag origin in CSS pixels. */
  y: number;
  /** Delay before dispatching this point in milliseconds. */
  delayMs: number;
}

export interface HumanizedDragOptions {
  steps?: number;
  durationMs?: number;
  jitterPx?: number;
  random?: () => number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/**
 * Builds a deterministic (when `random` is supplied) human-like horizontal drag
 * path: eased velocity, small vertical tremor, and a non-zero first movement.
 * The final point always lands exactly on `distance` so verification is not
 * polluted by trajectory drift.
 */
export function buildHumanizedDragPath(distance: number, options: HumanizedDragOptions = {}): DragPoint[] {
  const target = Math.max(1, Math.round(distance));
  const steps = clamp(Math.trunc(options.steps ?? Math.round(target / 7) + 10), 8, 60);
  const durationMs = clamp(options.durationMs ?? Math.round(target * 2.2 + 420), 350, 2400);
  const jitterPx = Math.max(0, options.jitterPx ?? 1.4);
  const random = options.random ?? Math.random;
  const points: DragPoint[] = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const eased = easeInOutCubic(t);
    const baseX = target * eased;
    const tremor = (random() - 0.5) * jitterPx * (1 - t * 0.4);
    const x = i === steps ? target : clamp(Math.round((baseX + tremor) * 10) / 10, i === 1 ? 0.5 : 0, target);
    const arc = Math.sin(Math.PI * t);
    const y = i === steps ? 0 : Math.round(((random() - 0.5) * jitterPx + arc * (random() - 0.5) * 2) * 10) / 10;
    const stepDuration = Math.max(4, Math.round(durationMs / steps + (random() - 0.5) * 8));
    points.push({ x, y, delayMs: i === 1 ? stepDuration + Math.round(random() * 60) : stepDuration });
  }
  return points;
}
