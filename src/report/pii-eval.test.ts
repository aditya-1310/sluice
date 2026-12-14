import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluatePii } from "./pii-eval.ts";

test("precision and recall per kind, from labelled samples", () => {
  const rows = evaluatePii(
    [
      {
        text: "mail a@x.io or b@x.io",
        entities: [
          { kind: "email", value: "a@x.io" },
          { kind: "email", value: "b@x.io" },
        ],
      },
      { text: "call +1 212-555-0187", entities: [{ kind: "phone", value: "+1 212-555-0187" }] },
      { text: "version 10.0.0.1 of the app", entities: [] },
      { text: "my number is 0207 946 095", entities: [{ kind: "phone", value: "0207 946 095" }] },
    ],
    ["email", "phone", "ip"],
  );
  assert.deepEqual(rows, [
    { kind: "email", expected: 2, found: 2, correct: 2, precision: 1, recall: 1 },
    { kind: "phone", expected: 2, found: 1, correct: 1, precision: 1, recall: 0.5 },
    { kind: "ip", expected: 0, found: 1, correct: 0, precision: 0, recall: 1 },
  ]);
});
