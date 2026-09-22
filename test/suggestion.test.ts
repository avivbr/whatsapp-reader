/**
 * The Claude Code completion provider.
 *
 * The script queries sqlite3 directly rather than calling `wa complete`, because
 * it runs on every keystroke and Node costs ~36ms to start against sqlite3's
 * ~5ms. That is a duplicated query, so the point of these tests is to pin the
 * two implementations together: if the SQL in the script and the SQL in
 * queries/chats.ts ever disagree, this fails.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { buildStore } from "./fixture.ts";

const SCRIPT = join(import.meta.dirname, "..", "integrations", "claude-code", "wa-file-suggestion.sh");
const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

let dir: string;

function suggest(query: string): string[] {
  const r = spawnSync(SCRIPT, {
    input: JSON.stringify({ query }),
    encoding: "utf8",
    env: { ...process.env, WA_DATA_DIR: dir },
  });
  assert.equal(r.status, 0, `script failed: ${r.stderr}`);
  return r.stdout.split("\n").filter(Boolean);
}

function canonical(term: string): string[] {
  const r = spawnSync("node", ["--no-warnings", CLI, "complete", term, "-n", "15"], {
    encoding: "utf8",
    env: { ...process.env, WA_DATA_DIR: dir },
  });
  assert.equal(r.status, 0, `wa complete failed: ${r.stderr}`);
  return r.stdout.split("\n").filter(Boolean);
}

before(() => {
  dir = buildStore();
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("completion provider", () => {
  it("returns exactly what `wa complete` returns", () => {
    for (const term of ["Family", "ohen", "", "Dana"]) {
      assert.deepEqual(suggest(`wa:${term}`), canonical(term), `drift on ${JSON.stringify(term)}`);
    }
  });

  it("completes only behind the wa: prefix", () => {
    // Anything else must produce nothing, so Claude Code's own file completion
    // is what the user gets at a normal `@`.
    assert.deepEqual(suggest("src/db.ts"), []);
    assert.deepEqual(suggest("Family"), []);
  });

  it("accepts the uppercase prefix too", () => {
    assert.deepEqual(suggest("WA:Dana"), suggest("wa:Dana"));
  });

  it("does not execute or break on SQL metacharacters", () => {
    // A quote in the query must come back as no matches, not an error.
    for (const nasty of ["o'brien", "'; DROP TABLE ZWACHATSESSION; --", "100%", "_"]) {
      const out = suggest(`wa:${nasty}`);
      assert.ok(Array.isArray(out));
    }
    // Prove the table survived.
    assert.ok(suggest("wa:Family").length > 0, "table must still be queryable");
  });

  it("is silent when no snapshot exists rather than erroring", () => {
    const r = spawnSync(SCRIPT, {
      input: JSON.stringify({ query: "wa:Family" }),
      encoding: "utf8",
      env: { ...process.env, WA_DATA_DIR: "/nonexistent-snapshot-dir" },
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), "");
  });
});
