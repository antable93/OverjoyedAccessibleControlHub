import type { Position } from "./gaze.ts";

/** A click treated as an implicit calibration target: the user was looking where they clicked. */
export interface ClickSample<T> {
  image: T;
  gazeX: number;
  gazeY: number;
}

export interface ClickLearningOptions {
  /** Most click samples kept; the oldest is dropped first. */
  maxSamples?: number;
  /** A click farther than this fraction of the viewport diagonal from the predicted gaze is ignored. */
  maxDistanceFraction?: number;
  /** A click within this many pixels of a stored one replaces it, so repeated clicks on one spot don't dominate. */
  mergeRadius?: number;
}

export class ClickLearner<T> {
  readonly maxSamples: number;
  readonly maxDistanceFraction: number;
  readonly mergeRadius: number;
  private readonly stored: ClickSample<T>[] = [];

  constructor(options: ClickLearningOptions = {}) {
    this.maxSamples = options.maxSamples ?? 30;
    this.maxDistanceFraction = options.maxDistanceFraction ?? 0.3;
    this.mergeRadius = options.mergeRadius ?? 40;
    if (!(this.maxSamples >= 1)) throw new RangeError("maxSamples must be at least 1.");
    if (!(this.maxDistanceFraction > 0)) throw new RangeError("maxDistanceFraction must be positive.");
    if (!(this.mergeRadius >= 0)) throw new RangeError("mergeRadius must not be negative.");
  }

  get samples(): readonly ClickSample<T>[] {
    return this.stored;
  }

  get count(): number {
    return this.stored.length;
  }

  /** True when the click is close enough to the predicted gaze to plausibly be where the user looked. */
  plausible(click: Position, predicted: Position | null, viewport: Position): boolean {
    if (predicted === null || !Number.isFinite(click.x) || !Number.isFinite(click.y)) return false;
    if (click.x < 0 || click.y < 0 || click.x > viewport.x || click.y > viewport.y) return false;
    const limit = Math.hypot(viewport.x, viewport.y) * this.maxDistanceFraction;
    return Math.hypot(click.x - predicted.x, click.y - predicted.y) <= limit;
  }

  /** Stores a sample and returns the sample it displaced (merged or evicted), for rollback. */
  add(sample: ClickSample<T>): { replaced: ClickSample<T> | null; index: number } {
    const near = this.stored.findIndex(existing =>
      Math.hypot(existing.gazeX - sample.gazeX, existing.gazeY - sample.gazeY) <= this.mergeRadius);
    if (near >= 0) {
      const [replaced] = this.stored.splice(near, 1);
      this.stored.push(sample);
      return { replaced, index: near };
    }
    this.stored.push(sample);
    if (this.stored.length > this.maxSamples) return { replaced: this.stored.shift() ?? null, index: 0 };
    return { replaced: null, index: -1 };
  }

  /** Undoes the last add(). */
  undo(sample: ClickSample<T>, result: { replaced: ClickSample<T> | null; index: number }): void {
    const position = this.stored.lastIndexOf(sample);
    if (position >= 0) this.stored.splice(position, 1);
    if (result.replaced) this.stored.splice(Math.max(0, result.index), 0, result.replaced);
  }

  /** Replaces every stored sample, e.g. to roll back to the last set that trained successfully. */
  restore(samples: readonly ClickSample<T>[]): void {
    this.stored.splice(0, this.stored.length, ...samples.slice(-this.maxSamples));
  }

  clear(): void {
    this.stored.length = 0;
  }
}
