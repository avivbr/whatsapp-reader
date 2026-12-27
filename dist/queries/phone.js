                                                

import { resolveChat } from "./chats.js";
import { resolveJid } from "./people.js";
                                       

/**
 * The phone number behind a direct chat: the reverse of resolvePhone.
 *
 * ZWACHATSESSION.ZCONTACTJID is either a phone JID, whose local part is the
 * number, or a @lid, whose digits look like a number and are not one. A @lid
 * is only ever translated through a stored mapping: lid.ZWAZACCOUNT, or the
 * address book row that carries both identifiers. Without one the answer is
 * "unavailable".
 */
                              
             
                                                                                 
                       
                                                            
                                                                                  
                                                   
                  
 

export function chatPhone(db              , term        )              {
  const chat = resolveChat(db, term);
  if (chat.kind !== "direct") {
    return {
      chat,
      phone: null,
      status: "not-a-direct-chat",
      source: null,
      reason: `${chat.name} is a ${chat.kind} chat, which has no phone number of its own`,
    };
  }

  const row = db.prepare("SELECT ZCONTACTJID jid FROM ZWACHATSESSION WHERE Z_PK = ?").get(chat.id)     
                       
   ;
  const jid = row.jid ?? "";
  const isLid = jid.endsWith("@lid");

  const known = resolveJid(db, jid).phone;
  if (known) {
    return { chat, phone: `+${known}`, status: "available", source: isLid ? "lidMapping" : "chat" };
  }

  if (isLid) {
    const contact = db
      .prepare(
        "SELECT ZWHATSAPPID id FROM contacts.ZWAADDRESSBOOKCONTACT " +
          "WHERE ZLID = ? AND ZWHATSAPPID LIKE '%@s.whatsapp.net' LIMIT 1",
      )
      .get(jid)                              ;
    const viaContact = contact ? resolveJid(db, contact.id).phone : null;
    if (viaContact) return { chat, phone: `+${viaContact}`, status: "available", source: "contact" };
  }

  return {
    chat,
    phone: null,
    status: "unavailable",
    source: null,
    reason: isLid
      ? "the chat is identified only by a @lid, and no mapping to a phone number is stored locally"
      : "no phone number is stored for this chat",
  };
}
