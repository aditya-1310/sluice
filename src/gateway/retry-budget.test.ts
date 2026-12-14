import assert from "node:assert/strict";
import { test } from "node:test";
import { RetryBudget } from "./retry-budget.ts";

function clock() {
  let now = 0;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

const drain = (budget: RetryBudget) => {
  let n = 0;
  while (budget.tryWithdraw()) n++;
  return n;
};

test("starts full, then allows one retry per ten requests", () => {
  const c = clock();
  const budget = new RetryBudget({ ratio: 0.1, minPerSecond: 0, max: 5 }, c.now);
  assert.equal(drain(budget), 5, "starts full");
  for (let i = 0; i < 100; i++) budget.recordRequest();
  assert.equal(drain(budget), 5, "100 requests earn 10, capped at 5");
  for (let i = 0; i < 30; i++) budget.recordRequest();
  assert.equal(drain(budget), 3);
});

test("refills over time even with no requests", () => {
  const c = clock();
  const budget = new RetryBudget({ ratio: 0, minPerSecond: 10, max: 100 }, c.now);
  drain(budget);
  c.advance(500);
  assert.equal(drain(budget), 5);
  c.advance(60_000);
  assert.equal(drain(budget), 100, "never above the maximum");
});

test("a fraction of a token does not buy a retry", () => {
  const budget = new RetryBudget({ ratio: 0.1, minPerSecond: 0, max: 10 }, clock().now);
  drain(budget);
  for (let i = 0; i < 9; i++) budget.recordRequest();
  assert.equal(budget.tryWithdraw(), false);
  budget.recordRequest();
  assert.equal(budget.tryWithdraw(), true);
});
