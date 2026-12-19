import assert from "node:assert/strict";
import { test } from "node:test";
import { DirectionDwell, centerOf, directionOf, nearestInDirection, parseControls } from "../src/snapnav.ts";

const rect = (left: number, top: number, width = 100, height = 50) => ({ left, top, width, height });
const margin = { x: 50, y: 50 };

test("the centre of a rectangle", () => {
  assert.deepEqual(centerOf(rect(100, 200)), { x: 150, y: 225 });
});

test("gaze within the control plus margin has no direction", () => {
  const current = rect(100, 100);
  assert.equal(directionOf({ x: 150, y: 125 }, current, margin), null);
  assert.equal(directionOf({ x: 250, y: 175 }, current, margin), null);
  assert.equal(directionOf({ x: 50, y: 50 }, current, margin), null);
});

test("gaze beyond the margin points in the dominant direction", () => {
  const current = rect(100, 100);
  assert.equal(directionOf({ x: 251, y: 125 }, current, margin), "right");
  assert.equal(directionOf({ x: 49, y: 125 }, current, margin), "left");
  assert.equal(directionOf({ x: 150, y: 201 }, current, margin), "down");
  assert.equal(directionOf({ x: 150, y: 49 }, current, margin), "up");
  // Relative to its reach, 300 px right beats 100 px down.
  assert.equal(directionOf({ x: 450, y: 225 }, current, margin), "right");
});

test("the nearest control in a direction wins and controls behind are ignored", () => {
  const current = rect(100, 100);
  const candidates = [rect(0, 100), rect(500, 100), rect(250, 100), rect(100, 300)];
  assert.equal(nearestInDirection(current, candidates, "right"), 2);
  assert.equal(nearestInDirection(current, candidates, "left"), 0);
  assert.equal(nearestInDirection(current, candidates, "down"), 3);
  assert.equal(nearestInDirection(current, candidates, "up"), null);
});

test("controls on the same row are preferred over closer diagonal ones", () => {
  const current = rect(100, 100);
  const sameRow = rect(400, 100);
  const diagonal = rect(250, 400);
  assert.equal(nearestInDirection(current, [diagonal, sameRow], "right"), 1);
});

test("the dwell fires once after the direction is held", () => {
  const dwell = new DirectionDwell();
  assert.equal(dwell.update("right", 0, 400), null);
  assert.equal(dwell.update("right", 399, 400), null);
  assert.equal(dwell.update("right", 400, 400), "right");
  assert.equal(dwell.update("right", 500, 400), null, "the hold restarts after firing");
  assert.equal(dwell.update("right", 900, 400), "right");
});

test("changing or losing the direction restarts the dwell", () => {
  const dwell = new DirectionDwell();
  dwell.update("right", 0, 400);
  assert.equal(dwell.update("up", 300, 400), null);
  assert.equal(dwell.update("up", 600, 400), null);
  assert.equal(dwell.update(null, 650, 400), null);
  assert.equal(dwell.update("up", 700, 400), null);
  dwell.reset();
  assert.equal(dwell.update("up", 800, 400), null);
  assert.equal(dwell.update("up", 1200, 400), "up");
  assert.equal(new DirectionDwell().update("left", 5, 0), "left");
});

test("controls are parsed from document fractions to viewport pixels", () => {
  const json = JSON.stringify([{ id: "1.2", x: 0.1, y: 0.5, w: 0.25, h: 0.1 }]);
  assert.deepEqual(parseControls(json, { x: 800, y: 600 }), [
    { id: "1.2", rect: { left: 80, top: 300, width: 200, height: 60 } }
  ]);
});

test("malformed controls payloads are ignored", () => {
  const viewport = { x: 800, y: 600 };
  assert.deepEqual(parseControls("not json", viewport), []);
  assert.deepEqual(parseControls("{}", viewport), []);
  const json = JSON.stringify([
    null, 5, { id: "", x: 0, y: 0, w: 1, h: 1 }, { id: 3, x: 0, y: 0, w: 1, h: 1 },
    { id: "a", x: "0", y: 0, w: 1, h: 1 }, { id: "b", x: 0, y: 0, w: 0, h: 1 },
    { id: "c", x: 0, y: 0, w: 1, h: -1 }, { id: "ok", x: 0, y: 0, w: 1, h: 1 }
  ]);
  assert.deepEqual(parseControls(json, viewport).map(item => item.id), ["ok"]);
});
