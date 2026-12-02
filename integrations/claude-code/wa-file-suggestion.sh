#!/usr/bin/env bash
#
# Claude Code `fileSuggestion` provider: completes WhatsApp chat names at the
# `@` prompt, behind a `wa:` prefix.
#
#   @wa:סן   ->  סן מרטין 19, דיירים סן מרטין 19-21, ...
#   @src/db  ->  matching project paths
#
# `#` would be the natural trigger, but it is hardcoded in the CLI for Slack
# channels with no extension point, so `@` plus a prefix is the closest thing
# that actually exists.
#
# Wire it up in settings.json:
#   { "fileSuggestion": { "type": "command", "command": "<path to this file>" } }
#
# This runs on every keystroke, so it talks to sqlite3 directly when available.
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

# The final dot preserves trailing newlines through shell command substitution.
if [[ -z "$input" && $# -gt 0 ]]; then
  query="$1"
elif command -v jq >/dev/null 2>&1; then
  query=$(printf '%s' "$input" | jq -ej '(.query // .prefix // .input // .partial) | strings' 2>/dev/null && printf .) || exit 0
  query=${query%.}
else
  query=$(printf '%s' "$input" | node -e '
    const { readFileSync } = require("node:fs");
    try {
      const { query, prefix, input, partial } = JSON.parse(readFileSync(0, "utf8"));
      const value = query ?? prefix ?? input ?? partial;
      if (typeof value === "string") process.stdout.write(value);
      else process.exitCode = 1;
    } catch {
      process.exitCode = 1;
    }
  ' 2>/dev/null && printf .) || exit 0
  query=${query%.}
fi

project_files() {
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git ls-files -z --cached --others --exclude-standard --deduplicate
  else
    find . -name .git -prune -o \( -type f -o -type l \) -print0
  fi
}

suggest_files() (
  cd -- "${CLAUDE_PROJECT_DIR:-$PWD}" || exit 0
  shopt -s nocasematch
  local path count=0
  while IFS= read -r -d '' path; do
    path=${path#./}
    if [[ "$path" == *"${query#./}"* && "$path" != *$'\n'* && -e "$path" ]]; then
      printf '%s\n' "$path"
      count=$((count + 1))
      [[ "$count" -lt 15 ]] || break
    fi
  done < <(project_files)
)

case "$query" in
  wa:*|WA:*) ;;
  *)
    suggest_files
    exit 0
    ;;
esac

term="${query#*:}"
[[ -f "$DB" ]] || exit 0
[[ "$LIMIT" =~ ^[1-9][0-9]*$ ]] || exit 0

if command -v sqlite3 >/dev/null 2>&1; then
  # Double single quotes inside the SQL string literal.
  sql_term=${term//\'/\'\'}
  sqlite3 "file:${DB}?mode=ro" \
    "PRAGMA temp_store=MEMORY;
     SELECT ZPARTNERNAME FROM ZWACHATSESSION
      WHERE ZLASTMESSAGEDATE IS NOT NULL
        AND ZPARTNERNAME IS NOT NULL AND ZPARTNERNAME <> ''
        AND ZPARTNERNAME LIKE '%${sql_term}%'
      ORDER BY (COALESCE(ZARCHIVED,0) | COALESCE(ZHIDDEN,0)) ASC,
               ZLASTMESSAGEDATE DESC
      LIMIT ${LIMIT};" 2>/dev/null
else
  wa complete -n "$LIMIT" -- "$term" 2>/dev/null
fi
