#!/usr/bin/env bash
#
# Claude Code `fileSuggestion` provider: completes WhatsApp chat names at the
# `@` prompt, behind a `wa:` prefix.
#
#   @wa:סן   ->  סן מרטין 19, דיירים סן מרטין 19-21, ...
#   @src/db  ->  left to Claude Code's own file completion
#
# `#` would be the natural trigger, but it is hardcoded in the CLI for Slack
# channels with no extension point, so `@` plus a prefix is the closest thing
# that actually exists.
#
# Wire it up in settings.json:
#   { "fileSuggestion": { "type": "command", "command": "<path to this file>" } }
#
# This runs on every keystroke, so it talks to sqlite3 directly (~5ms) rather
# than shelling out to `wa complete` (~36ms, nearly all of it Node starting).
# `wa complete` remains the canonical implementation and the one under test;
# test/suggestion.test.ts asserts this query returns exactly what it returns, so
# the two cannot drift apart unnoticed.
#
# Set WA_SUGGEST_DEBUG to a file path to capture what Claude Code actually sends.

set -uo pipefail

DATA_DIR="${WA_DATA_DIR:-$HOME/Library/Application Support/whatsapp-reader}"
DB="$DATA_DIR/ChatStorage.sqlite"
LIMIT="${WA_SUGGEST_LIMIT:-15}"

input=$(cat)

if [[ -n "${WA_SUGGEST_DEBUG:-}" ]]; then
  { printf '=== %s\nargv: %s\nstdin: %s\n' "$(date -Iseconds)" "$*" "$input"; } \
    >> "$WA_SUGGEST_DEBUG" 2>/dev/null || true
fi

# Extract the query without spawning a JSON parser -- python3 alone would cost
# five times the query itself. Accepts {"query":"..."} and a few likely aliases.
# -E, not -n alone: BSD sed has no \| alternation in basic regexes, and this
# ships for macOS only, so BSD sed is the one that matters.
query=$(printf '%s' "$input" |
  sed -nE 's/.*"(query|prefix|input|partial)"[[:space:]]*:[[:space:]]*"([^"]*)".*/\2/p' |
  head -1)
[[ -z "$query" && $# -gt 0 ]] && query="$1"

case "$query" in
  wa:*|WA:*) ;;
  *)
    # Not ours. Emit nothing and let Claude Code fall back to file completion.
    exit 0
    ;;
esac

term="${query#*:}"
[[ -f "$DB" ]] || exit 0

# Double single quotes so the term cannot terminate the SQL string literal.
# Deliberately unquoted: "${t//\'/\'\'}" leaves literal backslashes in bash,
# which produces malformed SQL. The sed above matches [^"]* so an escaped quote
# cannot reach here in the first place.
term=${term//\'/\'\'}

if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "file:${DB}?mode=ro" \
    "PRAGMA temp_store=MEMORY;
     SELECT ZPARTNERNAME FROM ZWACHATSESSION
      WHERE ZLASTMESSAGEDATE IS NOT NULL
        AND ZPARTNERNAME IS NOT NULL AND ZPARTNERNAME <> ''
        AND ZPARTNERNAME LIKE '%${term}%'
      ORDER BY (COALESCE(ZARCHIVED,0) | COALESCE(ZHIDDEN,0)) ASC,
               ZLASTMESSAGEDATE DESC
      LIMIT ${LIMIT};" 2>/dev/null
else
  wa complete "$term" -n "$LIMIT" 2>/dev/null
fi
