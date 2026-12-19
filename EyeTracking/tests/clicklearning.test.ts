import assert from "node:assert/strict";
import { test } from "node:test";
import { ClickLearner } from "../src/clicklearning.ts";

const viewport = { x: 800, y: 600 };
const sample = (x: number, y: number, image = `${x},${y}`) => ({ image, gazeX: x, gazeY: y });

test("plausible accepts clicks near the predicted gaze and rejects the rest", () => {
  const learner = new ClickLearner<string>({ maxDistanceFraction: 0.1 }); // limit = 100 px
  assert.equal(learner.plausible({ x: 400, y: 300 }, { x: 460, y: 380 }, viewport), true);
  assert.equal(learner.plausible({ x: 400, y: 300 }, { x: 500, y: 400 }, viewport), false);
  assert.equal(learner.plausible({ x: 400, y: 300 }, null, viewport), false);
  assert.equal(learner.plausible({ x: Number.NaN, y: 300 }, { x: 400, y: 300 }, viewport), false);
  assert.equal(learner.plausible({ x: -1, y: 300 }, { x: 0, y: 300 }, viewport), false);
  assert.equal(learner.plausible({ x: 801, y: 300 }, { x: 800, y: 300 }, viewport), false);
});

test("add merges nearby clicks so one spot cannot dominate", () => {
  const learner = new ClickLearner<string>({ mergeRadius: 40 });
  learner.add(sample(100, 100));
  learner.add(sample(500, 500));
  const result = learner.add(sample(120, 110, "newer"));
  assert.equal(learner.count, 2);
  assert.deepEqual(result.replaced, sample(100, 100));
  assert.deepEqual(learner.samples.map(s => s.image), ["500,500", "newer"]);
});

test("add evicts the oldest sample beyond the cap", () => {
  const learner = new ClickLearner<string>({ maxSamples: 2, mergeRadius: 0 });
  assert.deepEqual(learner.add(sample(0, 0)), { replaced: null, index: -1 });
  learner.add(sample(100, 0));
  const result = learner.add(sample(200, 0));
  assert.deepEqual(result, { replaced: sample(0, 0), index: 0 });
  assert.deepEqual(learner.samples.map(s => s.gazeX), [100, 200]);
});

test("undo restores the previous state after a merge or eviction", () => {
  const merging = new ClickLearner<string>();
  merging.add(sample(0, 0));
  merging.add(sample(300, 300));
  const before = [...merging.samples];
  const added = sample(10, 10);
  merging.undo(added, merging.add(added));
  assert.deepEqual(merging.samples, before);

  const evicting = new ClickLearner<string>({ maxSamples: 1 });
  evicting.add(sample(0, 0));
  const next = sample(500, 500);
  evicting.undo(next, evicting.add(next));
  assert.deepEqual(evicting.samples, [sample(0, 0)]);
});

test("restore and clear replace the stored samples", () => {
  const learner = new ClickLearner<string>({ maxSamples: 2 });
  learner.add(sample(0, 0));
  learner.restore([sample(100, 0), sample(200, 0), sample(300, 0)]);
  assert.deepEqual(learner.samples.map(s => s.gazeX), [200, 300]);
  learner.clear();
  assert.equal(learner.count, 0);
});

test("options are validated", () => {
  assert.throws(() => new ClickLearner({ maxSamples: 0 }), RangeError);
  assert.throws(() => new ClickLearner({ maxDistanceFraction: 0 }), RangeError);
  assert.throws(() => new ClickLearner({ mergeRadius: -1 }), RangeError);
  assert.throws(() => new ClickLearner({ maxSamples: Number.NaN }), RangeError);
});
