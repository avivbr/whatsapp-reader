import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { CHAT_DB, LID_DB, openSnapshot } from "../src/db.ts";
import { chatPhone } from "../src/queries/phone.ts";
import { AmbiguousChatError, ChatNotFoundError } from "../src/queries/types.ts";
import { buildStore, cd } from "./fixture.ts";

let dir: string;
let db: DatabaseSync;

/** Direct chats keyed by @lid, one per way a mapping can be present or missing. */
before(() => {
  dir = buildStore();
  const chat = new DatabaseSync(join(dir, CHAT_DB));
  const session = chat.prepare(
    "INSERT INTO ZWACHATSESSION (Z_PK, ZPARTNERNAME, ZSESSIONTYPE, ZCONTACTJID, ZLASTMESSAGEDATE) VALUES (?,?,?,?,?)",
  );
  const msg = chat.prepare("INSERT INTO ZWAMESSAGE (Z_PK, ZCHATSESSION, ZMESSAGEDATE, ZTEXT) VALUES (?,?,?,'hi')");
  for (const [id, name, type, jid] of [
    [40, "Yossi Mapped", 0, "222@lid"],
    [41, "Unmapped Uri", 0, "972500000777@lid"], // digits shaped exactly like a phone number
    [42, "Contact Only", 0, "444@lid"], // in the address book, absent from ZWAZACCOUNT
    [43, "Hidden Hila", 0, "888@lid"], // account row exists, number withheld
    [44, "No Jid", 0, null],
    [45, "My Status", 3, "222@lid.status"],
  ] as const) {
    session.run(id, name, type, jid, cd("2026-09-01"));
    msg.run(id + 100, id, cd("2026-09-01"));
  }
  chat.close();
  const lid = new DatabaseSync(join(dir, LID_DB));
  lid.prepare("INSERT INTO ZWAZACCOUNT (ZPHONENUMBER, ZIDENTIFIER) VALUES (NULL, '888@lid')").run();
  lid.close();
  db = openSnapshot(dir);
});
after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("chatPhone", () => {
  const brief = (term: string) => {
    const { phone, status, source } = chatPhone(db, term);
    return [phone, status, source];
  };

  it("reads the number off a phone-JID chat, by name or chat id", () => {
    assert.deepEqual(brief("Dana Cohen"), ["+972500000555", "available", "chat"]);
    assert.deepEqual(chatPhone(db, "2"), chatPhone(db, "Dana Cohen"));
  });

  it("translates a @lid chat through the stored mapping", () => {
    assert.deepEqual(brief("Yossi Mapped"), ["+972500000222", "available", "lidMapping"]);
  });

  it("falls back to an address book row holding both identifiers", () => {
    assert.deepEqual(brief("Contact Only"), ["+972500000555", "available", "contact"]);
  });

  it("is unavailable without a mapping, and never offers the @lid digits", () => {
    for (const name of ["Unmapped Uri", "Hidden Hila", "No Jid"]) {
      assert.deepEqual(brief(name), [null, "unavailable", null], name);
    }
    assert.doesNotMatch(JSON.stringify(chatPhone(db, "Unmapped Uri")), /972500000777/);
  });

  it("tells groups and other non-direct chats apart from a missing number", () => {
    const r = chatPhone(db, "1");
    assert.deepEqual([r.phone, r.status, r.chat.kind], [null, "not-a-direct-chat", "group"]);
    assert.deepEqual(brief("My Status"), [null, "not-a-direct-chat", null]);
  });

  it("keeps the usual handling of ambiguous and unknown names", () => {
    assert.throws(() => chatPhone(db, "Famil"), AmbiguousChatError);
    assert.throws(() => chatPhone(db, "Nobody Here"), ChatNotFoundError);
  });
});

describe("wa phone (CLI)", () => {
  const wa = (...args: string[]) => {
    const r = spawnSync("node", ["--no-warnings", join(import.meta.dirname, "..", "src", "cli.ts"), ...args], {
      encoding: "utf8",
      env: { ...process.env, WA_DATA_DIR: dir },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  it("emits JSON for a found and an unavailable number, both exit 0", () => {
    const found = wa("phone", "Dana Cohen", "--json");
    assert.equal(found.status, 0, found.stderr);
    assert.equal(JSON.parse(found.stdout).phone, "+972500000555");
    const missing = wa("phone", "41", "--json");
    assert.equal(missing.status, 0, missing.stderr);
    const parsed = JSON.parse(missing.stdout);
    assert.deepEqual([parsed.phone, parsed.status], [null, "unavailable"]);
  });

  it("renders the number, or why there is none", () => {
    assert.match(wa("phone", "Dana Cohen").stdout, /^Dana Cohen: \+972500000555\n$/);
    assert.match(wa("phone", "Unmapped Uri").stdout, /unavailable: .*no mapping/);
    assert.match(wa("phone", "Family").stdout, /group chat/);
  });

  it("exits 1 with candidates on an ambiguous name, and on a missing argument", () => {
    const r = wa("phone", "Famil", "--json");
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /chats match "Famil": .*Family Reunion/);
    assert.equal(wa("phone").status, 1);
  });

  it("does not add phone numbers to chats or read", () => {
    for (const args of [["chats", "Dana", "--json"], ["read", "Dana Cohen", "--json"]]) {
      assert.doesNotMatch(wa(...args).stdout, /972500000555/);
    }
  });
});
