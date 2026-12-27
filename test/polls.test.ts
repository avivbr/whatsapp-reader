import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { DatabaseSync } from "node:sqlite";

import { openSnapshot, ownIdentity } from "../src/db.ts";
import { resolveJid } from "../src/queries/people.ts";
import { type PollResults, type MemberReport, listPolls, readPoll } from "../src/queries/polls.ts";
import { PollNotFoundError } from "../src/queries/types.ts";
import { readChat } from "../src/queries/messages.ts";
import { POLLS, SELF, buildPollStore } from "./poll-fixture.ts";

let dir: string;
let db: DatabaseSync;

before(() => {
  dir = buildPollStore();
  db = openSnapshot(dir);
});
after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function available(r: PollResults) {
  assert.equal(r.status, "available", r.status === "unavailable" ? r.reason : "");
  return r as Extract<PollResults, { status: "available" }>;
}
function membersOf(m: MemberReport) {
  assert.equal(m.status, "available", m.status === "unavailable" ? m.reason : "");
  return m as Extract<MemberReport, { status: "available" }>;
}
const names = (people: Array<{ name: string | null; jid: string | null }>) =>
  people.map((p) => p.name ?? p.jid).sort();

describe("resolveJid", () => {
  it("names a @lid through the address book", () => {
    const r = resolveJid(db, "111@lid");
    assert.equal(r.name, "Ada Lovelace");
    assert.equal(r.nameSource, "contact");
    assert.equal(r.phone, "972500000111");
  });

  it("reaches a contact saved by phone from a @lid via the lid mapping", () => {
    const r = resolveJid(db, "555@lid");
    assert.equal(r.name, "Dana Cohen");
    assert.equal(r.phone, "972500000555");
  });

  it("keys a phone JID and its @lid to the same person", () => {
    assert.equal(resolveJid(db, "972500000555@s.whatsapp.net").key, resolveJid(db, "555@lid").key);
    assert.equal(resolveJid(db, "972500000222:7@s.whatsapp.net").key, "222@lid");
  });

  it("falls back to a push name, then to nothing", () => {
    assert.deepEqual([resolveJid(db, "222@lid").name, resolveJid(db, "222@lid").nameSource], ["Yossi", "pushName"]);
    const nobody = resolveJid(db, "333@lid");
    assert.equal(nobody.name, null);
    assert.equal(nobody.nameSource, null);
    assert.equal(nobody.key, "333@lid");
  });
});

describe("listPolls", () => {
  it("lists polls oldest first with question, options and mode", () => {
    const { chat, polls } = listPolls(db, "Building Committee");
    assert.equal(chat.id, 6);
    assert.deepEqual(
      polls.map((p) => p.id),
      [POLLS.single, POLLS.multiple, POLLS.noInfo, POLLS.noPollRecord, POLLS.noVotes, POLLS.garbled, POLLS.empty, POLLS.ownerAliases],
    );
    const single = polls[0]!;
    assert.equal(single.question, "Approve the roof repair?");
    assert.deepEqual(single.options, ["Yes", "No"]);
    assert.equal(single.multipleChoice, false);
    assert.equal(single.maxSelections, 1);
    assert.equal(single.uniqueVoters, 5);
    assert.equal(single.stanzaId, `POLL${POLLS.single}`);
    const multiple = polls[1]!;
    assert.equal(multiple.multipleChoice, true);
    assert.equal(multiple.maxSelections, null);
  });

  it("reports an unreadable poll as unavailable, with nulls rather than empties", () => {
    const missing = listPolls(db, "Building Committee").polls.find((p) => p.id === POLLS.noInfo)!;
    assert.equal(missing.status, "unavailable");
    assert.match(missing.reason!, /no poll payload/);
    assert.equal(missing.options, null);
    assert.equal(missing.uniqueVoters, null);
  });

  it("honours --since/--until", () => {
    const { polls } = listPolls(db, "Building Committee", { since: "2026-09-05", until: "2026-09-13" });
    assert.deepEqual(polls.map((p) => p.id), [POLLS.multiple, POLLS.noInfo]);
  });

  it("labels poll messages as polls in a chat read", () => {
    const { messages } = readChat(db, "Building Committee");
    assert.ok(messages.every((m) => m.kind === "poll"));
  });
});

describe("readPoll: a single-choice poll", () => {
  const result = () => readPoll(db, "Building Committee", String(POLLS.single), { self: SELF });

  it("groups current voters under each option", () => {
    const r = available(result().results);
    const [yes, no] = r.options;
    assert.deepEqual(names(yes!.voters), ["Dana Cohen", "Gone Gil", "Me"]);
    assert.deepEqual(names(no!.voters), ["333@lid", "Ada Lovelace"]);
    assert.equal(yes!.selections, 3);
    assert.equal(no!.selections, 2);
    assert.equal(r.uniqueVoters, 5);
    assert.equal(r.totalSelections, 5);
  });

  it("uses a changed vote's latest selection, whatever the entry order", () => {
    const ada = available(result().results).options.flatMap((o) => o.voters).filter((v) => v.name === "Ada Lovelace");
    assert.equal(ada.length, 1);
    assert.deepEqual(ada[0]!.selectedOptions, ["No"]);
    assert.equal(ada[0]!.votedAt, "2026-09-01 11:00:00");
  });

  it("separates withdrawn votes from current ones", () => {
    const r = available(result().results);
    assert.deepEqual(names(r.withdrawn), ["Yossi"]);
    assert.ok(r.options.every((o) => o.voters.every((v) => v.name !== "Yossi")));
  });

  it("carries identifiers and flags voters with no local name", () => {
    const r = available(result().results);
    const voters = r.options.flatMap((o) => o.voters);
    const dana = voters.find((v) => v.name === "Dana Cohen")!;
    assert.equal(dana.lid, "555@lid");
    assert.equal(dana.phone, "972500000555");
    assert.equal(dana.membership, "active");
    const unknown = voters.find((v) => v.jid === "333@lid")!;
    assert.equal(unknown.name, null);
    assert.equal(r.unresolvedVoters, 1);
  });

  it("marks a voter who has since left the group", () => {
    const gil = available(result().results).options[0]!.voters.find((v) => v.name === "Gone Gil")!;
    assert.equal(gil.membership, "former");
  });

  it("counts your own vote, matched to your identity", () => {
    const me = available(result().results).options[0]!.voters.find((v) => v.isMe)!;
    assert.equal(me.name, "Me");
    assert.equal(me.lid, "900@lid");
    assert.equal(me.membership, "active");
  });

  it("reports the latest vote time as the last update", () => {
    assert.equal(available(result().results).lastUpdate, "2026-09-01 16:00:00");
  });

  it("lists active members with no current vote, withdrawals flagged", () => {
    const m = membersOf(result().members);
    assert.deepEqual(names(m.nonVoters), ["Noa", "Yossi"]);
    assert.equal(m.nonVoters.find((n) => n.name === "Yossi")!.withdrewVote, true);
    assert.equal(m.nonVoters.find((n) => n.name === "Noa")!.withdrewVote, false);
    // Me (twice, as @lid and stale phone JID), Ada, Yossi, 333, Dana, Noa -> 6 people.
    assert.equal(m.activeMembers, 6);
    assert.match(m.note, /not a roster/);
  });

  it("finds a poll by stanza id as well as local id", () => {
    assert.equal(readPoll(db, "Building Committee", `POLL${POLLS.single}`).poll.id, POLLS.single);
  });
});

describe("readPoll: a multiple-choice poll", () => {
  const result = () => readPoll(db, "Building Committee", String(POLLS.multiple), { self: SELF });

  it("distinguishes selections from unique voters", () => {
    const r = available(result().results);
    assert.equal(r.uniqueVoters, 3);
    assert.equal(r.totalSelections, 7);
    assert.deepEqual(r.options.map((o) => o.selections), [2, 2, 3]);
  });

  it("merges one person voting under a phone JID and a @lid, latest first", () => {
    const r = available(result().results);
    const yossi = r.options.flatMap((o) => o.voters).filter((v) => v.name === "Yossi");
    assert.equal(new Set(yossi).size, 1);
    assert.deepEqual(yossi[0]!.selectedOptions, ["Tue", "Wed"]);
  });

  it("lists you as a non-voter when you have not voted", () => {
    const m = membersOf(result().members);
    assert.deepEqual(names(m.nonVoters), ["Dana Cohen", "Me", "Noa"]);
    assert.equal(m.nonVoters.find((n) => n.isMe)!.admin, true);
  });
});

describe("readPoll: missing data", () => {
  for (const [label, id, reason] of [
    ["no message info", POLLS.noInfo, /no poll payload/],
    ["receipts but no poll record", POLLS.noPollRecord, /no poll record/],
    ["a payload that does not decode", POLLS.garbled, /could not be decoded/],
  ] as const) {
    it(`is explicitly unavailable with ${label}`, () => {
      const r = readPoll(db, "Building Committee", String(id), { self: SELF });
      assert.equal(r.results.status, "unavailable");
      assert.match((r.results as { reason: string }).reason, reason);
      assert.equal(r.members.status, "unavailable");
      assert.equal("options" in r.results, false);
    });
  }

  it("tells a poll nobody voted in apart from an unavailable one", () => {
    const r = available(readPoll(db, "Building Committee", String(POLLS.noVotes), { self: SELF }).results);
    assert.equal(r.uniqueVoters, 0);
    assert.equal(r.lastUpdate, null);
  });

  it("treats an empty poll record as unavailable in both views", () => {
    const summary = listPolls(db, "Building Committee").polls.find((p) => p.id === POLLS.empty)!;
    assert.equal(summary.status, "unavailable");
    assert.equal(summary.uniqueVoters, null);
    const detail = readPoll(db, "Building Committee", String(POLLS.empty), { self: SELF });
    assert.deepEqual(detail.results, { status: "unavailable", reason: "the poll record contains no readable options" });
    assert.equal(detail.members.status, "unavailable");
  });

  it("has no non-voter list outside a group", () => {
    const r = readPoll(db, "Dana Cohen", String(POLLS.direct), { self: SELF });
    assert.equal(available(r.results).uniqueVoters, 1);
    assert.equal(r.members.status, "unavailable");
    assert.equal(available(r.results).options[0]!.voters[0]!.membership, "unknown");
  });

  it("throws a typed error for a poll that is not in the chat", () => {
    assert.throws(() => readPoll(db, "Family", String(POLLS.single)), PollNotFoundError);
    assert.throws(() => readPoll(db, "Building Committee", "1"), PollNotFoundError);
  });
});

describe("readPoll without a recorded identity", () => {
  it("still counts your vote, and says your membership row cannot be matched", () => {
    const r = readPoll(db, "Building Committee", String(POLLS.single));
    assert.equal(r.selfIdentified, false);
    const me = available(r.results).options[0]!.voters.find((v) => v.isMe)!;
    assert.equal(me.jid, null);
    assert.equal(me.name, "Me");
    assert.match(membersOf(r.members).note, /does not record which member is you/);
  });
});

describe("owner aliases without a local LID mapping", () => {
  it("matches both saved IDs across votes and active membership", () => {
    const dir = buildPollStore({ withSelfMapping: false });
    const db = openSnapshot(dir);
    try {
      const self = ownIdentity(dir);
      const ownVoteOnly = readPoll(db, "Building Committee", String(POLLS.single), { self });
      const me = available(ownVoteOnly.results).options[0]!.voters.find((v) => v.isMe);
      assert.equal(me?.membership, "active");
      assert.equal(me?.phone, "972500000900");
      assert.deepEqual(names(membersOf(ownVoteOnly.members).nonVoters), ["Noa", "Yossi"]);

      const both = readPoll(db, "Building Committee", String(POLLS.ownerAliases), { self });
      assert.equal(available(both.results).uniqueVoters, 1);
      assert.deepEqual(available(both.results).options.map((option) => option.selections), [0, 1]);

      const noOwnVote = readPoll(db, "Building Committee", String(POLLS.noVotes), { self });
      const ownRows = membersOf(noOwnVote.members).nonVoters.filter((v) => v.isMe);
      assert.equal(ownRows.length, 1);
      assert.equal(ownRows[0]?.name, "Me");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ownIdentity", () => {
  it("reads the identity the snapshot recorded", () => {
    assert.deepEqual(ownIdentity(dir), SELF);
  });

  it("is null when the snapshot recorded none", () => {
    const bare = buildPollStore({ withSelf: false });
    try {
      assert.equal(ownIdentity(bare), null);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe("wa poll / wa polls", () => {
  const CLI = join(import.meta.dirname, "..", "src", "cli.ts");
  const wa = (...args: string[]) => {
    const r = spawnSync("node", ["--no-warnings", CLI, ...args], {
      encoding: "utf8",
      env: { ...process.env, WA_DATA_DIR: dir },
    });
    return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };

  it("polls --json emits one object with the polls", () => {
    const r = wa("polls", "Building Committee", "--since", "2026-09-01", "--json");
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { polls: Array<{ id: number }>; count: number };
    assert.equal(out.count, out.polls.length);
    assert.equal(out.polls[0]!.id, POLLS.single);
  });

  it("poll --json uses the snapshot's recorded identity", () => {
    const r = wa("poll", "Building Committee", String(POLLS.single), "--json");
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { selfIdentified: boolean; results: { uniqueVoters: number } };
    assert.equal(out.selfIdentified, true);
    assert.equal(out.results.uniqueVoters, 5);
  });

  it("polls and poll both count the owner once when two vote entries exist", () => {
    const list = wa("polls", "Building Committee", "--json");
    const detail = wa("poll", "Building Committee", String(POLLS.ownerAliases), "--json");
    assert.equal(list.status, 0, list.stderr);
    assert.equal(detail.status, 0, detail.stderr);
    const { polls } = JSON.parse(list.stdout) as { polls: Array<{ id: number; uniqueVoters: number }> };
    const { results } = JSON.parse(detail.stdout) as { results: { uniqueVoters: number } };
    assert.equal(polls.find((p) => p.id === POLLS.ownerAliases)?.uniqueVoters, 1);
    assert.equal(results.uniqueVoters, 1);
  });

  it("an unknown poll exits 1 with the message on stderr and nothing on stdout", () => {
    const r = wa("poll", "Building Committee", "999", "--json");
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /No poll "999"/);
  });

  it("a missing poll id is a usage error", () => {
    const r = wa("poll", "Building Committee");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /poll needs a chat and a poll id/);
  });

  it("renders results for a person", () => {
    const r = wa("poll", "Building Committee", String(POLLS.single));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Yes: 3/);
    assert.match(r.stdout, /not voted \(2 of 6 current members\)/);
  });
});
