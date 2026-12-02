#!/usr/bin/env bash
# boot-recovery.sh — bring the janus agent containers back after a host
# crash / reboot.
#
# The problem this solves:
#   After a hard Windows/WSL crash, Docker Desktop drops the WSL bind-mount
#   source for the agents' host files (e.g. ~/.claude.json). Every agent
#   container then dies during init with:
#       OCI runtime create failed ... error mounting ".../docker-desktop-bind-
#       mounts/..." to rootfs at "/home/node/.claude.json": no such file or
#       directory   (exit 127)
#   Their restart policy is `unless-stopped`, so Docker retries the *same*
#   stale mount forever and they never recover on their own. The only fix is
#   to recreate the containers so the bind-mount source is re-resolved — the
#   same "known issue" nightly-restart.sh documents and works around with a
#   full recreate instead of `docker compose restart`.
#
# So on boot we wait for the Docker daemon, then `up -d --force-recreate` the
# agent services. Unlike nightly-restart.sh we do NOT snapshot "currently
# running" services — the whole point is that these are down when we run.
#
# Usage (host user crontab):
#   crontab -e
#   @reboot  $HOME/projects/janus/scripts/boot-recovery.sh
#
# Override the compose-project location with JANUS_DIR, the log destination
# with JANUS_LOG_DIR, and the services to recreate with JANUS_AGENT_SERVICES.
# Logs to ~/.local/state/janus/boot-recovery.log (no cron mail required).

set -euo pipefail

JANUS_DIR="${JANUS_DIR:-$HOME/projects/janus}"
LOG_DIR="${JANUS_LOG_DIR:-$HOME/.local/state/janus}"
LOG_FILE="$LOG_DIR/boot-recovery.log"

# Agent containers that depend on host bind-mounts and fail to self-recover.
# Space-separated compose service names (these must also be the container
# names — the post-recovery check inspects them by name). Leave out services
# with no host bind-mounts (e.g. a plain database); their restart policy
# brings them back on its own.
AGENT_SERVICES="${JANUS_AGENT_SERVICES:-claude-agents}"

# How long to wait for the Docker daemon after boot before giving up.
DOCKER_WAIT_SECS="${DOCKER_WAIT_SECS:-300}"

mkdir -p "$LOG_DIR"
exec >>"$LOG_FILE" 2>&1

echo
echo "=== boot-recovery $(date -Iseconds) ==="

if [[ ! -d "$JANUS_DIR" ]]; then
  echo "FATAL: $JANUS_DIR does not exist"
  exit 1
fi

# At @reboot the Docker Desktop engine is usually not ready yet. Poll until
# `docker info` succeeds rather than racing it.
echo "waiting up to ${DOCKER_WAIT_SECS}s for the docker daemon..."
waited=0
until docker info >/dev/null 2>&1; do
  if (( waited >= DOCKER_WAIT_SECS )); then
    echo "FATAL: docker daemon not ready after ${DOCKER_WAIT_SECS}s; aborting"
    exit 1
  fi
  sleep 5
  waited=$(( waited + 5 ))
done
echo "docker ready after ${waited}s"

# Small settle so we don't fight Docker Desktop mid-restore. force-recreate is
# authoritative for the named services regardless, but this keeps logs clean.
sleep 10

cd "$JANUS_DIR"

echo "state before recovery:"
docker compose ps -a --format 'table {{.Service}}\t{{.Status}}' || true

# A boot that dies mid-recreate (e.g. a crash-loop where Docker never came
# ready) leaves compose's temporary "<hash>_<service>" containers behind. The
# next --force-recreate then fails with "container name ... already in use"
# and set -e aborts with every agent down. The agents keep no state in the
# container, so remove all of them (orphans included) and let compose rebuild.
svc_re=$(echo "$AGENT_SERVICES" | tr ' ' '|')
stale=$(docker ps -a --format '{{.ID}} {{.Names}}' \
  | awk -v re="^([0-9a-f]+_)?($svc_re)\$" '$2 ~ re {print $1}')
if [[ -n "$stale" ]]; then
  echo "removing $(echo "$stale" | wc -l) existing agent container(s)"
  # shellcheck disable=SC2086
  docker rm -f $stale >/dev/null
fi

echo "recreating agent services: $AGENT_SERVICES"
# shellcheck disable=SC2086
docker compose up -d --force-recreate $AGENT_SERVICES

# Give the entrypoint (npm update + MCP/bun procs + tmux agent windows) time
# to come up before we snapshot state.
sleep 15

echo "state after recovery:"
docker compose ps --format 'table {{.Service}}\t{{.Status}}'

# Flag any agent that still isn't running so a scan of this log surfaces it.
failed=0
for svc in $AGENT_SERVICES; do
  running=$(docker inspect -f '{{.State.Running}}' "$svc" 2>/dev/null || echo "missing")
  if [[ "$running" != "true" ]]; then
    echo "WARN: $svc did not come up (State.Running=$running)"
    failed=1
  fi
done

if (( failed )); then
  echo "=== boot-recovery FINISHED WITH FAILURES $(date -Iseconds) ==="
  exit 1
fi

echo "=== boot-recovery done $(date -Iseconds) ==="
