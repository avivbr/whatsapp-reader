/**
 * Snapshotting and read-only access to the WhatsApp for Mac store.
 *
 * Nothing here touches the network or the WhatsApp protocol. The live container
 * is only ever read from, and every query runs against a snapshot so WhatsApp
 * itself can keep writing while we work.
 */

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const CONTAINER = join(
  homedir(),
  "Library",
  "Group Containers",
  "group.net.whatsapp.WhatsApp.shared",
);

/** Media paths stored in the database are relative to this directory. */
export const MEDIA_ROOT = join(CONTAINER, "Message");

/**
 * Where snapshots live.
 *
 * A per-user directory rather than one beside the code: when installed globally
 * the code sits in node_modules, which is the wrong place for a copy of someone's
 * message history and may not even be writable.
 *
 * Override with WA_DATA_DIR to put it on an external disk, or to point tests at
 * a fixture.
 */
export const DATA_DIR =
  process.env["WA_DATA_DIR"] ??
  join(homedir(), "Library", "Application Support", "whatsapp-reader");

export const CHAT_DB = "ChatStorage.sqlite";
export const CONTACTS_DB = "ContactsV2.sqlite";
/**
 * Maps phone numbers to the @lid privacy identifiers used in group messages,
 * which is the only route to a name for someone not in the address book.
 */
export const LID_DB = "LID.sqlite";

export const SNAPSHOT_DBS = [CHAT_DB, CONTACTS_DB, LID_DB] as const;

/**
 * The signed-in account's own identifiers, extracted at snapshot time.
 *
 * No table in the three databases marks which group member is you: your
 * ZWAGROUPMEMBER rows look like everyone else's. WhatsApp keeps your JID and
 * @lid only in its preferences plist, so the snapshot copies out those two
 * values -- and nothing else from that file -- into a small JSON beside the
 * databases.
 */
export const SELF_FILE = "self.json";

const PREFERENCES = join(CONTAINER, "Library", "Preferences", "group.net.whatsapp.WhatsApp.shared.plist");

export interface OwnIdentity {
  jid: string | null;
  lid: string | null;
}

export class SnapshotMissingError extends Error {}

/**
 * Copy the live databases into `dest`, folding each write-ahead log in.
 *
 * Safe to run while WhatsApp is open. Reading the live store directly is not an
 * option: it runs in WAL mode, and a read-only connection to a WAL database
 * still needs to create the -shm shared-memory index, which fails against
 * WhatsApp's container unless you pass immutable=1 and accept torn reads.
 */
export function snapshot(dest: string = DATA_DIR): string {
  if (!existsSync(join(CONTAINER, CHAT_DB))) {
    throw new SnapshotMissingError(
      `${CHAT_DB} not found in ${CONTAINER}. ` +
        "Is WhatsApp for Mac installed and linked to your account?",
    );
  }
  mkdirSync(dest, { recursive: true });

  for (const name of SNAPSHOT_DBS) {
    const stem = name.replace(/\.sqlite$/, "");

    // Copy the database and its write-ahead log, but never the -shm: it is a
    // rebuildable index into the WAL, and a stale one blocks recovery, which
    // presents as a database whose tables all read as empty.
    for (const suffix of ["", "-wal"]) {
      const src = join(CONTAINER, `${stem}.sqlite${suffix}`);
      if (!existsSync(src)) continue;
      const target = join(dest, `${stem}.sqlite${suffix}`);
      if (existsSync(target)) chmodSync(target, 0o600);
      copyFileSync(src, target);
    }
    rmSync(join(dest, `${stem}.sqlite-shm`), { force: true });

    const copied = join(dest, `${stem}.sqlite`);
    if (!existsSync(copied)) continue;

    const db = new DatabaseSync(copied);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.exec("PRAGMA journal_mode=DELETE");
    db.close();
    rmSync(join(dest, `${stem}.sqlite-wal`), { force: true });
    chmodSync(copied, 0o400);
  }

  const self = readOwnIdentity();
  const selfPath = join(dest, SELF_FILE);
  if (existsSync(selfPath)) chmodSync(selfPath, 0o600);
  if (self) {
    writeFileSync(selfPath, JSON.stringify(self));
    chmodSync(selfPath, 0o400);
  } else {
    rmSync(selfPath, { force: true });
  }
  return dest;
}

/**
 * Pull the two identity keys out of WhatsApp's binary plist with macOS's own
 * plutil, reading only. Returns null rather than failing the snapshot: the
 * identity improves poll results, it is not needed to read messages.
 */
function readOwnIdentity(): OwnIdentity | null {
  if (!existsSync(PREFERENCES)) return null;
  const extract = (key: string): string | null => {
    try {
      const value = execFileSync("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", PREFERENCES], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      return value === "" ? null : value;
    } catch {
      return null;
    }
  };
  const jid = extract("OwnJabberID");
  const lid = extract("lid");
  return jid || lid ? { jid, lid } : null;
}

/** The identity recorded by the last snapshot, or null if it could not be read. */
export function ownIdentity(dataDir: string = DATA_DIR): OwnIdentity | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dataDir, SELF_FILE), "utf8")) as Partial<OwnIdentity>;
    const jid = typeof parsed.jid === "string" ? parsed.jid : null;
    const lid = typeof parsed.lid === "string" ? parsed.lid : null;
    return jid || lid ? { jid, lid } : null;
  } catch {
    return null;
  }
}

/** Open the snapshot read-only, with contacts and lid attached. */
export function openSnapshot(dataDir: string = DATA_DIR): DatabaseSync {
  const chat = join(dataDir, CHAT_DB);
  if (!existsSync(chat)) {
    throw new SnapshotMissingError(`No snapshot at ${chat}. Run \`wa snapshot\` first.`);
  }

  const db = new DatabaseSync(chat, { readOnly: true });

  // Keep sort and GROUP BY scratch space in memory rather than in a temp file.
  // Agents often run this inside a sandbox that permits reads but no writes at
  // all (Codex's read-only mode, for one), and there any query needing a temp
  // B-tree — `stats` groups 166k rows by year — fails with a bare
  // "disk I/O error" that points nowhere near the real cause.
  db.exec("PRAGMA temp_store = MEMORY");

  // Attach as empty in-memory stands-ins when absent, so the sender-resolution
  // joins stay valid rather than failing the whole query.
  const contacts = join(dataDir, CONTACTS_DB);
  if (existsSync(contacts)) {
    db.exec(`ATTACH DATABASE 'file:${contacts}?mode=ro' AS contacts`);
  } else {
    db.exec("ATTACH DATABASE ':memory:' AS contacts");
    db.exec(
      "CREATE TABLE contacts.ZWAADDRESSBOOKCONTACT " +
        "(ZFULLNAME TEXT, ZLID TEXT, ZWHATSAPPID TEXT, ZPHONENUMBER TEXT)",
    );
  }

  const lid = join(dataDir, LID_DB);
  if (existsSync(lid)) {
    db.exec(`ATTACH DATABASE 'file:${lid}?mode=ro' AS lid`);
  } else {
    db.exec("ATTACH DATABASE ':memory:' AS lid");
    db.exec("CREATE TABLE lid.ZWAZACCOUNT (ZPHONENUMBER TEXT, ZIDENTIFIER TEXT)");
  }

  return db;
}

/** Seconds since the snapshot was taken, or null if there isn't one. */
export function snapshotAgeSeconds(dataDir: string = DATA_DIR): number | null {
  const chat = join(dataDir, CHAT_DB);
  if (!existsSync(chat)) return null;
  return (Date.now() - statSync(chat).mtimeMs) / 1000;
}

/**
 * Resolve a ZMEDIALOCALPATH to an absolute path, if the file was downloaded.
 *
 * `root` defaults to WhatsApp's own media directory and exists so tests can
 * point at a synthetic tree instead.
 */
export function mediaPath(relative: string, root: string = MEDIA_ROOT): string | null {
  if (!relative) return null;
  const candidate = join(root, relative);
  return existsSync(candidate) ? candidate : null;
}
