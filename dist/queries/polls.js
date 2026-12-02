                                                

import {             ProtobufError, decodeMessage, int, text } from "../protobuf.js";
import { POLL_MESSAGE_TYPE, SENDER_JOINS, SENDER_SQL, formatLocalMillis, tsSql } from "../schema.js";
import { resolveChat } from "./chats.js";
import { applyWindow } from "./messages.js";
import {                   resolveJid } from "./people.js";
import {            PollNotFoundError } from "./types.js";

/**
 * Polls, and who voted for what.
 *
 * A poll is a ZWAMESSAGE row of type 46 with ZTEXT NULL; nothing about it is in
 * a column. There are no poll or vote tables, and votes are not messages. The
 * whole poll -- question, options, and every voter's *current* selection --
 * is protobuf inside ZWAMESSAGEINFO.ZRECEIPTINFO, the same blob that carries
 * delivery receipts. Field numbers were established empirically across every
 * poll in a real store; nothing here is from documentation.
 *
 *   ZRECEIPTINFO
 *     2   repeated  delivery/read receipts -- not votes
 *     8   message   the poll
 *       2   string    question
 *       3   repeated  option { 1: string name }; vote indices count from 0 in this order
 *       4   varint    selectable options: 1 = single choice, 0 = unlimited
 *       5   repeated  vote from someone else (below)
 *       6   message   your own vote: same shape, with no voter field
 *
 *   vote
 *     1   repeated varint   selected option indices; none at all = vote withdrawn
 *     2   varint            sender timestamp, Unix ms
 *     3   string            stanza id of the vote message
 *     4   string            voter: @lid or phone JID
 *     5   varint            server timestamp, Unix ms
 *     6   varint            unknown (0/1/2); deliberately not interpreted
 *
 * WhatsApp rewrites a voter's entry when they change or withdraw a vote, so a
 * store holds one entry per voter and no history. Should one person ever appear
 * twice -- including once as a @lid and once as a phone JID -- the later entry
 * wins, which is what "current selection" means.
 *
 * ZMEDIAITEM.ZMETADATA on a poll looks promising and is not: it holds the
 * 32-byte poll encryption secret and nothing readable.
 */

const RECEIPT_POLL = 8;
const POLL_QUESTION = 2;
const POLL_OPTION = 3;
const POLL_SELECTABLE = 4;
const POLL_VOTE = 5;
const POLL_OWN_VOTE = 6;
const OPTION_NAME = 1;
const VOTE_OPTION = 1;
const VOTE_SENT_MS = 2;
const VOTE_VOTER = 4;
const VOTE_SERVER_MS = 5;

                           
                     
                     
 

                   
                       
                     
                          
 

                      
                          
                    
                     
                   
                          
 

                                                                             

function parseVote(bytes            )          {
  const fields = decodeMessage(bytes);
  const at = int(fields.find((f) => f.field === VOTE_SERVER_MS)) ?? int(fields.find((f) => f.field === VOTE_SENT_MS));
  return {
    voter: text(fields.find((f) => f.field === VOTE_VOTER)),
    selected: fields.filter((f) => f.field === VOTE_OPTION && f.wire === 0).map((f) => Number(f.int)),
    atMillis: at,
  };
}

function parsePoll(receiptInfo                   )         {
  if (!receiptInfo) {
    return { ok: false, reason: "no poll payload is stored for this message (ZWAMESSAGEINFO missing)" };
  }
  let top         ;
  try {
    top = decodeMessage(receiptInfo);
  } catch (err) {
    if (err instanceof ProtobufError) return { ok: false, reason: `poll payload could not be decoded: ${err.message}` };
    throw err;
  }
  const pollField = top.find((f) => f.field === RECEIPT_POLL && f.bytes);
  if (!pollField?.bytes) {
    return { ok: false, reason: "the message info holds no poll record" };
  }
  try {
    const poll = decodeMessage(pollField.bytes);
    const options = poll
      .filter((f) => f.field === POLL_OPTION && f.bytes)
      .map((f) => text(decodeMessage(f.bytes ).find((o) => o.field === OPTION_NAME)) ?? "");
    if (!options.some(Boolean)) {
      return { ok: false, reason: "the poll record contains no readable options" };
    }
    const own = poll.find((f) => f.field === POLL_OWN_VOTE && f.bytes);
    return {
      ok: true,
      poll: {
        question: text(poll.find((f) => f.field === POLL_QUESTION)),
        options,
        selectable: int(poll.find((f) => f.field === POLL_SELECTABLE)) ?? 0,
        votes: poll.filter((f) => f.field === POLL_VOTE && f.bytes).map((f) => parseVote(f.bytes )),
        ownVote: own?.bytes ? parseVote(own.bytes) : null,
      },
    };
  } catch (err) {
    if (err instanceof ProtobufError) return { ok: false, reason: `poll record could not be decoded: ${err.message}` };
    throw err;
  }
}

const POLL_SELECT = `
  SELECT m.Z_PK id, m.ZSTANZAID stanza, ${tsSql("m.ZMESSAGEDATE")} date,
         ${SENDER_SQL} sender, i.ZRECEIPTINFO receipt
  FROM ZWAMESSAGE m
  ${SENDER_JOINS}
  LEFT JOIN ZWAMESSAGEINFO i ON i.Z_PK = m.ZMESSAGEINFO
  WHERE m.ZCHATSESSION = ? AND m.ZMESSAGETYPE = ${POLL_MESSAGE_TYPE}
`;

                           
             
                          
               
                 
                                                                                         
                                      
                  
                          
                           
                                 
                                                       
                               
 

function toInfo(row                         , parsed        )           {
  const base = {
    id: Number(row["id"]),
    stanzaId: (row["stanza"]                 ) ?? null,
    date: row["date"]          ,
    sender: row["sender"]          ,
  };
  if (!parsed.ok) {
    return {
      ...base,
      status: "unavailable",
      reason: parsed.reason,
      question: null,
      options: null,
      multipleChoice: null,
      maxSelections: null,
    };
  }
  const { selectable } = parsed.poll;
  return {
    ...base,
    status: "available",
    question: parsed.poll.question,
    options: parsed.poll.options,
    multipleChoice: selectable !== 1,
    maxSelections: selectable > 0 ? selectable : null,
  };
}

function blob(value         )                    {
  return value instanceof Uint8Array ? value : null;
}

                                               
                                                                            
                              
 

                                   
                             
                             
                             
                         
 

export function listPolls(
  db              ,
  chat        ,
  options                   = {},
)                                       {
  const { since, until, limit = 50 } = options;
  const target = resolveChat(db, chat);
  const params                      = [target.id];
  let sql = applyWindow(POLL_SELECT, params, { since, until });
  sql += " ORDER BY m.ZMESSAGEDATE DESC LIMIT ?";
  params.push(limit);

  const rows = db.prepare(sql).all(...params)                                  ;
  const identities = pollIdentities(db, options.self);
  const polls = rows.reverse().map((row) => {
    const parsed = parsePoll(blob(row["receipt"]));
    const uniqueVoters = parsed.ok ? currentVotes(parsed.poll, identities).active.length : null;
    return { ...toInfo(row, parsed), uniqueVoters };
  });
  return { chat: target, polls };
}

                        
                                                                                      
                     
                     
                       
                      
                                                   
                
                                                                              
                     
                            
                         
                                                                             
                                                               
 

                           
              
                     
                       
                      
                                                   
                
                 
                                               
                        
 

                                   
                
               
                     
                  
 

                         
     
                          
                                  
                                                                                                
                           
                                                                                                  
                              
                                                                  
                         
                                
                                                                                
                               
                         
     
                                              

                          
     
                          
                            
                                                                                          
                            
                   
     
                                              

                             
             
                 
                       
                        
                                                            
                          
 

const MEMBERS_NOTE =
  "Group membership as stored locally. It is not a roster of who is entitled or " +
  "required to vote, and one household may be represented by several members.";

                       
                          
                
                     
                          
 

/** The snapshot identifies the owner even when the local LID mapping is absent. */
function pollIdentities(db              , self                             ) {
  const cache = new Map                     ();
  const lookup = (jid        )              => {
    const cached = cache.get(jid);
    if (cached) return cached;
    const identity = resolveJid(db, jid);
    cache.set(jid, identity);
    return identity;
  };
  const lid = self?.lid ? lookup(self.lid) : null;
  const jid = self?.jid ? lookup(self.jid) : null;
  const preferred = lid ?? jid;
  const me = preferred ? { ...preferred, phone: jid?.phone ?? preferred.phone } : null;
  const identify = (rawJid        )              => {
    const identity = lookup(rawJid);
    if (me && (
      identity.key === lid?.key ||
      identity.key === jid?.key ||
      (me.phone && identity.phone === me.phone)
    )) return me;
    return identity;
  };
  return { me, identify };
}

/** Key for your own vote when the snapshot does not say who you are. */
const UNKNOWN_SELF = "(me)";

/**
 * Collapse raw entries to one current vote per person.
 *
 * `me` lets your own entry -- which has no voter field -- share a key with your
 * membership row. Without it your vote is still counted, under UNKNOWN_SELF.
 */
function currentVotes(
  poll            ,
  { me, identify }                                   ,
)                                                      {

  const latest = new Map                     ();
  const consider = (key        , vote             ) => {
    const prior = latest.get(key);
    if (!prior || (vote.atMillis ?? 0) >= (prior.atMillis ?? 0)) latest.set(key, vote);
  };

  for (const raw of poll.votes) {
    if (!raw.voter) continue;
    const identity = identify(raw.voter);
    consider(identity.key, {
      who: identity,
      isMe: identity.key === me?.key,
      selected: raw.selected,
      atMillis: raw.atMillis,
    });
  }
  if (poll.ownVote) {
    consider(me?.key ?? UNKNOWN_SELF, {
      who: me,
      isMe: true,
      selected: poll.ownVote.selected,
      atMillis: poll.ownVote.atMillis,
    });
  }

  const all = [...latest.values()];
  return {
    active: all.filter((v) => v.selected.length > 0),
    withdrawn: all.filter((v) => v.selected.length === 0),
  };
}

                     
                        
                  
                 
 

/** Membership rows for a chat, merged per person: active wins over a stale former row. */
function chatMembers(
  db              ,
  chatId        ,
  identify                                               ,
)                         {
  const rows = db
    .prepare(
      "SELECT ZMEMBERJID jid, ZISACTIVE active, ZISADMIN admin FROM ZWAGROUPMEMBER " +
        "WHERE ZCHATSESSION = ? AND ZMEMBERJID IS NOT NULL AND ZMEMBERJID <> ''",
    )
    .all(chatId)                                                                       ;

  const members = new Map                   ();
  for (const row of rows) {
    const identity = identify(row.jid);
    const prior = members.get(identity.key);
    const active = Boolean(row.active);
    if (!prior || (active && !prior.active)) {
      members.set(identity.key, { identity, active, admin: Boolean(row.admin) || Boolean(prior?.admin) });
    }
  }
  return members;
}

/**
 * Find a poll by its local id (ZWAMESSAGE.Z_PK, as `listPolls` reports it) or
 * its stanza id, within one chat.
 */
export function readPoll(
  db              ,
  chat        ,
  pollId        ,
  options                             = {},
)             {
  const target = resolveChat(db, chat);
  const byNumber = /^\d+$/.test(pollId);
  const row = db
    .prepare(`${POLL_SELECT} AND ${byNumber ? "m.Z_PK" : "m.ZSTANZAID"} = ?`)
    .get(target.id, byNumber ? Number(pollId) : pollId)                                       ;
  if (!row) {
    throw new PollNotFoundError(`No poll ${JSON.stringify(pollId)} in ${target.name}; list them with \`wa polls\``);
  }

  const parsed = parsePoll(blob(row["receipt"]));
  const poll = toInfo(row, parsed);
  const identities = pollIdentities(db, options.self);
  const { me, identify } = identities;

  if (!parsed.ok) {
    return {
      chat: target,
      poll,
      results: { status: "unavailable", reason: parsed.reason },
      members: { status: "unavailable", reason: "poll results are unavailable, so non-voters cannot be told apart" },
      selfIdentified: me !== null,
    };
  }

  const members = target.kind === "group" ? chatMembers(db, target.id, identify) : new Map                   ();
  const membershipKnown = members.size > 0;
  const { options: names } = parsed.poll;
  const { active, withdrawn } = currentVotes(parsed.poll, identities);
  const warnings           = [];

  const toVoter = (vote             )        => {
    const id = vote.who;
    const member = id ? members.get(id.key) : undefined;
    return {
      jid: id?.jid ?? null,
      lid: id?.lid ?? null,
      phone: id?.phone ?? null,
      name: vote.isMe ? "Me" : (id?.name ?? null),
      nameSource: vote.isMe ? "me" : (id?.nameSource ?? null),
      isMe: vote.isMe,
      selected: vote.selected,
      selectedOptions: vote.selected.map((i) => names[i] ?? `(option ${i})`),
      votedAt: vote.atMillis === null ? null : formatLocalMillis(vote.atMillis),
      membership: !membershipKnown
        ? "unknown"
        : member
          ? member.active
            ? "active"
            : "former"
          : vote.isMe && !id
            ? "unknown"
            : "not-a-member",
    };
  };

  const byOption                     = names.map((name, index) => ({ index, name, selections: 0, voters: [] }));
  const voters = active.map(toVoter);
  for (const voter of voters) {
    for (const index of voter.selected) {
      const option = byOption[index];
      if (option) {
        option.selections += 1;
        option.voters.push(voter);
      } else {
        warnings.push(`${voter.name ?? voter.jid ?? "a voter"} selected option ${index}, which the poll does not have`);
      }
    }
  }
  const { selectable } = parsed.poll;
  if (selectable > 0 && voters.some((v) => v.selected.length > selectable)) {
    warnings.push(`a voter has more selections than the poll allows (${selectable})`);
  }

  const timestamps = [...active, ...withdrawn].map((v) => v.atMillis).filter((t)              => t !== null);

  let memberReport              ;
  if (target.kind !== "group") {
    memberReport = { status: "unavailable", reason: `${target.name} is not a group chat` };
  } else if (!membershipKnown) {
    memberReport = { status: "unavailable", reason: "no membership is stored locally for this group" };
  } else {
    const votedKeys = new Set(active.map((v) => v.who?.key ?? UNKNOWN_SELF));
    const withdrewKeys = new Set(withdrawn.map((v) => v.who?.key ?? UNKNOWN_SELF));
    const nonVoters             = [];
    for (const [key, member] of members) {
      if (!member.active || votedKeys.has(key)) continue;
      const isMe = key === me?.key;
      const id = member.identity;
      nonVoters.push({
        jid: id.jid,
        lid: id.lid,
        phone: id.phone,
        name: isMe ? "Me" : id.name,
        nameSource: isMe ? "me" : id.nameSource,
        isMe,
        admin: member.admin,
        withdrewVote: withdrewKeys.has(key),
      });
    }
    let note = MEMBERS_NOTE;
    if (!me) {
      note +=
        " The snapshot does not record which member is you, so your own membership row " +
        "cannot be matched to your vote and may be listed here; run `wa snapshot` to record it.";
    }
    memberReport = {
      status: "available",
      activeMembers: [...members.values()].filter((m) => m.active).length,
      nonVoters,
      note,
    };
  }

  return {
    chat: target,
    poll,
    results: {
      status: "available",
      options: byOption,
      uniqueVoters: voters.length,
      totalSelections: byOption.reduce((sum, o) => sum + o.selections, 0),
      withdrawn: withdrawn.map(toVoter),
      lastUpdate: timestamps.length > 0 ? formatLocalMillis(Math.max(...timestamps)) : null,
      unresolvedVoters: voters.filter((v) => !v.isMe && v.name === null).length,
      warnings,
    },
    members: memberReport,
    selfIdentified: me !== null,
  };
}
