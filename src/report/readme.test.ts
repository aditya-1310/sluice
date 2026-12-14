import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { END, latestRun, replaceBlock, resultsBlock, START } from "./readme.ts";

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "readme-"));
  for (const run of [
    "20260101T000000Z-1-aa-stream",
    "20260102T000000Z-2-aa-stream",
    "20260103T000000Z-3-aa-nonstream",
  ]) {
    mkdirSync(join(root, "noise-floor", run), { recursive: true });
    writeFileSync(join(root, "noise-floor", run, "noise-floor.md"), `| table from ${run} |\n`);
  }
  return root;
}

test("the newest run with the right suffix is used", () => {
  const root = fixture();
  assert.equal(
    latestRun(root, "noise-floor", "-aa-stream"),
    join(root, "noise-floor", "20260102T000000Z-2-aa-stream"),
  );
  assert.equal(latestRun(root, "missing", "-aa-stream"), undefined);
});

test("tables are copied unchanged with their source; a missing run says not run", () => {
  const block = resultsBlock(fixture(), [
    {
      title: "Noise",
      intro: "How much runs move.",
      label: "noise-floor",
      suffix: "-aa-stream",
      file: "noise-floor.md",
    },
    { title: "Other", intro: "Not measured yet.", label: "other", suffix: "-x", file: "x.md" },
  ]);
  assert.ok(block.startsWith(START) && block.endsWith(END));
  assert.match(block, /\| table from 20260102T000000Z-2-aa-stream \|/);
  assert.match(block, /Source: \[noise-floor\/20260102T000000Z-2-aa-stream\/noise-floor\.md\]/);
  assert.match(block, /### Other\n\nNot measured yet\.\n\nNot run\./);
});

test("only the text between the markers is replaced", () => {
  const readme = `intro\n${START}\nold\n${END}\noutro\n`;
  assert.equal(replaceBlock(readme, `${START}\nnew\n${END}`), `intro\n${START}\nnew\n${END}\noutro\n`);
  assert.throws(() => replaceBlock("no markers", "x"), /markers/);
});

test("a trailing slash on the results root does not clip link paths", () => {
  const root = `${fixture()}/`;
  const block = resultsBlock(root, [
    {
      title: "Noise",
      intro: "How much runs move.",
      label: "noise-floor",
      suffix: "-aa-stream",
      file: "noise-floor.md",
    },
  ]);
  assert.match(block, /Source: \[noise-floor\/20260102T000000Z-2-aa-stream\/noise-floor\.md\]/);
});
