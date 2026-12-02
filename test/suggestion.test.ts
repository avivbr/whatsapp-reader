/**
 * The Claude Code completion provider.
 *
 * The script supplies project file suggestions and queries sqlite3 directly for
 * chat suggestions. Keep its chat query in sync with `wa complete`.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { buildStore } from "./fixture.ts";

const SCRIPT = join(import.meta.dirname, "..", "integrations", "claude-code", "wa-file-suggestion.sh");
const CLI = join(import.meta.dirname, "..", "src", "cli.ts");

let dir: string;
let project: string;

function suggest(query: string, options: { projectDir?: string; dataDir?: string } = {}): string[] {
  const r = spawnSync(SCRIPT, {
    input: JSON.stringify({ query }),
    encoding: "utf8",
    env: { ...process.env, WA_DATA_DIR: options.dataDir ?? dir, CLAUDE_PROJECT_DIR: options.projectDir ?? project },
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
  project = mkdtempSync(join(tmpdir(), "wa-suggestion-project-"));
  mkdirSync(join(project, "src"));
  writeFileSync(join(project, "src", "db.ts"), "");
  writeFileSync(join(project, "src", "db-private.ts"), "");
  writeFileSync(join(project, ".gitignore"), "src/*-private.ts\n");
  const git = spawnSync("git", ["init", "-q", project], { encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);

  const db = new DatabaseSync(join(dir, "ChatStorage.sqlite"));
  try {
    db.prepare("UPDATE ZWACHATSESSION SET ZPARTNERNAME = ? WHERE Z_PK = 1").run('Team "Ops" \\ North');
    db.prepare("UPDATE ZWACHATSESSION SET ZPARTNERNAME = ? WHERE Z_PK = 2").run("O'Brien");
  } finally {
    db.close();
  }
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

describe("completion provider", () => {
  it("returns exactly what `wa complete` returns", () => {
    for (const term of ["Work", "ohen", "", "Dana"]) {
      assert.deepEqual(suggest(`wa:${term}`), canonical(term), `drift on ${JSON.stringify(term)}`);
    }
  });

  it("supplies file suggestions for ordinary queries, even without a snapshot", () => {
    assert.deepEqual(suggest("Src/DB", { dataDir: join(project, "missing") }), ["src/db.ts"]);
    assert.deepEqual(suggest("Team"), []);
    assert.deepEqual(suggest("wa:src/db"), []);
  });

  it("supplies files outside Git worktrees", () => {
    const plain = mkdtempSync(join(tmpdir(), "wa-suggestion-files-"));
    try {
      writeFileSync(join(plain, "notes.txt"), "");
      assert.deepEqual(suggest("notes", { projectDir: plain }), ["notes.txt"]);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("decodes quotes, backslashes and apostrophes in chat queries", () => {
    assert.deepEqual(suggest('wa:Team "Ops'), ['Team "Ops" \\ North']);
    assert.deepEqual(suggest("wa:\\ North"), ['Team "Ops" \\ North']);
    assert.deepEqual(suggest("wa:O'Bri"), ["O'Brien"]);
    assert.deepEqual(suggest("wa:O'Bri\n"), []);
  });

  it("accepts the uppercase prefix too", () => {
    assert.deepEqual(suggest("WA:Team"), suggest("wa:Team"));
  });

  it("does not execute or break on SQL metacharacters", () => {
    // A quote in the query must come back as no matches, not an error.
    for (const nasty of ["o'brien", "'; DROP TABLE ZWACHATSESSION; --", "100%", "_"]) {
      const out = suggest(`wa:${nasty}`);
      assert.ok(Array.isArray(out));
    }
    // Prove the table survived.
    assert.ok(suggest("wa:Team").length > 0, "table must still be queryable");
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
