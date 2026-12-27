                                                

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

                              
                 
                 
                             
                          
                           
                          
                     
 

const digits = (value        ) => value.replace(/\D/g, "");

export function resolvePhone(db              , rawNumber        )              {
  const number = digits(rawNumber);
  const jid = `${number}@s.whatsapp.net`;

  const lidRow = db
    .prepare("SELECT ZIDENTIFIER i FROM lid.ZWAZACCOUNT WHERE ZPHONENUMBER = ? LIMIT 1")
    .get(number)                              ;
  const lid = lidRow?.i ?? null;

  const text = (row                                     , key        )                => {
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
        .get(jid)                                       ,
      "n",
    ) ??
    text(
      db
        .prepare(
          "SELECT ZFULLNAME n FROM contacts.ZWAADDRESSBOOKCONTACT " +
            "WHERE ZFULLNAME <> '' AND replace(replace(ZPHONENUMBER,'+',''),'-','') = ? LIMIT 1",
        )
        .get(number)                                       ,
      "n",
    ) ??
    (lid
      ? text(
          db
            .prepare(
              "SELECT ZFULLNAME n FROM contacts.ZWAADDRESSBOOKCONTACT " +
                "WHERE ZFULLNAME <> '' AND ZLID = ? LIMIT 1",
            )
            .get(lid)                                       ,
          "n",
        )
      : null);

  const pushFor = (key        ) =>
    text(
      db
        .prepare("SELECT ZPUSHNAME n FROM ZWAPROFILEPUSHNAME WHERE ZJID = ? AND ZPUSHNAME <> '' LIMIT 1")
        .get(key)                                       ,
      "n",
    );
  const pushName = pushFor(jid) ?? (lid ? pushFor(lid) : null);

  const titleFor = (key        ) =>
    text(
      db
        .prepare(
          "SELECT ZPARTNERNAME n FROM ZWACHATSESSION " +
            "WHERE ZSESSIONTYPE = 0 AND ZCONTACTJID = ? AND ZPARTNERNAME <> '' LIMIT 1",
        )
        .get(key)                                       ,
      "n",
    );
  const chatTitle = titleFor(jid) ?? (lid ? titleFor(lid) : null);

  const bestName = contact ?? pushName ?? chatTitle ?? null;
  return { number, found: bestName !== null, contactName: contact, pushName, chatTitle, bestName, lid };
}

export function resolvePhones(db              , numbers                   )                {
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
                              
              
                                                                    
              
                     
                       
                      
                                            
 

export function resolveJid(db              , jid        )              {
  const [local = "", domain = ""] = jid.split("@");
  let lid                = null;
  let phone                = null;

  if (domain === "lid") {
    lid = jid;
    const row = db
      .prepare("SELECT ZPHONENUMBER p FROM lid.ZWAZACCOUNT WHERE ZIDENTIFIER = ? LIMIT 1")
      .get(jid)                              ;
    phone = row?.p ? digits(row.p) || null : null;
  } else if (domain === "s.whatsapp.net") {
    // A device-qualified JID ("972...:12@s.whatsapp.net") names the same person.
    phone = digits(local.split(":")[0] ?? "") || null;
    if (phone) {
      const row = db
        .prepare("SELECT ZIDENTIFIER i FROM lid.ZWAZACCOUNT WHERE ZPHONENUMBER = ? LIMIT 1")
        .get(phone)                              ;
      lid = row?.i || null;
    }
  }
  const phoneJid = phone ? `${phone}@s.whatsapp.net` : null;

  const first = (sql        , ...keys                      )                => {
    for (const key of keys) {
      if (!key) continue;
      const row = db.prepare(sql).get(key)                               ;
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
                           
                     
                     
 

                         
                                                            
                         
                                         
 

/**
 * resolveJid through a per-request cache -- the same few people recur across a
 * group's members, voters and reactors -- with every form of your own identity
 * collapsed to one. The snapshot identifies the owner even when the local LID
 * mapping is absent.
 */
export function peopleResolver(db              , self                             )         {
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
