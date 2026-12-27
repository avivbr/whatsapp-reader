import type { DatabaseSync } from "node:sqlite";

/**
 * Resolve phone numbers to the names WhatsApp knows them by.
 *
 * The bridge is lid.ZWAZACCOUNT, which maps a phone number to the @lid privacy
 * identifier used in group messages. Without it, anyone absent from the address
 * book is unreachable: their name only exists as a push name keyed by @lid.
 *
 * ZWAZACCOUNT.ZDISPLAYNAME looks useful and is not -- it holds a masked number
 * ("+972*******20"), not a name.
 */

export interface PersonMatch {
  number: string;
  found: boolean;
  contactName: string | null;
  pushName: string | null;
  chatTitle: string | null;
  bestName: string | null;
  lid: string | null;
}

const digits = (value: string) => value.replace(/\D/g, "");

export function resolvePhone(db: DatabaseSync, rawNumber: string): PersonMatch {
  const number = digits(rawNumber);
  const jid = `${number}@s.whatsapp.net`;

  const lidRow = db
    .prepare("SELECT ZIDENTIFIER i FROM lid.ZWAZACCOUNT WHERE ZPHONENUMBER = ? LIMIT 1")
    .get(number) as { i?: string } | undefined;
  const lid = lidRow?.i ?? null;

  const text = (row: Record<string, unknown> | undefined, key: string): string | null => {
    const value = row?.[key];
    return typeof value === "string" && value !== "" ? value : null;
  };

  // Address book, tried by JID, then normalised phone, then @lid.
  const contact =
    text(
      db
        .prepare(
          "SELECT ZFULLNAME n FROM contacts.ZWAADDRESSBOOKCONTACT " +
            "WHERE ZFULLNAME <> '' AND ZWHATSAPPID = ? LIMIT 1",
        )
        .get(jid) as Record<string, unknown> | undefined,
      "n",
    ) ??
    text(
      db
        .prepare(
          "SELECT ZFULLNAME n FROM contacts.ZWAADDRESSBOOKCONTACT " +
            "WHERE ZFULLNAME <> '' AND replace(replace(ZPHONENUMBER,'+',''),'-','') = ? LIMIT 1",
        )
        .get(number) as Record<string, unknown> | undefined,
      "n",
    ) ??
    (lid
      ? text(
          db
            .prepare(
              "SELECT ZFULLNAME n FROM contacts.ZWAADDRESSBOOKCONTACT " +
                "WHERE ZFULLNAME <> '' AND ZLID = ? LIMIT 1",
            )
            .get(lid) as Record<string, unknown> | undefined,
          "n",
        )
      : null);

  const pushFor = (key: string) =>
    text(
      db
        .prepare("SELECT ZPUSHNAME n FROM ZWAPROFILEPUSHNAME WHERE ZJID = ? AND ZPUSHNAME <> '' LIMIT 1")
        .get(key) as Record<string, unknown> | undefined,
      "n",
    );
  const pushName = pushFor(jid) ?? (lid ? pushFor(lid) : null);

  const titleFor = (key: string) =>
    text(
      db
        .prepare(
          "SELECT ZPARTNERNAME n FROM ZWACHATSESSION " +
            "WHERE ZSESSIONTYPE = 0 AND ZCONTACTJID = ? AND ZPARTNERNAME <> '' LIMIT 1",
        )
        .get(key) as Record<string, unknown> | undefined,
      "n",
    );
  const chatTitle = titleFor(jid) ?? (lid ? titleFor(lid) : null);

  const bestName = contact ?? pushName ?? chatTitle ?? null;
  return { number, found: bestName !== null, contactName: contact, pushName, chatTitle, bestName, lid };
}

export function resolvePhones(db: DatabaseSync, numbers: readonly string[]): PersonMatch[] {
  return numbers.map((n) => resolvePhone(db, n));
}

/**
 * Who a JID is: the person behind a @lid or a phone JID, with both identifiers
 * filled in where lid.ZWAZACCOUNT links them.
 *
 * The same person can appear under either form -- a vote recorded against a
 * @lid, a group membership row against the phone JID -- so callers comparing
 * people should compare `key`, never the raw jid.
 */
export interface JidIdentity {
  jid: string;
  /** The @lid if known, else the jid: one stable key per person. */
  key: string;
  lid: string | null;
  phone: string | null;
  name: string | null;
  nameSource: "contact" | "pushName" | null;
}

export function resolveJid(db: DatabaseSync, jid: string): JidIdentity {
  const [local = "", domain = ""] = jid.split("@");
  let lid: string | null = null;
  let phone: string | null = null;

  if (domain === "lid") {
    lid = jid;
    const row = db
      .prepare("SELECT ZPHONENUMBER p FROM lid.ZWAZACCOUNT WHERE ZIDENTIFIER = ? LIMIT 1")
      .get(jid) as { p?: string } | undefined;
    phone = row?.p ? digits(row.p) || null : null;
  } else if (domain === "s.whatsapp.net") {
    // A device-qualified JID ("972...:12@s.whatsapp.net") names the same person.
    phone = digits(local.split(":")[0] ?? "") || null;
    if (phone) {
      const row = db
        .prepare("SELECT ZIDENTIFIER i FROM lid.ZWAZACCOUNT WHERE ZPHONENUMBER = ? LIMIT 1")
        .get(phone) as { i?: string } | undefined;
      lid = row?.i || null;
    }
  }
  const phoneJid = phone ? `${phone}@s.whatsapp.net` : null;

  const first = (sql: string, ...keys: Array<string | null>): string | null => {
    for (const key of keys) {
      if (!key) continue;
      const row = db.prepare(sql).get(key) as { n?: unknown } | undefined;
      if (typeof row?.n === "string" && row.n !== "") return row.n;
    }
    return null;
  };

  const contact =
    first("SELECT ZFULLNAME n FROM contacts.ZWAADDRESSBOOKCONTACT WHERE ZFULLNAME <> '' AND ZLID = ? LIMIT 1", lid) ??
    first(
      "SELECT ZFULLNAME n FROM contacts.ZWAADDRESSBOOKCONTACT WHERE ZFULLNAME <> '' AND ZWHATSAPPID = ? LIMIT 1",
      phoneJid,
    ) ??
    first(
      "SELECT ZFULLNAME n FROM contacts.ZWAADDRESSBOOKCONTACT " +
        "WHERE ZFULLNAME <> '' AND replace(replace(ZPHONENUMBER,'+',''),'-','') = ? LIMIT 1",
      phone,
    );
  const pushName = contact
    ? null
    : first("SELECT ZPUSHNAME n FROM ZWAPROFILEPUSHNAME WHERE ZJID = ? AND ZPUSHNAME <> '' LIMIT 1", lid, phoneJid, jid);

  return {
    jid,
    key: lid ?? jid,
    lid,
    phone,
    name: contact ?? pushName,
    nameSource: contact ? "contact" : pushName ? "pushName" : null,
  };
}

/** Your own identifiers, as `wa snapshot` records them. */
export interface Identity {
  jid: string | null;
  lid: string | null;
}

export interface People {
  /** null when the snapshot does not record who you are. */
  me: JidIdentity | null;
  identify: (jid: string) => JidIdentity;
}

/**
 * resolveJid through a per-request cache -- the same few people recur across a
 * group's members, voters and reactors -- with every form of your own identity
 * collapsed to one. The snapshot identifies the owner even when the local LID
 * mapping is absent.
 */
export function peopleResolver(db: DatabaseSync, self: Identity | null | undefined): People {
  const cache = new Map<string, JidIdentity>();
  const lookup = (jid: string): JidIdentity => {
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
  const identify = (rawJid: string): JidIdentity => {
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
