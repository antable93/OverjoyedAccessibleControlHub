/*
 * Demo-style UI ported from RealEye's apps/demo_app (status dot, face overlay, gaze trail,
 * click accuracy, diagnostics, background picker).
 * Copyright (c) 2025-2026 RealEye sp. z o.o.
 * SPDX-License-Identifier: AGPL-3.0-or-later OR LicenseRef-RealEye-Commercial
 */
import type { Position } from "./gaze.ts";

export type DemoState = "off" | "ready" | "calibrating" | "tracking" | "error";

export interface FaceBox {
  boundingBox: { x: number; y: number; width: number; height: number };
  confidence?: number;
  keypoints?: { x: number; y: number }[];
}

export const RESOLUTIONS: Record<string, { width: number; height: number }> = {
  "VGA": { width: 640, height: 480 },
  "HD": { width: 1280, height: 720 },
  "Full HD": { width: 1920, height: 1080 }
};

const STATE_LABELS: Record<DemoState, string> = {
  off: "Camera off", ready: "Camera ready", calibrating: "Calibrating", tracking: "Tracking", error: "Error"
};
const BACKGROUNDS: Record<string, string> = { default: "", white: "#ffffff", gray: "#808080", black: "#000000" };
const TRAIL_LENGTH = 20;
const TRAIL_INTERVAL_MS = 32;
const CLICK_WINDOW_MS = 500;
const SVG_NS = "http://www.w3.org/2000/svg";
const CAMERA_KEY = "webcam-et-light-selected-camera";

function optional<T>(id: string): T | null {
  return (document.getElementById(id) as T | null) ?? null;
}

function text(id: string, value: string): void {
  const node = optional<HTMLElement>(id);
  if (node && node.textContent !== value) node.textContent = value;
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function context2d(canvas: HTMLCanvasElement | null): CanvasRenderingContext2D | null {
  const value = canvas?.getContext?.("2d") as CanvasRenderingContext2D | null | undefined;
  return value && typeof value.clearRect === "function" ? value : null;
}

function fitCanvas(canvas: HTMLCanvasElement, width: number, height: number): void {
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
}

function storage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadSavedCamera(): string {
  try {
    return storage()?.getItem(CAMERA_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveCamera(deviceId: string): void {
  try {
    if (deviceId) storage()?.setItem(CAMERA_KEY, deviceId);
    else storage()?.removeItem(CAMERA_KEY);
  } catch {
    // Storage can be unavailable in locked-down WebViews; persistence is optional.
  }
}

export class DemoUi {
  private readonly faceOverlay = optional<HTMLCanvasElement>("face-overlay");
  private readonly trail = optional<HTMLCanvasElement>("trail");
  private readonly clickLines = optional<SVGSVGElement>("click-lines");
  private trailPoints: Position[] = [];
  private lastTrailSample = 0;
  private latestGaze: Position | null = null;
  private tracking = false;
  private pendingClicks: { click: Position; samples: Position[] }[] = [];
  private accuracy: number[] = [];
  private fpsWindowStart = 0;
  private fpsFrames = 0;

  constructor() {
    for (const id of ["bg-default", "bg-white", "bg-gray", "bg-black", "bg-random"])
      optional<HTMLButtonElement>(id)?.addEventListener("click", () => this.setBackground(id.slice(3)));
    document.addEventListener("click", event => this.onClick(event as MouseEvent));
    this.updateEnvironment();
  }

  resolution(name: string): { width: number; height: number } {
    return RESOLUTIONS[name] ?? RESOLUTIONS["VGA"];
  }

  status(state: DemoState, message: string): void {
    const dot = optional<HTMLElement>("status-dot");
    if (dot && dot.dataset.state !== state) dot.dataset.state = state;
    text("status-label", STATE_LABELS[state]);
    text("live-status", STATE_LABELS[state]);
    text("live-hint", message);
  }

  trackerState(value: string): void {
    text("diag-state", value);
  }

  resolutionName(name: string): void {
    text("live-res", name);
  }

  streamActive(active: boolean, video: HTMLVideoElement): void {
    const placeholder = optional<HTMLElement>("webcam-placeholder");
    if (placeholder) placeholder.hidden = active;
    text("diag-video", active && video.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : "—");
    if (!active) {
      text("diag-fps", "—");
      text("live-inference", "—");
      this.fpsFrames = 0;
      this.fpsWindowStart = 0;
      this.face(null, 0, 0);
    }
    this.updateEnvironment();
  }

  setTracking(active: boolean): void {
    this.tracking = active;
    if (this.trail) this.trail.hidden = !active;
    if (this.clickLines?.style) this.clickLines.style.display = active ? "block" : "none";
    if (!active) {
      this.latestGaze = null;
      this.trailPoints = [];
      this.pendingClicks = [];
      this.accuracy = [];
      this.clickLines?.replaceChildren?.();
      text("live-accuracy", "—");
      const ctx = context2d(this.trail);
      if (ctx && this.trail) ctx.clearRect(0, 0, this.trail.width, this.trail.height);
    }
  }

  frame(timestamp: number, video: HTMLVideoElement, inferenceMs: number | null): void {
    if (this.fpsWindowStart === 0) this.fpsWindowStart = timestamp;
    this.fpsFrames++;
    const elapsed = timestamp - this.fpsWindowStart;
    if (elapsed >= 1000) {
      text("diag-fps", `${Math.round(this.fpsFrames * 1000 / elapsed)}`);
      this.fpsFrames = 0;
      this.fpsWindowStart = timestamp;
    }
    if (video.videoWidth) text("diag-video", `${video.videoWidth}×${video.videoHeight}`);
    if (inferenceMs !== null) text("live-inference", `${inferenceMs.toFixed(1)} ms`);
  }

  /** Draws the face box on the mirrored, object-fit: cover preview. Coordinates are frame pixels. */
  face(detection: FaceBox | null, frameWidth: number, frameHeight: number): void {
    const canvas = this.faceOverlay;
    const ctx = context2d(canvas);
    if (!canvas || !ctx || typeof canvas.getBoundingClientRect !== "function") return;
    const rect = canvas.getBoundingClientRect();
    fitCanvas(canvas, Math.round(rect.width), Math.round(rect.height));
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!detection?.boundingBox || !frameWidth || !frameHeight || !rect.width || !rect.height) return;

    let scale: number;
    let offsetX = 0;
    let offsetY = 0;
    if (frameWidth / frameHeight > rect.width / rect.height) {
      scale = rect.height / frameHeight;
      offsetX = (frameWidth * scale - rect.width) / 2;
    } else {
      scale = rect.width / frameWidth;
      offsetY = (frameHeight * scale - rect.height) / 2;
    }
    const box = detection.boundingBox;
    const width = box.width * scale;
    const height = box.height * scale;
    const x = rect.width - (box.x * scale - offsetX) - width;
    const y = box.y * scale - offsetY;

    ctx.strokeStyle = "#00ff00";
    ctx.lineWidth = 3;
    ctx.strokeRect(x, y, width, height);
    ctx.fillStyle = "#ff0000";
    for (const point of detection.keypoints ?? []) {
      ctx.beginPath();
      ctx.arc(rect.width - (point.x * scale - offsetX), point.y * scale - offsetY, 4, 0, 2 * Math.PI);
      ctx.fill();
    }
    if (typeof detection.confidence === "number") {
      const label = `Face ${Math.round(detection.confidence * 100)}%`;
      ctx.font = "bold 14px sans-serif";
      ctx.fillStyle = "#00ff00";
      ctx.fillRect(x, y - 22, ctx.measureText(label).width + 10, 20);
      ctx.fillStyle = "#000";
      ctx.fillText(label, x + 5, y - 7);
    }
  }

  gaze(position: Position | null, timestamp: number): void {
    this.latestGaze = position;
    if (!position) return;
    for (const pending of this.pendingClicks) pending.samples.push(position);
    if (timestamp - this.lastTrailSample < TRAIL_INTERVAL_MS) return;
    this.lastTrailSample = timestamp;
    this.trailPoints.push(position);
    if (this.trailPoints.length > TRAIL_LENGTH) this.trailPoints.shift();
    this.drawTrail();
  }

  private drawTrail(): void {
    const canvas = this.trail;
    const ctx = context2d(canvas);
    if (!canvas || !ctx) return;
    fitCanvas(canvas, innerWidth, innerHeight);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    this.trailPoints.forEach((point, index) => {
      const ratio = (index + 1) / this.trailPoints.length;
      ctx.fillStyle = `rgba(0, 102, 255, ${ratio * 0.6})`;
      ctx.beginPath();
      ctx.arc(point.x, point.y, Math.max(16 * ratio * 0.5, 2), 0, 2 * Math.PI);
      ctx.fill();
    });
  }

  private onClick(event: MouseEvent): void {
    if (!this.tracking || typeof event.clientX !== "number") return;
    const origin = event.target as Element | null;
    if (origin?.closest?.("button, select, input, label, a, dialog, summary")) return;
    const pending = {
      click: { x: event.clientX, y: event.clientY },
      samples: this.latestGaze ? [this.latestGaze] : []
    };
    this.pendingClicks.push(pending);
    setTimeout(() => this.finishClick(pending), CLICK_WINDOW_MS);
  }

  private finishClick(pending: { click: Position; samples: Position[] }): void {
    const index = this.pendingClicks.indexOf(pending);
    if (index < 0) return;
    this.pendingClicks.splice(index, 1);
    if (!this.tracking || pending.samples.length === 0) return;
    const gaze = {
      x: pending.samples.reduce((sum, point) => sum + point.x, 0) / pending.samples.length,
      y: pending.samples.reduce((sum, point) => sum + point.y, 0) / pending.samples.length
    };
    const distance = Math.hypot(gaze.x - pending.click.x, gaze.y - pending.click.y);
    this.accuracy.push(distance);
    const average = this.accuracy.reduce((sum, value) => sum + value, 0) / this.accuracy.length;
    text("live-accuracy", `${Math.round(distance)} px (avg ${Math.round(average)} px, n=${this.accuracy.length})`);
    this.drawClickLine(pending.click, gaze, distance);
  }

  private drawClickLine(click: Position, gaze: Position, distance: number): void {
    const svg = this.clickLines;
    if (!svg || typeof svg.appendChild !== "function" || typeof document.createElementNS !== "function") return;
    const make = (tag: string, attributes: Record<string, string | number>): SVGElement => {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
      return node;
    };
    const group = make("g", {});
    group.appendChild(make("line", { x1: click.x, y1: click.y, x2: gaze.x, y2: gaze.y,
      stroke: "#ef4444", "stroke-width": 2, "stroke-dasharray": "4 3" }));
    group.appendChild(make("circle", { cx: click.x, cy: click.y, r: 6, fill: "none", stroke: "#ef4444", "stroke-width": 2 }));
    group.appendChild(make("circle", { cx: gaze.x, cy: gaze.y, r: 6, fill: "#0066ff", opacity: 0.8 }));
    const label = make("text", { x: (click.x + gaze.x) / 2 + 8, y: (click.y + gaze.y) / 2 - 8,
      fill: "#ef4444", "font-size": 12, "font-weight": "bold" });
    label.textContent = `${Math.round(distance)} px`;
    group.appendChild(label);
    svg.appendChild(group);
    while (svg.childNodes.length > 10) svg.firstChild?.remove();
  }

  private setBackground(name: string): void {
    for (const id of ["bg-default", "bg-white", "bg-gray", "bg-black", "bg-random"])
      optional<HTMLElement>(id)?.setAttribute?.("aria-pressed", String(id === `bg-${name}`));
    const body = document.body;
    if (!body) return;
    body.style.backgroundColor = name === "random"
      ? `hsl(${Math.floor(Math.random() * 360)}, 60%, 70%)`
      : BACKGROUNDS[name] ?? "";
  }

  updateEnvironment(): void {
    if (typeof screen !== "undefined") text("diag-screen", `${screen.width}×${screen.height}`);
    text("diag-viewport", `${innerWidth}×${innerHeight}`);
    if (typeof devicePixelRatio === "number") text("diag-dpr", String(devicePixelRatio));
  }
}
