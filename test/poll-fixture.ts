/**
 * Polls layered onto the base fixture, encoded the way WhatsApp stores them:
 * protobuf inside ZWAMESSAGEINFO.ZRECEIPTINFO, field numbers as documented in
 * src/queries/polls.ts. Everyone here is invented.
 *
 * Chat 6, "Building Committee", is a group whose members cover every identity
 * case a real group has: a saved contact (by @lid), a push-name-only member, a
 * member with no name anywhere, a contact whose membership row is a phone JID
 * while their votes arrive under a @lid, someone who voted and then left, and
 * the account owner -- listed twice, as an active @lid and a stale phone JID.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { CHAT_DB, LID_DB, SELF_FILE } from "../src/db.ts";
import { buildStore, cd } from "./fixture.ts";

function varint(n: number | bigint): number[] {
  let v = BigInt(n);
  const out: number[] = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    out.push(byte);
  } while (v > 0n);
  return out;
}

export const int = (field: number, value: number | bigint) => [...varint((field << 3) | 0), ...varint(value)];

export function len(field: number, payload: number[] | string): number[] {
  const bytes = typeof payload === "string" ? [...Buffer.from(payload, "utf8")] : payload;
  return [...varint((field << 3) | 2), ...varint(bytes.length), ...bytes];
}

/** Unix ms for a local date and hour, matching how the reader renders it. */
export function ms(date: string, hour: number): number {
  return new Date(`${date}T${String(hour).padStart(2, "0")}:00:00`).getTime();
}

interface Vote {
  voter?: string;
  selected: number[];
  at: number;
}

function vote(v: Vote): number[] {
  return [
    ...v.selected.flatMap((i) => int(1, i)),
    ...int(2, v.at - 500),
    ...len(3, `STANZA${v.at}`),
    ...(v.voter ? len(4, v.voter) : []),
    ...int(5, v.at),
    ...int(6, 2),
  ];
}

export function pollBlob(poll: {
  question: string;
  options: string[];
  selectable: number;
  votes: Vote[];
  own?: Vote;
}): Uint8Array {
  const body = [
    ...len(2, poll.question),
    ...poll.options.flatMap((o) => len(3, len(1, o))),
    ...int(4, poll.selectable),
    ...poll.votes.flatMap((v) => len(5, vote(v))),
    ...(poll.own ? len(6, vote(poll.own)) : []),
    ...int(7, 0),
    ...len(8, int(1, 16805469572098291984n)),
  ];
  // A delivery receipt ahead of the poll, as in the real blob: field 2 is not votes.
  const receipt = len(2, [...len(1, [1, 2, 3]), ...len(9, [...int(1, 0), ...int(2, 4)])]);
  return Uint8Array.from([...receipt, ...len(8, body)]);
}

export const SELF = { jid: "972500000900@s.whatsapp.net", lid: "900@lid" };

/** Poll ids (ZWAMESSAGE.Z_PK), named for what each one exercises. */
export const POLLS = {
  single: 20,
  multiple: 21,
  noInfo: 22,
  noPollRecord: 23,
  direct: 24,
  noVotes: 25,
  garbled: 26,
  empty: 27,
  ownerAliases: 28,
} as const;

export function buildPollStore(options: { withSelf?: boolean; withSelfMapping?: boolean } = {}): string {
  const dir = buildStore();
  const db = new DatabaseSync(join(dir, CHAT_DB));
  const withSelfMapping = options.withSelfMapping ?? true;

  db.prepare(
    "INSERT INTO ZWACHATSESSION " +
      "(Z_PK, ZPARTNERNAME, ZSESSIONTYPE, ZCONTACTJID, ZLASTMESSAGEDATE, ZARCHIVED, ZHIDDEN) " +
      "VALUES (6, 'Building Committee', 1, 'bldg@g.us', ?, 0, 0)",
  ).run(cd("2026-09-20"));

  const member = db.prepare(
    "INSERT INTO ZWAGROUPMEMBER (Z_PK, ZMEMBERJID, ZCHATSESSION, ZISACTIVE, ZISADMIN) VALUES (?,?,6,?,?)",
  );
  member.run(60, SELF.lid, Number(withSelfMapping), 1);
  member.run(61, SELF.jid, Number(!withSelfMapping), 0);
  member.run(62, "111@lid", 1, 0); // Ada Lovelace, contact
  member.run(63, "222@lid", 1, 0); // Yossi, push name only
  member.run(64, "333@lid", 1, 0); // nobody knows
  member.run(65, "972500000555@s.whatsapp.net", 1, 0); // Dana Cohen, votes as 555@lid
  member.run(66, "666@lid", 0, 0); // voted, then left
  member.run(67, "777@lid", 1, 0); // Noa, never voted

  db.prepare("INSERT INTO ZWAPROFILEPUSHNAME (ZJID, ZPUSHNAME) VALUES ('777@lid', 'Noa')").run();
  db.prepare("INSERT INTO ZWAPROFILEPUSHNAME (ZJID, ZPUSHNAME) VALUES ('666@lid', 'Gone Gil')").run();

  const info = db.prepare("INSERT INTO ZWAMESSAGEINFO (Z_PK, ZMESSAGE, ZRECEIPTINFO) VALUES (?,?,?)");
  const msg = db.prepare(
    `INSERT INTO ZWAMESSAGE
       (Z_PK, ZISFROMME, ZCHATSESSION, ZMESSAGEDATE, ZFROMJID, ZTEXT, ZMESSAGETYPE, ZMESSAGEINFO, ZSTANZAID)
     VALUES (?,?,?,?,?,NULL,46,?,?)`,
  );
  const poll = (id: number, chat: number, date: string, blob: Uint8Array | null) => {
    if (blob) info.run(id + 100, id, blob);
    msg.run(id, 1, chat, cd(date), chat === 6 ? "bldg@g.us" : "972500000555@s.whatsapp.net", blob ? id + 100 : null, `POLL${id}`);
  };

  const day = "2026-09-01";
  poll(
    POLLS.single,
    6,
    day,
    pollBlob({
      question: "Approve the roof repair?",
      options: ["Yes", "No"],
      selectable: 1,
      votes: [
        // Ada changes her mind: the later entry is her current vote, whatever the order.
        { voter: "111@lid", selected: [1], at: ms(day, 11) },
        { voter: "111@lid", selected: [0], at: ms(day, 10) },
        // Withdrawn: on record, nothing selected.
        { voter: "222@lid", selected: [], at: ms(day, 12) },
        // Dana's member row is a phone JID; the vote names her @lid.
        { voter: "555@lid", selected: [0], at: ms(day, 13) },
        { voter: "333@lid", selected: [1], at: ms(day, 14) },
        { voter: "666@lid", selected: [0], at: ms(day, 15) },
      ],
      own: { selected: [0], at: ms(day, 16) },
    }),
  );

  const later = "2026-09-10";
  poll(
    POLLS.multiple,
    6,
    later,
    pollBlob({
      question: "Which evenings suit you?",
      options: ["Mon", "Tue", "Wed"],
      selectable: 0,
      votes: [
        { voter: "111@lid", selected: [0, 2], at: ms(later, 9) },
        { voter: "222@lid", selected: [1], at: ms(later, 10) },
        // The same person under both identifiers: one voter, latest entry wins.
        { voter: "972500000222@s.whatsapp.net", selected: [1, 2], at: ms(later, 11) },
        { voter: "333@lid", selected: [0, 1, 2], at: ms(later, 12) },
      ],
    }),
  );

  poll(POLLS.noInfo, 6, "2026-09-12", null);
  // Message info that holds only receipts, no poll record.
  info.run(POLLS.noPollRecord + 100, POLLS.noPollRecord, Uint8Array.from(len(2, len(1, [1, 2]))));
  msg.run(POLLS.noPollRecord, 0, 6, cd("2026-09-13"), "bldg@g.us", POLLS.noPollRecord + 100, "POLL23");

  poll(
    POLLS.direct,
    2,
    "2026-09-14",
    pollBlob({ question: "Dinner Friday?", options: ["Yes", "No"], selectable: 1, votes: [{ voter: "555@lid", selected: [0], at: ms("2026-09-14", 9) }] }),
  );
  poll(POLLS.noVotes, 6, "2026-09-15", pollBlob({ question: "Paint the lobby?", options: ["Yes", "No"], selectable: 1, votes: [] }));
  poll(POLLS.garbled, 6, "2026-09-16", Uint8Array.from([0x42, 0x7f, 0x01]));
  poll(POLLS.empty, 6, "2026-09-17", Uint8Array.from(len(8, [])));
  poll(POLLS.ownerAliases, 6, "2026-09-18", pollBlob({
    question: "Replace the lights?",
    options: ["Yes", "No"],
    selectable: 1,
    votes: [{ voter: SELF.jid, selected: [0], at: ms("2026-09-18", 9) }],
    own: { selected: [1], at: ms("2026-09-18", 10) },
  }));
  db.close();

  if (withSelfMapping) {
    const lid = new DatabaseSync(join(dir, LID_DB));
    lid.prepare("INSERT INTO ZWAZACCOUNT (ZPHONENUMBER, ZIDENTIFIER) VALUES ('972500000900', '900@lid')").run();
    lid.close();
  }

  if (options.withSelf ?? true) writeFileSync(join(dir, SELF_FILE), JSON.stringify(SELF));
  return dir;
}
