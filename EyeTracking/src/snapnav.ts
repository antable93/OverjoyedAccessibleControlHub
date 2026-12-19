import type { Position } from "./gaze.ts";

export type Rect = { left: number; top: number; width: number; height: number };
export type Direction = "left" | "right" | "up" | "down";

export const SNAP_LIMITS = {
  minDwellMs: 0, maxDwellMs: 1500,
  minDistance: 0.05, maxDistance: 0.4
} as const;

export type NavControl = { id: string; rect: Rect };

/**
 * Parses the host's `controls:` payload: a JSON array of {id, x, y, w, h} where the
 * geometry is a 0..1 fraction of the document, scaled here to `viewport` pixels.
 * Malformed or empty entries are skipped.
 */
export function parseControls(json: string, viewport: Position): NavControl[] {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const result: NavControl[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const { id, x, y, w, h } = entry as Record<string, unknown>;
    if (typeof id !== "string" || id === "") continue;
    if (![x, y, w, h].every(value => typeof value === "number" && Number.isFinite(value))) continue;
    if ((w as number) <= 0 || (h as number) <= 0) continue;
    result.push({
      id,
      rect: {
        left: (x as number) * viewport.x, top: (y as number) * viewport.y,
        width: (w as number) * viewport.x, height: (h as number) * viewport.y
      }
    });
  }
  return result;
}

export function centerOf(rect: Rect): Position {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

/**
 * Direction the gaze has left the current control in, or null while the gaze is within
 * the control expanded by `margin` on each side. The dominant axis wins.
 */
export function directionOf(gaze: Position, current: Rect, margin: Position): Direction | null {
  const center = centerOf(current);
  const dx = gaze.x - center.x;
  const dy = gaze.y - center.y;
  const reachX = current.width / 2 + Math.max(0, margin.x);
  const reachY = current.height / 2 + Math.max(0, margin.y);
  const ratioX = reachX > 0 ? Math.abs(dx) / reachX : Math.abs(dx) > 0 ? Infinity : 0;
  const ratioY = reachY > 0 ? Math.abs(dy) / reachY : Math.abs(dy) > 0 ? Infinity : 0;
  if (ratioX <= 1 && ratioY <= 1) return null;
  if (ratioX >= ratioY) return dx > 0 ? "right" : "left";
  return dy > 0 ? "down" : "up";
}

function gap(startA: number, endA: number, startB: number, endB: number): number {
  return Math.max(0, startB - endA, startA - endB);
}

/**
 * Index of the closest candidate whose centre lies in `direction` from `current`, or null.
 * Candidates that overlap the current control's row (or column) are preferred over ones
 * that are off to the side.
 */
export function nearestInDirection(current: Rect, candidates: readonly Rect[], direction: Direction): number | null {
  const from = centerOf(current);
  let best: number | null = null;
  let bestScore = Infinity;
  candidates.forEach((candidate, index) => {
    const to = centerOf(candidate);
    const horizontal = direction === "left" || direction === "right";
    const sign = direction === "right" || direction === "down" ? 1 : -1;
    const along = ((horizontal ? to.x - from.x : to.y - from.y) * sign);
    if (along <= 1) return;
    const offAxis = horizontal
      ? gap(current.top, current.top + current.height, candidate.top, candidate.top + candidate.height)
      : gap(current.left, current.left + current.width, candidate.left, candidate.left + candidate.width);
    const score = along + offAxis * 2;
    if (score < bestScore) {
      bestScore = score;
      best = index;
    }
  });
  return best;
}

/** Requires the gaze to hold one direction for `dwellMs` before a jump is allowed. */
export class DirectionDwell {
  #direction: Direction | null = null;
  #since = 0;

  update(direction: Direction | null, timestamp: number, dwellMs: number): Direction | null {
    if (direction !== this.#direction) {
      this.#direction = direction;
      this.#since = timestamp;
    }
    if (direction === null || timestamp - this.#since < dwellMs) return null;
    this.reset();
    return direction;
  }

  reset(): void {
    this.#direction = null;
    this.#since = 0;
  }
}
