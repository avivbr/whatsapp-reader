import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { DatabaseSync } from "node:sqlite";

import { openSnapshot, ownIdentity } from "../src/db.ts";
import { readChat } from "../src/queries/messages.ts";
import { type ReactionReport, listReactions, readReactions } from "../src/queries/reactions.ts";
import { MessageNotFoundError } from "../src/queries/types.ts";
import { SELF } from "./poll-fixture.ts";
import { MSGS, buildReactionStore } from "./reaction-fixture.ts";

let dir: string;
let db: DatabaseSync;

before(() => {
  dir = buildReactionStore();
  db = openSnapshot(dir);
});
after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function available(r: ReactionReport) {
  assert.equal(r.status, "available", r.status === "unavailable" ? r.reason : "");
  return r as Extract<ReactionReport, { status: "available" }>;
}
const who = (people: Array<{ name: string | null; jid: string | null }>) => people.map((p) => p.name ?? p.jid);
const shape = (r: Extract<ReactionReport, { status: "available" }>) =>
  r.groups.map((g) => [g.emoji, g.count, who(g.reactors)]);

describe("readReactions", () => {
  it("groups by emoji, most used first, reactors in the order they reacted", () => {
    const r = available(readReactions(db, "Building Committee", String(MSGS.popular), { self: SELF }).reactions);
    assert.deepEqual(shape(r), [
      ["👍", 3, ["333@lid", "Yossi", "Dana Cohen"]],
      ["❤️", 1, ["Ada Lovelace"]],
      ["🇮🇱", 1, ["Noa"]],
      ["🙏", 1, ["Me"]],
    ]);
    assert.equal(r.total, 6);
    assert.deepEqual(r.removed, []);
  });

  it("names reactors from contacts, push names, or not at all, and links phone JIDs to @lids", () => {
    const r = available(readReactions(db, "Building Committee", String(MSGS.popular), { self: SELF }).reactions);
    const [nobody, yossi, dana] = r.groups[0]!.reactors;
    assert.deepEqual([nobody!.name, nobody!.nameSource, nobody!.phone], [null, null, null]);
    assert.deepEqual([yossi!.nameSource, yossi!.phone], ["pushName", "972500000222"]);
    assert.deepEqual([dana!.nameSource, dana!.lid, dana!.jid], ["contact", "555@lid", "972500000555@s.whatsapp.net"]);
    assert.equal(r.groups[0]!.reactors[0]!.reactedAt, "2026-10-01 09:00:00");
  });

  it("keeps each person's latest reaction across identifiers, and lists removals apart", () => {
    const r = available(readReactions(db, "Building Committee", String(MSGS.changed), { self: SELF }).reactions);
    assert.deepEqual(shape(r), [
      ["😮", 1, ["Yossi"]],
      ["👍", 1, ["Me"]],
    ]);
    assert.equal(r.total, 2);
    assert.deepEqual(who(r.removed), ["Ada Lovelace"]);
    const me = r.groups[1]!.reactors[0]!;
    assert.deepEqual([me.isMe, me.nameSource, me.lid], [true, "me", "900@lid"]);
  });

  it("reports a message with all reactions removed as available with none current", () => {
    const r = available(readReactions(db, "Building Committee", String(MSGS.allRemoved)).reactions);
    assert.equal(r.total, 0);
    assert.deepEqual(r.groups, []);
    assert.deepEqual(who(r.removed), ["Ada Lovelace"]);
  });

  it("treats a message with no info, or receipts only, as having no reactions", () => {
    for (const id of [MSGS.plain, MSGS.receiptsOnly]) {
      const r = available(readReactions(db, "Building Committee", String(id)).reactions);
      assert.deepEqual([r.total, r.groups.length, r.removed.length], [0, 0, 0]);
    }
  });

  it("says unavailable, not zero, when the data cannot be decoded", () => {
    const r = readReactions(db, "Building Committee", String(MSGS.garbled)).reactions;
    assert.equal(r.status, "unavailable");
    assert.match((r as { reason: string }).reason, /could not be decoded/);
  });

  it("finds a message by stanza id, and reports the message itself", () => {
    const r = readReactions(db, "Building Committee", `MSG${MSGS.popular}`);
    assert.deepEqual(
      [r.message.id, r.message.sender, r.message.text, r.message.kind],
      [MSGS.popular, "Ada Lovelace", "The roof is fixed", "text"],
    );
    assert.match(r.note, /not evidence/);
  });

  it("throws MessageNotFoundError for a message in another chat or nowhere", () => {
    assert.throws(() => readReactions(db, "Building Committee", "1"), MessageNotFoundError);
    assert.throws(() => readReactions(db, "Building Committee", "NOPE"), MessageNotFoundError);
  });

  it("still counts your own reaction when the snapshot does not know who you are", () => {
    const r = available(readReactions(db, "Building Committee", String(MSGS.popular), { self: null }).reactions);
    const mine = r.groups.find((g) => g.emoji === "🙏")!.reactors[0]!;
    assert.deepEqual([mine.isMe, mine.name, mine.jid], [true, "Me", null]);
    assert.equal(readReactions(db, "Building Committee", String(MSGS.popular)).selfIdentified, false);
  });

  it("recognises you by phone JID when your @lid has no local mapping", () => {
    // Treat Ada as the owner, with a recorded @lid the store cannot link to her.
    const self = { jid: "972500000111@s.whatsapp.net", lid: "unmapped@lid" };
    const r = available(readReactions(db, "Building Committee", String(MSGS.changed), { self }).reactions);
    assert.deepEqual(r.removed, [], "her older removal must collapse into her newer own reaction");
    assert.equal(r.groups.flatMap((g) => g.reactors).filter((p) => p.isMe).length, 1);
  });
});

describe("listReactions", () => {
  it("lists only messages with a current reaction, oldest first", () => {
    const r = listReactions(db, "Building Committee", { self: SELF });
    assert.deepEqual(
      r.messages.map((m) => m.id),
      [MSGS.popular, MSGS.changed, MSGS.later],
    );
    assert.equal(r.undecodable, 1);
    assert.equal(r.selfIdentified, true);
    assert.equal(r.messages[0]!.reactions.total, 6);
  });

  it("keeps the most recent under --limit, and honours the date window", () => {
    assert.deepEqual(
      listReactions(db, "Building Committee", { limit: 2 }).messages.map((m) => m.id),
      [MSGS.changed, MSGS.later],
    );
    assert.deepEqual(
      listReactions(db, "Building Committee", { until: "2026-10-02" }).messages.map((m) => m.id),
      [MSGS.popular, MSGS.changed],
    );
    assert.deepEqual(listReactions(db, "Building Committee", { since: "2026-10-02" }).messages.map((m) => m.id), [MSGS.later]);
  });

  it("returns nothing for a chat without reactions", () => {
    assert.deepEqual(listReactions(db, "Dana Cohen").messages, []);
  });
});

describe("readChat reactions", () => {
  it("gives every message an id and attaches brief reactions only where there are some", () => {
    const { messages } = readChat(db, "Building Committee", { since: "2026-10-01", self: SELF });
    const byId = new Map(messages.map((m) => [m.id, m]));
    assert.deepEqual(byId.get(MSGS.popular)!.reactions, [
      { emoji: "👍", count: 3, by: ["333@lid", "Yossi", "Dana Cohen"] },
      { emoji: "❤️", count: 1, by: ["Ada Lovelace"] },
      { emoji: "🇮🇱", count: 1, by: ["Noa"] },
      { emoji: "🙏", count: 1, by: ["Me"] },
    ]);
    for (const id of [MSGS.allRemoved, MSGS.plain, MSGS.receiptsOnly, MSGS.garbled]) {
      assert.equal("reactions" in byId.get(id)!, false, `message ${id} should carry no reactions`);
    }
  });
});

describe("wa reactions (CLI)", () => {
  const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
  const wa = (...args: string[]) => {
    const r = spawnSync("node", ["--no-warnings", CLI, ...args], {
      encoding: "utf8",
      env: { ...process.env, WA_DATA_DIR: dir },
    });
    return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };

  it("emits the listing and a single message as JSON", () => {
    const list = JSON.parse(wa("reactions", "Building Committee", "--json").stdout);
    assert.equal(list.count, 3);
    assert.equal(list.chat.id, 6);
    const one = JSON.parse(wa("reactions", "Building Committee", String(MSGS.changed), "--json").stdout);
    assert.equal(one.reactions.status, "available");
    assert.deepEqual(one.reactions.removed.map((p: { name: string }) => p.name), ["Ada Lovelace"]);
    assert.equal(one.selfIdentified, true, "the fixture writes self.json");
    assert.ok(ownIdentity(dir));
  });

  it("renders reactions for people, inline in read too", () => {
    const list = wa("reactions", "Building Committee");
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /👍 3: 333@lid, Yossi, Dana Cohen\n/);
    assert.match(list.stdout, /not evidence/);
    const read = wa("read", "Building Committee", "--since", "2026-10-01");
    assert.match(read.stdout, new RegExp(`#${MSGS.changed}  😮 Yossi   👍 Me`));
  });

  it("exits 1 on a missing message or a missing chat argument", () => {
    const missing = wa("reactions", "Building Committee", "99999");
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /No message "99999"/);
    assert.equal(wa("reactions").status, 1);
  });
});
