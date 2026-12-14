import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { generateKey, hashKey, KeyStore } from "./auth.ts";

test("hashKey is the SHA-256 of the key, in lowercase hex", () => {
  assert.equal(hashKey("sk-sluice-test"), createHash("sha256").update("sk-sluice-test").digest("hex"));
});

test("generated keys are long, prefixed, different every time, and match their hash", () => {
  const a = generateKey();
  const b = generateKey();
  assert.match(a.key, /^sk-sluice-[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a.key, b.key);
  assert.equal(a.sha256, hashKey(a.key));
});

test("a key is accepted from either header an SDK might use", () => {
  const { key, sha256 } = generateKey();
  const store = new KeyStore([{ id: "team-a", sha256 }]);
  assert.equal(store.authenticate({ authorization: `Bearer ${key}` }), "team-a");
  assert.equal(store.authenticate({ authorization: `bearer ${key}` }), "team-a");
  assert.equal(store.authenticate({ "x-api-key": key }), "team-a");
});

test("anything else is rejected", () => {
  const { key, sha256 } = generateKey();
  const store = new KeyStore([{ id: "team-a", sha256 }]);
  assert.equal(store.authenticate({}), undefined);
  assert.equal(store.authenticate({ authorization: "Bearer wrong" }), undefined);
  assert.equal(store.authenticate({ authorization: key }), undefined, "the Bearer scheme is required");
  assert.equal(store.authenticate({ authorization: `Basic ${key}` }), undefined);
  assert.equal(store.authenticate({ authorization: "Bearer " }), undefined);
  assert.equal(store.authenticate({ "x-api-key": `${key}x` }), undefined);
  assert.equal(store.authenticate({ "x-api-key": sha256 }), undefined, "the stored hash is not a key");
  assert.equal(new KeyStore([]).authenticate({ "x-api-key": key }), undefined);
});

test("each key maps to its own id", () => {
  const a = generateKey();
  const b = generateKey();
  const store = new KeyStore([
    { id: "a", sha256: a.sha256 },
    { id: "b", sha256: b.sha256 },
  ]);
  assert.equal(store.authenticate({ "x-api-key": b.key }), "b");
  assert.equal(store.authenticate({ authorization: `Bearer ${a.key}` }), "a");
});
