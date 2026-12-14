import assert from "node:assert/strict";
import { test } from "node:test";
import { CircuitBreaker } from "./breaker.ts";

function clock() {
  let now = 0;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

test("closed until enough failures in a row", () => {
  const c = clock();
  const breaker = new CircuitBreaker({ failureThreshold: 3, openMs: 1000 }, c.now);
  const steps: [string, () => void, string][] = [
    ["fail 1", () => breaker.onFailure(), "closed"],
    ["fail 2", () => breaker.onFailure(), "closed"],
    ["a success resets the count", () => breaker.onSuccess(), "closed"],
    ["fail 1 again", () => breaker.onFailure(), "closed"],
    ["fail 2 again", () => breaker.onFailure(), "closed"],
    ["fail 3 opens it", () => breaker.onFailure(), "open"],
  ];
  for (const [label, act, expected] of steps) {
    act();
    assert.equal(breaker.state(), expected, label);
  }
});

test("open skips the provider until the wait is over, then lets exactly one probe through", () => {
  const c = clock();
  const breaker = new CircuitBreaker({ failureThreshold: 1, openMs: 1000 }, c.now);
  breaker.onFailure();
  assert.equal(breaker.allow(), false);
  c.advance(999);
  assert.equal(breaker.allow(), false);
  c.advance(1);
  assert.equal(breaker.allow(), true, "the probe");
  assert.equal(breaker.state(), "half_open");
  assert.equal(breaker.allow(), false, "only one probe at a time");
});

test("a successful probe closes it, a failed one opens it for another full wait", () => {
  const c = clock();
  const ok = new CircuitBreaker({ failureThreshold: 1, openMs: 1000 }, c.now);
  ok.onFailure();
  c.advance(1000);
  assert.equal(ok.allow(), true);
  ok.onSuccess();
  assert.equal(ok.state(), "closed");
  assert.equal(ok.allow(), true);

  const bad = new CircuitBreaker({ failureThreshold: 5, openMs: 1000 }, c.now);
  for (let i = 0; i < 5; i++) bad.onFailure();
  c.advance(1000);
  assert.equal(bad.allow(), true);
  bad.onFailure();
  assert.equal(bad.state(), "open", "one failed probe is enough, whatever the threshold");
  c.advance(999);
  assert.equal(bad.allow(), false);
});

test("a probe that ends without a verdict frees the slot for another probe", () => {
  const c = clock();
  const breaker = new CircuitBreaker({ failureThreshold: 1, openMs: 1000 }, c.now);
  breaker.onFailure();
  c.advance(1000);
  assert.equal(breaker.allow(), true);
  breaker.release();
  assert.equal(breaker.state(), "half_open");
  assert.equal(breaker.allow(), true);
});

test("release changes nothing while closed", () => {
  const breaker = new CircuitBreaker({ failureThreshold: 2, openMs: 1000 }, clock().now);
  breaker.onFailure();
  breaker.release();
  breaker.onFailure();
  assert.equal(breaker.state(), "open", "the two failures still count as two in a row");
});

test("a threshold of 0 turns the breaker off", () => {
  const breaker = new CircuitBreaker({ failureThreshold: 0, openMs: 1000 }, clock().now);
  for (let i = 0; i < 100; i++) breaker.onFailure();
  assert.equal(breaker.state(), "closed");
  assert.equal(breaker.allow(), true);
});
