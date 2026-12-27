/**
 * Reactions layered onto the poll fixture, encoded the way WhatsApp stores them:
 * field 7 of ZWAMESSAGEINFO.ZRECEIPTINFO, field numbers as documented in
 * src/queries/reactions.ts. It reuses the poll fixture's people -- the
 * "Building Committee" group, its contacts, push names and the account owner.
 */

import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { CHAT_DB } from "../src/db.ts";
import { cd } from "./fixture.ts";
import { buildPollStore, int, len, ms } from "./poll-fixture.ts";

interface Reaction {
  /** Omitted for your own reaction, which WhatsApp stores without a reactor. */
  reactor?: string;
  /** Omitted when the reaction was removed. */
  emoji?: string;
  at: number;
}

function entry(r: Reaction): number[] {
  if (r.reactor === undefined) {
    // Your own: no reactor, so emoji and timestamp shift down by one field.
    return [...len(1, `OWN${r.at}`), ...(r.emoji ? len(2, r.emoji) : []), ...int(3, r.at), ...int(4, 1), ...int(7, 0)];
  }
  return [
    ...len(1, `RX${r.at}`),
    ...len(2, r.reactor),
    ...(r.emoji ? len(3, r.emoji) : []),
    ...int(4, r.at),
    ...int(5, 1),
    ...int(7, 1),
  ];
}

export function reactionBlob(reactions: Reaction[]): Uint8Array {
  const body = reactions.flatMap((r) => len(r.reactor === undefined ? 2 : 1, entry(r)));
  // Delivery receipts first, as in a real blob, and the trailing varints every row carries.
  const receipt = len(2, [...len(1, [1, 2, 3]), ...len(9, [...int(1, 0), ...int(2, 4)])]);
  return Uint8Array.from([...receipt, ...int(3, 1), ...int(4, 1), ...len(7, body)]);
}

/** Message ids (ZWAMESSAGE.Z_PK), named for what each one exercises. */
export const MSGS = {
  popular: 30,
  changed: 31,
  allRemoved: 32,
  plain: 33,
  receiptsOnly: 34,
  garbled: 35,
  later: 36,
} as const;

const DAY = "2026-10-01";

export function buildReactionStore(options: { withSelf?: boolean } = {}): string {
  const dir = buildPollStore(options);
  const db = new DatabaseSync(join(dir, CHAT_DB));
  const info = db.prepare("INSERT INTO ZWAMESSAGEINFO (Z_PK, ZMESSAGE, ZRECEIPTINFO) VALUES (?,?,?)");
  const msg = db.prepare(
    `INSERT INTO ZWAMESSAGE
       (Z_PK, ZISFROMME, ZCHATSESSION, ZGROUPMEMBER, ZMESSAGEDATE, ZFROMJID, ZTEXT, ZMESSAGETYPE, ZMESSAGEINFO, ZSTANZAID)
     VALUES (?,?,6,?,?,'bldg@g.us',?,0,?,?)`,
  );
  const add = (id: number, member: number | null, date: string, text: string, blob: Uint8Array | null) => {
    if (blob) info.run(id + 100, id, blob);
    msg.run(id, member === null ? 1 : 0, member, cd(date) + id, text, blob ? id + 100 : null, `MSG${id}`);
  };

  add(
    MSGS.popular,
    62,
    DAY,
    "The roof is fixed",
    reactionBlob([
      { reactor: "222@lid", emoji: "👍", at: ms(DAY, 10) },
      { reactor: "111@lid", emoji: "❤️", at: ms(DAY, 11) },
      { reactor: "333@lid", emoji: "👍", at: ms(DAY, 9) },
      // A saved-by-phone contact reacting under their phone JID.
      { reactor: "972500000555@s.whatsapp.net", emoji: "👍", at: ms(DAY, 12) },
      // A flag is two regional indicators, not one pictograph: must survive intact.
      { reactor: "777@lid", emoji: "🇮🇱", at: ms(DAY, 13) },
      { emoji: "🙏", at: ms(DAY, 14) },
    ]),
  );
  add(
    MSGS.changed,
    null,
    DAY,
    "Meeting moved to Thursday",
    reactionBlob([
      // Yossi changes his reaction; the same person under both identifiers.
      { reactor: "972500000222@s.whatsapp.net", emoji: "😮", at: ms(DAY, 16) },
      { reactor: "222@lid", emoji: "👍", at: ms(DAY, 15) },
      // Ada reacted, then took it back.
      { reactor: "111@lid", at: ms(DAY, 17) },
      // An entry for you under your own @lid, older than your own-reaction record.
      { reactor: "900@lid", emoji: "😂", at: ms(DAY, 15) },
      { emoji: "👍", at: ms(DAY, 18) },
    ]),
  );
  add(MSGS.allRemoved, 63, DAY, "Typo, ignore", reactionBlob([{ reactor: "111@lid", at: ms(DAY, 19) }]));
  add(MSGS.plain, 62, DAY, "No one reacted to this", null);
  add(MSGS.receiptsOnly, 62, DAY, "Delivered, no reactions", Uint8Array.from(len(2, len(1, [1, 2]))));
  add(MSGS.garbled, 62, DAY, "Corrupt receipt", Uint8Array.from([0x3a, 0x7f, 0x01]));
  add(
    MSGS.later,
    64,
    "2026-10-05",
    "Next week's agenda",
    reactionBlob([{ reactor: "111@lid", emoji: "👍", at: ms("2026-10-05", 9) }]),
  );
  db.close();
  return dir;
}
