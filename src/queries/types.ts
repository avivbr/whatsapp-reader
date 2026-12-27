import type { ReactionBrief } from "./reactions.ts";

/** Shared result shapes and errors for the query layer. */

export interface Chat {
  id: number;
  name: string;
  kind: string;
  messages: number;
  last: string | null;
}

export interface Message {
  /** ZWAMESSAGE.Z_PK: what `wa reactions <chat> <id>` takes. */
  id: number;
  date: string;
  chat: string;
  sender: string;
  kind: string;
  text: string | null;
  media: string | null;
  starred: boolean;
  /** Current reactions, grouped by emoji. Present only on `wa read` messages that have any. */
  reactions?: ReactionBrief[];
}

export class ChatNotFoundError extends Error {}

export class PollNotFoundError extends Error {}

export class MessageNotFoundError extends Error {}

export class AmbiguousChatError extends Error {
  readonly matches: string[];
  constructor(term: string, matches: string[]) {
    const shown = matches.slice(0, 8).join(", ");
    super(
      `${matches.length} chats match ${JSON.stringify(term)}: ${shown}` +
        (matches.length > 8 ? "…" : ""),
    );
    this.matches = matches;
  }
}
