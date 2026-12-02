#!/usr/bin/env bash
# refresh-claude-creds.sh — mirror the host's live Claude OAuth credential file
# into a small dedicated directory that other containers (or other hosts) can
# mount or replicate.
#
# Why this exists:
#   ~/.claude/.credentials.json is rotated by rename when the OAuth token
#   refreshes, which orphans any single-FILE bind mount (stale inode → silent
#   LLM failures). Consumers instead mount the DIRECTORY ~/.claude-creds, and
#   this script keeps that directory's copy current. ~/.claude itself can grow
#   to many GB of session state, so we sync one file, not the tree.
#
#   The write is atomic (tmp + mv) so a consumer that mounts the directory
#   always sees a complete file, and a file-sync tool sees one clean event.
#
# Usage (host user crontab, every minute):
#   * * * * *  $HOME/projects/janus/scripts/refresh-claude-creds.sh
#
# Optional remote push: set CLAUDE_CREDS_PUSH_HOST to an ssh host alias to also
# rsync the copy to CLAUDE_CREDS_PUSH_DIR on that host (key-based ssh only).

set -euo pipefail

SRC="${CLAUDE_CREDS_SRC:-$HOME/.claude/.credentials.json}"
DST_DIR="${CLAUDE_CREDS_DIR:-$HOME/.claude-creds}"
DST="$DST_DIR/.credentials.json"

# Optional push target: keep a remote host's copy fresh over ssh/rsync.
# One-directional single-file push, so no sync daemon is needed on this host.
# Empty (the default) disables the push.
PUSH_HOST="${CLAUDE_CREDS_PUSH_HOST:-}"
PUSH_DIR="${CLAUDE_CREDS_PUSH_DIR:-.claude-creds}"   # relative = remote home
PUSH_OWNER="${CLAUDE_CREDS_PUSH_OWNER:-1000:1000}"
SENT="$DST_DIR/.last-pushed"   # sha256 of the last copy successfully pushed

# Nothing to do if the source isn't there (e.g. logged out) — don't clobber a
# previously-good copy with nothing.
[[ -f "$SRC" ]] || exit 0

mkdir -p "$DST_DIR"
chmod 700 "$DST_DIR"

# 1. Refresh the local dedicated copy atomically, only when the content changed.
if [[ ! -f "$DST" ]] || ! cmp -s "$SRC" "$DST"; then
  umask 077
  tmp="$DST_DIR/.credentials.json.tmp.$$"
  cp "$SRC" "$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$DST"
fi

# 2. Push when the current creds differ from the last-pushed sha. The
#    sentinel is only stamped on a *successful* push, so a transient remote
#    outage self-heals on the next run without pushing every minute otherwise.
[[ -n "$PUSH_HOST" ]] || exit 0
cur="$(sha256sum "$DST" | cut -d' ' -f1)"
if [[ -f "$SENT" && "$(cat "$SENT" 2>/dev/null)" == "$cur" ]]; then
  exit 0
fi
# --chown so the file lands owned by the consuming container's uid (default
# 1000:1000, the node user); the remote push dir must already exist.
if timeout 25 rsync -a --chown="$PUSH_OWNER" --chmod=F600 \
     -e 'ssh -o BatchMode=yes -o ConnectTimeout=8' \
     "$DST" "$PUSH_HOST:$PUSH_DIR/.credentials.json" 2>/dev/null; then
  echo "$cur" > "$SENT"
fi
