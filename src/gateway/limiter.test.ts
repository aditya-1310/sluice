import assert from "node:assert/strict";
import { test } from "node:test";
import { RateLimiter, TokenBucket } from "./limiter.ts";

function clock() {
  let now = 0;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

test("a bucket starts full, empties, and refills at its rate", () => {
  const c = clock();
  const bucket = new TokenBucket(60, c.now); // 60 per minute = one per second
  for (let i = 0; i < 60; i++) assert.equal(bucket.tryTake(1), true, `take ${i}`);
  assert.equal(bucket.tryTake(1), false);
  assert.equal(bucket.msUntil(1), 1000);
  c.advance(999);
  assert.equal(bucket.tryTake(1), false);
  c.advance(1);
  assert.equal(bucket.tryTake(1), true);
  c.advance(10 * 60_000);
  assert.equal(bucket.level(), 60, "never more than one minute's allowance");
});

test("taking on credit: allowed while not in debt, then wait until the debt is paid off", () => {
  const c = clock();
  const bucket = new TokenBucket(600, c.now); // ten per second
  assert.equal(
    bucket.takeOnCredit(1000),
    true,
    "a request larger than the whole allowance still passes once",
  );
  assert.equal(bucket.level(), -400);
  assert.equal(bucket.takeOnCredit(1), false);
  assert.equal(bucket.msUntil(0.000001), 40_001);
  c.advance(40_001);
  assert.equal(bucket.takeOnCredit(1), true);
});

test("adjust refunds or charges after the fact, capped at the allowance", () => {
  const c = clock();
  const bucket = new TokenBucket(100, c.now);
  bucket.takeOnCredit(80);
  bucket.adjust(+50);
  assert.equal(bucket.level(), 70);
  bucket.adjust(+500);
  assert.equal(bucket.level(), 100);
  bucket.adjust(-130);
  assert.equal(bucket.level(), -30);
});

test("the limiter keeps each key separate and leaves unlimited keys alone", () => {
  const c = clock();
  const limiter = new RateLimiter(
    [
      { id: "small", rpm: 2, tpm: null },
      { id: "free", rpm: null, tpm: null },
    ],
    c.now,
  );
  assert.equal(limiter.admit("small", 10).ok, true);
  assert.equal(limiter.admit("small", 10).ok, true);
  const third = limiter.admit("small", 10);
  assert.deepEqual(third, { ok: false, limit: "rpm", retryAfterMs: 30_000 });
  for (let i = 0; i < 1000; i++) assert.equal(limiter.admit("free", 1_000_000).ok, true);
  assert.equal(limiter.admit("unknown-key", 1).ok, true, "a key with no entry has no limits");
});

test("tokens per minute: the estimate is reserved, and the real count replaces it later", () => {
  const c = clock();
  const limiter = new RateLimiter([{ id: "k", rpm: null, tpm: 100 }], c.now);
  assert.equal(limiter.admit("k", 205).ok, true);
  const denied = limiter.admit("k", 1);
  assert.equal(denied.ok, false);
  assert.equal(denied.ok === false && denied.limit, "tpm");
  limiter.settle("k", 205, 12);
  assert.equal(limiter.admit("k", 50).ok, true, "the 193 unused tokens came back");
});

test("a request refused by one limit does not use up the other", () => {
  const c = clock();
  const limiter = new RateLimiter([{ id: "k", rpm: 1, tpm: 1000 }], c.now);
  limiter.admit("k", 100);
  assert.equal(limiter.admit("k", 100).ok, false);
  c.advance(60_000);
  limiter.settle("k", 100, 100);
  assert.equal(limiter.admit("k", 900).ok, true, "the refused request took no tokens");
});

test("one admission decision reads the clock at most once, however many buckets it checks", () => {
  let reads = 0;
  const now = () => ++reads * 10;
  const limiter = new RateLimiter([{ id: "k", rpm: 1, tpm: 100 }], now);
  reads = 0;
  assert.equal(limiter.admit("k", 50).ok, true);
  assert.equal(reads, 1);

  reads = 0;
  assert.equal(limiter.admit("k", 50).ok, false, "refused on rpm");
  assert.equal(reads, 1);

  reads = 0;
  assert.equal(limiter.admitRequestOnly("k").ok, false);
  assert.equal(reads, 1);
});
