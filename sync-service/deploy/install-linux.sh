#!/bin/sh
# Installs the sync service on Linux, in one of two modes:
#
#   ./deploy/install-linux.sh
#       A systemd user unit for whoever runs it: starts at boot (with lingering
#       enabled) and restarts on a crash. For a personal machine.
#
#   sudo ./deploy/install-linux.sh --system --user catalog-sync \
#       [--memory-max 1G] [--cpu-weight 100]
#       A systemd system unit that runs as its own Linux user, with hardening:
#       it can write only to its data folder. For a dedicated server.
set -eu

SERVICE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
UNIT_NAME="catalog-sync.service"

MODE=user
RUN_AS=""
MEMORY_MAX=1G
CPU_WEIGHT=100

usage() {
  sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --system) MODE=system ;;
    --user) [ $# -ge 2 ] || usage 1; RUN_AS="$2"; shift ;;
    --memory-max) [ $# -ge 2 ] || usage 1; MEMORY_MAX="$2"; shift ;;
    --cpu-weight) [ $# -ge 2 ] || usage 1; CPU_WEIGHT="$2"; shift ;;
    -h|--help) usage 0 ;;
    *) echo "Unknown option: $1" >&2; usage 1 ;;
  esac
  shift
done

NODE="$(command -v node || true)"
if [ -z "$NODE" ]; then
  echo "node is not on the PATH. Install Node.js 20 or newer first." >&2
  exit 1
fi

# ─── User unit (personal machine) ────────────────────────────────────────────
if [ "$MODE" = user ]; then
  if [ -n "$RUN_AS" ]; then
    echo "--user only applies with --system." >&2
    exit 1
  fi
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  sed -e "s|__NODE__|$NODE|g" -e "s|__SERVICE_DIR__|$SERVICE_DIR|g" \
    "$SERVICE_DIR/deploy/catalog-sync.service" > "$UNIT_DIR/$UNIT_NAME"
  systemctl --user daemon-reload
  systemctl --user enable --now "$UNIT_NAME"
  # Keep user services running without an open login session (needs sudo once).
  loginctl enable-linger "$(id -un)" 2>/dev/null || echo "Run 'sudo loginctl enable-linger $(id -un)' to start at boot without logging in."
  echo "Installed as a user unit. Dashboard: http://localhost:${SYNC_PORT:-4100}"
  echo "Logs: journalctl --user -u catalog-sync -f"
  exit 0
fi

# ─── System unit (dedicated server) ──────────────────────────────────────────
if [ "$(id -u)" -ne 0 ]; then
  echo "--system writes to /etc/systemd/system: run it with sudo." >&2
  exit 1
fi
if [ -z "$RUN_AS" ]; then
  echo "--system needs --user <name>: the Linux user the service runs as." >&2
  exit 1
fi
if ! id "$RUN_AS" >/dev/null 2>&1; then
  echo "User '$RUN_AS' doesn't exist. Create it first, e.g.:" >&2
  echo "  sudo useradd --system --create-home --home-dir /srv/$RUN_AS --shell /bin/bash $RUN_AS" >&2
  exit 1
fi
case "$NODE" in
  "$HOME"/*|/root/*)
    echo "node resolves to $NODE, inside a home folder (nvm?)." >&2
    echo "The service user can't use it, and ProtectHome hides it. Install Node system-wide, e.g. to /usr/bin/node." >&2
    exit 1 ;;
esac
GROUP="$(id -gn "$RUN_AS")"

# The data folder is the only place the service may write. Use SYNC_DATA_DIR
# from the environment or sync-service/.env, as the service itself does.
DATA_DIR_RAW="${SYNC_DATA_DIR:-}"
if [ -z "$DATA_DIR_RAW" ] && [ -f "$SERVICE_DIR/.env" ]; then
  DATA_DIR_RAW="$(sed -n 's/^[[:space:]]*SYNC_DATA_DIR[[:space:]]*=[[:space:]]*//p' "$SERVICE_DIR/.env" | tail -n 1 | sed -e 's/[[:space:]]*$//' -e 's/^["'\'']//' -e 's/["'\'']$//')"
fi
DATA_DIR_RAW="${DATA_DIR_RAW:-data}"
case "$DATA_DIR_RAW" in
  /*) DATA_DIR="$DATA_DIR_RAW" ;;
  *) DATA_DIR="$SERVICE_DIR/$DATA_DIR_RAW" ;;
esac
mkdir -p "$DATA_DIR"
chown -R "$RUN_AS:$GROUP" "$DATA_DIR"

if ! su -s /bin/sh "$RUN_AS" -c "test -r '$SERVICE_DIR/src/main.ts'"; then
  echo "User '$RUN_AS' can't read $SERVICE_DIR. Clone the repo as that user (e.g. under /srv/$RUN_AS)." >&2
  exit 1
fi

# Don't run two copies: stop a user unit of the same name if this user has one.
if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
  su - "$SUDO_USER" -c "systemctl --user disable --now $UNIT_NAME" >/dev/null 2>&1 || true
fi

sed -e "s|__NODE__|$NODE|g" -e "s|__SERVICE_DIR__|$SERVICE_DIR|g" \
    -e "s|__USER__|$RUN_AS|g" -e "s|__GROUP__|$GROUP|g" \
    -e "s|__DATA_DIR__|$DATA_DIR|g" \
    -e "s|__MEMORY_MAX__|$MEMORY_MAX|g" -e "s|__CPU_WEIGHT__|$CPU_WEIGHT|g" \
    "$SERVICE_DIR/deploy/catalog-sync.system.service" > "/etc/systemd/system/$UNIT_NAME"
chmod 644 "/etc/systemd/system/$UNIT_NAME"

systemctl daemon-reload
systemctl enable "$UNIT_NAME"
systemctl restart "$UNIT_NAME"

echo "Installed as a system unit, running as $RUN_AS."
echo "  Writable: $DATA_DIR (everything else is read-only)"
echo "  Limits:   MemoryMax=$MEMORY_MAX, CPUWeight=$CPU_WEIGHT"
echo "Dashboard: http://localhost:${SYNC_PORT:-4100}"
echo "Logs: journalctl -u catalog-sync -f"
