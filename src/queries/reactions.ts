import type { DatabaseSync } from "node:sqlite";

import { ProtobufError, decodeMessage, int, text } from "../protobuf.ts";
import { SENDER_JOINS, SENDER_SQL, type Window, applyWindow, formatLocalMillis, messageTypeLabel, tsSql } from "../schema.ts";
import { resolveChat } from "./chats.ts";
import { type JidIdentity, identify } from "./people.ts";
import type { Identity } from "./polls.ts";
import { type Chat, MessageNotFoundError } from "./types.ts";

/**
 * Reactions, and who reacted with what.
 *
 * Like poll votes, reactions are not messages and have no table. They sit in
 * the reacted-to message's ZWAMESSAGEINFO.ZRECEIPTINFO protobuf, next to its
 * delivery receipts. Field numbers were established empirically across ~40k
 * reactions in a real store; nothing here is from documentation.
 *
 *   ZRECEIPTINFO
 *     7   message   reactions
 *       1   repeated  reaction from someone else
 *         1   string    stanza id of the reaction itself -- not of the message
 *         2   string    reactor: @lid or phone JID
 *         3   string    the emoji; absent = reaction removed
 *         4   varint    timestamp, Unix ms
 *         5,6,7 varint  unknown (0/1/2, 1, 0/1); deliberately not interpreted
 *       2   message   your own reaction: no reactor field, and shifted by one
 *         1   string    stanza id
 *         2   string    the emoji; absent = reaction removed
 *         3   varint    timestamp, Unix ms
 *
 * WhatsApp rewrites a person's entry when they change or remove their
 * reaction, so there is one entry per person and no history. Should one person
 * appear twice -- once as a @lid and once as a phone JID -- the later entry wins.
 *
 * Your own reactions are stored unreliably: in the store this was built against,
 * others' reactions reach back years while yours begin only months ago. A
 * missing reaction from you is not evidence that you did not react.
 */

const RECEIPT_REACTIONS = 7;
const OTHER = 1;
const OWN = 2;
const OTHER_REACTOR = 2;
const OTHER_EMOJI = 3;
const OTHER_MS = 4;
const OWN_EMOJI = 2;
const OWN_MS = 3;

/** The tag byte of field 7, length-delimited: a cheap SQL prefilter, not proof. */
const REACTIONS_TAG = "X'3A'";

export const REACTIONS_NOTE =
  "Each person's current reaction; removed reactions are listed separately. " +
  "WhatsApp for Mac stores your own reactions unreliably, so a missing reaction " +
  "from you is not evidence that you did not react.";

interface RawReaction {
  /** null for your own entry, which names no reactor. */
  reactor: string | null;
  emoji: string | null;
  atMillis: number | null;
}

type Parsed = { ok: true; entries: RawReaction[] } | { ok: false; reason: string };

function parseEntry(kind: number, bytes: Uint8Array): RawReaction {
  const fields = decodeMessage(bytes);
  const get = (n: number) => fields.find((f) => f.field === n);
  const emoji = text(get(kind === OWN ? OWN_EMOJI : OTHER_EMOJI));
  return {
    reactor: kind === OWN ? null : text(get(OTHER_REACTOR)),
    emoji: emoji ? emoji : null,
    atMillis: int(get(kind === OWN ? OWN_MS : OTHER_MS)),
  };
}

/** An absent blob or a blob without field 7 means no reactions, not unavailable. */
function parseReactions(receiptInfo: Uint8Array | null): Parsed {
  if (!receiptInfo) return { ok: true, entries: [] };
  try {
    const blocks = decodeMessage(receiptInfo).filter((f) => f.field === RECEIPT_REACTIONS && f.bytes);
    const entries: RawReaction[] = [];
    for (const block of blocks) {
      for (const f of decodeMessage(block.bytes!)) {
        if ((f.field === OTHER || f.field === OWN) && f.bytes) entries.push(parseEntry(f.field, f.bytes));
      }
    }
    return { ok: true, entries };
  } catch (err) {
    if (err instanceof ProtobufError) return { ok: false, reason: `reactions could not be decoded: ${err.message}` };
    throw err;
  }
}

export interface Reactor {
  /** null only for your own reaction when the snapshot has no record of your identity. */
  jid: string | null;
  lid: string | null;
  phone: string | null;
  name: string | null;
  nameSource: "me" | "contact" | "pushName" | null;
  isMe: boolean;
  reactedAt: string | null;
}

export interface ReactionGroup {
  emoji: string;
  count: number;
  reactors: Reactor[];
}

export interface Reactions {
  /** People with a current reaction. */
  total: number;
  /** One group per emoji, most used first. */
  groups: ReactionGroup[];
  /** Reacted, then removed it; they hold no current reaction. */
  removed: Reactor[];
}

/** Key for your own reaction when the snapshot does not say who you are. */
const UNKNOWN_SELF = "(me)";

interface Current {
  who: JidIdentity | null;
  isMe: boolean;
  emoji: string | null;
  atMillis: number | null;
}

function summarize(
  db: DatabaseSync,
  entries: RawReaction[],
  me: JidIdentity | null,
  cache: Map<string, JidIdentity>,
): Reactions {
  const latest = new Map<string, Current>();
  const consider = (key: string, entry: Current) => {
    const prior = latest.get(key);
    if (!prior || (entry.atMillis ?? 0) >= (prior.atMillis ?? 0)) latest.set(key, entry);
  };
  for (const raw of entries) {
    if (raw.reactor) {
      const who = identify(db, raw.reactor, cache);
      consider(who.key, { who, isMe: who.key === me?.key, emoji: raw.emoji, atMillis: raw.atMillis });
    } else {
      consider(me?.key ?? UNKNOWN_SELF, { who: me, isMe: true, emoji: raw.emoji, atMillis: raw.atMillis });
    }
  }

  const toReactor = (c: Current): Reactor => ({
    jid: c.who?.jid ?? null,
    lid: c.who?.lid ?? null,
    phone: c.who?.phone ?? null,
    name: c.isMe ? "Me" : (c.who?.name ?? null),
    nameSource: c.isMe ? "me" : (c.who?.nameSource ?? null),
    isMe: c.isMe,
    reactedAt: c.atMillis === null ? null : formatLocalMillis(c.atMillis),
  });

  const byEmoji = new Map<string, Current[]>();
  const removed: Current[] = [];
  for (const c of latest.values()) {
    if (c.emoji === null) removed.push(c);
    else byEmoji.set(c.emoji, [...(byEmoji.get(c.emoji) ?? []), c]);
  }
  const earliest = (cs: Current[]) => Math.min(...cs.map((c) => c.atMillis ?? Infinity));
  const byTime = (a: Current, b: Current) => (a.atMillis ?? 0) - (b.atMillis ?? 0);
  const groups = [...byEmoji]
    .sort(([, a], [, b]) => b.length - a.length || earliest(a) - earliest(b))
    .map(([emoji, cs]) => ({ emoji, count: cs.length, reactors: cs.sort(byTime).map(toReactor) }));

  return {
    total: groups.reduce((sum, g) => sum + g.count, 0),
    groups,
    removed: removed.sort(byTime).map(toReactor),
  };
}

/** How `wa read` shows reactions: enough to read, not the full identity record. */
export interface ReactionBrief {
  emoji: string;
  count: number;
  by: string[];
}

export function reactorLabel(r: Pick<Reactor, "name" | "phone" | "jid">): string {
  return r.name ?? (r.phone ? `+${r.phone}` : (r.jid ?? "?"));
}

/**
 * Brief reactions for one message's receipt blob, or undefined when it has
 * none. Undecodable blobs also yield undefined: `wa reactions` reports those.
 */
export function briefReactions(
  db: DatabaseSync,
  receiptInfo: Uint8Array | null,
  me: JidIdentity | null,
  cache: Map<string, JidIdentity>,
): ReactionBrief[] | undefined {
  const parsed = parseReactions(receiptInfo);
  if (!parsed.ok || parsed.entries.length === 0) return undefined;
  const { groups } = summarize(db, parsed.entries, me, cache);
  if (groups.length === 0) return undefined;
  return groups.map((g) => ({ emoji: g.emoji, count: g.count, by: g.reactors.map(reactorLabel) }));
}

/** Your identity resolved once, so your own reaction shares a key with your @lid. */
export function selfIdentity(
  db: DatabaseSync,
  self: Identity | null | undefined,
  cache: Map<string, JidIdentity>,
): JidIdentity | null {
  const jid = self?.lid ?? self?.jid ?? null;
  return jid ? identify(db, jid, cache) : null;
}

export function blob(value: unknown): Uint8Array | null {
  return value instanceof Uint8Array ? value : null;
}

export interface ReactedMessage {
  id: number;
  stanzaId: string | null;
  date: string;
  sender: string;
  kind: string;
  text: string | null;
}

const MESSAGE_SELECT = `
  SELECT m.Z_PK id, m.ZSTANZAID stanza, ${tsSql("m.ZMESSAGEDATE")} date,
         ${SENDER_SQL} sender, m.ZMESSAGETYPE kind, m.ZTEXT text, i.ZRECEIPTINFO receipt
  FROM ZWAMESSAGE m
  ${SENDER_JOINS}
  LEFT JOIN ZWAMESSAGEINFO i ON i.Z_PK = m.ZMESSAGEINFO
`;

function toMessage(row: Record<string, unknown>): ReactedMessage {
  return {
    id: Number(row["id"]),
    stanzaId: (row["stanza"] as string | null) ?? null,
    date: row["date"] as string,
    sender: row["sender"] as string,
    kind: messageTypeLabel(Number(row["kind"])),
    text: (row["text"] as string | null) ?? null,
  };
}

export interface ListReactionsOptions extends Window {
  limit?: number | undefined;
  self?: Identity | null | undefined;
}

export interface ListReactionsResult {
  chat: Chat;
  messages: Array<ReactedMessage & { reactions: Reactions }>;
  /** Messages whose reaction data could not be decoded, so they could not be listed. */
  undecodable: number;
  selfIdentified: boolean;
  note: string;
}

/** The most recent messages in a chat that carry a current reaction, oldest first. */
export function listReactions(db: DatabaseSync, chat: string, options: ListReactionsOptions = {}): ListReactionsResult {
  const { limit = 30, since, until } = options;
  const target = resolveChat(db, chat);
  const cache = new Map<string, JidIdentity>();
  const me = selfIdentity(db, options.self, cache);

  // Scan cheaply -- id and blob only -- and resolve senders for the hits alone.
  // The tag-byte prefilter skips blobs that cannot contain field 7.
  const params: (string | number)[] = [target.id];
  let sql = applyWindow(
    `SELECT m.Z_PK id, i.ZRECEIPTINFO receipt FROM ZWAMESSAGE m
     JOIN ZWAMESSAGEINFO i ON i.Z_PK = m.ZMESSAGEINFO
     WHERE m.ZCHATSESSION = ? AND instr(i.ZRECEIPTINFO, ${REACTIONS_TAG}) > 0`,
    params,
    { since, until },
  );
  sql += " ORDER BY m.ZMESSAGEDATE DESC";

  const hits = new Map<number, Reactions>();
  let undecodable = 0;
  for (const row of db.prepare(sql).iterate(...params) as Iterable<{ id: number; receipt: unknown }>) {
    const parsed = parseReactions(blob(row.receipt));
    if (!parsed.ok) {
      undecodable += 1;
      continue;
    }
    if (parsed.entries.length === 0) continue;
    const reactions = summarize(db, parsed.entries, me, cache);
    if (reactions.total === 0) continue;
    hits.set(Number(row.id), reactions);
    if (hits.size >= limit) break;
  }

  const ids = [...hits.keys()];
  const rows =
    ids.length === 0
      ? []
      : (db
          .prepare(`${MESSAGE_SELECT} WHERE m.Z_PK IN (${ids.map(() => "?").join(",")}) ORDER BY m.ZMESSAGEDATE`)
          .all(...ids) as Array<Record<string, unknown>>);

  return {
    chat: target,
    messages: rows.map((row) => ({ ...toMessage(row), reactions: hits.get(Number(row["id"]))! })),
    undecodable,
    selfIdentified: me !== null,
    note: REACTIONS_NOTE,
  };
}

export type ReactionReport = ({ status: "available" } & Reactions) | { status: "unavailable"; reason: string };

export interface MessageReactionsResult {
  chat: Chat;
  message: ReactedMessage;
  reactions: ReactionReport;
  selfIdentified: boolean;
  note: string;
}

/**
 * One message's reactions, found by its local id (ZWAMESSAGE.Z_PK, as `wa read`
 * and `wa reactions` report it) or its stanza id, within one chat.
 */
export function readReactions(
  db: DatabaseSync,
  chat: string,
  messageId: string,
  options: { self?: Identity | null | undefined } = {},
): MessageReactionsResult {
  const target = resolveChat(db, chat);
  const byNumber = /^\d+$/.test(messageId);
  const row = db
    .prepare(`${MESSAGE_SELECT} WHERE m.ZCHATSESSION = ? AND ${byNumber ? "m.Z_PK" : "m.ZSTANZAID"} = ?`)
    .get(target.id, byNumber ? Number(messageId) : messageId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new MessageNotFoundError(`No message ${JSON.stringify(messageId)} in ${target.name}`);
  }

  const cache = new Map<string, JidIdentity>();
  const me = selfIdentity(db, options.self, cache);
  const parsed = parseReactions(blob(row["receipt"]));
  return {
    chat: target,
    message: toMessage(row),
    reactions: parsed.ok
      ? { status: "available", ...summarize(db, parsed.entries, me, cache) }
      : { status: "unavailable", reason: parsed.reason },
    selfIdentified: me !== null,
    note: REACTIONS_NOTE,
  };
}
