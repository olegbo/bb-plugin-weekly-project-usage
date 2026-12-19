import assert from "node:assert/strict";
import test from "node:test";
import { increment } from "./usage.ts";

const sample = (inputTokens: number, cachedInputTokens: number, outputTokens: number, totalTokens: number) =>
  ({ inputTokens, cachedInputTokens, outputTokens, totalTokens });

test("counts the same token volume for inclusive and separate cache counters", () => {
  const expected = { input: 90, cached: 70, output: 10, tokens: 100 };
  assert.deepEqual(increment(sample(90, 70, 10, 100), sample(290, 170, 20, 310),
    sample(200, 100, 10, 210)), expected);
  assert.deepEqual(increment(sample(20, 70, 10, 100), sample(120, 170, 20, 310),
    sample(100, 100, 10, 210)), expected);
});

test("counts only the latest request after a reset or a gap", () => {
  const latest = sample(20, 70, 10, 100);
  assert.equal(increment(latest, latest, sample(100, 100, 10, 210)).tokens, 100);
  assert.equal(increment(latest, sample(120, 170, 20, 310), sample(5, 10, 2, 17)).tokens, 100);
  assert.equal(increment(latest, latest, latest).tokens, 0);
});
