#!/bin/sh
# Memory Bank Dashboard Deployment Tool
# Manages user systemd service installation, status, removal, and dry-run testing.

set -e

# Default Configurations
APP_DIR="${MEMORY_BANK_APP_DIR:-/home/ubuntu/mb/app}"
DB_PATH="${MEMORY_BANK_DB_PATH:-/home/ubuntu/mb/conversation-index/db.sqlite}"
HOST="${MEMORY_BANK_UI_HOST:-127.0.0.1}"
PORT="${MEMORY_BANK_UI_PORT:-3847}"
ACTION="install"
DRY_RUN=0
ALLOW_NONLOOPBACK=0

show_help() {
  cat << EOF
Memory Bank Dashboard Deployment Tool

Usage:
  install-memory-bank-dashboard.sh [OPTIONS]

Actions:
  --install              Install and start user systemd service (default action)
  --uninstall, --remove  Stop, disable, and remove user systemd service
  --status               Check service status and health probe
  --dry-run              Simulate installation, perform pre-checks, display plan with 0 file writes

Options:
  --app-dir <dir>        Path to Oracle app directory (default: /home/ubuntu/mb/app)
  --db-path <path>       Path to SQLite DB (default: /home/ubuntu/mb/conversation-index/db.sqlite)
  --host <host>          Bind host address (default: 127.0.0.1)
  --port <port>          Bind port number (1..65535, default: 3847)
  --allow-nonloopback    Allow binding to non-loopback interface (e.g. 0.0.0.0 or ::)
  --help, -h             Show this help message

Public Interfaces & Systemd Unit Environment:
  ExecStart: /usr/bin/env node ui/server.cjs
  Environment:
    MEMORY_BANK_DB_PATH=<db-path>
    MEMORY_BANK_DB_READONLY=1
    MEMORY_BANK_UI_HOST=<host>
    MEMORY_BANK_UI_PORT=<port>
    PORT=<port>
EOF
}

# Parse command line options
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --install)
      ACTION="install"
      shift
      ;;
    --uninstall|--remove)
      ACTION="uninstall"
      shift
      ;;
    --status)
      ACTION="status"
      shift
      ;;
    --allow-nonloopback)
      ALLOW_NONLOOPBACK=1
      shift
      ;;
    --app-dir)
      if [ -n "$2" ]; then APP_DIR="$2"; shift 2; else echo "Error: --app-dir requires an argument" >&2; exit 1; fi
      ;;
    --db-path)
      if [ -n "$2" ]; then DB_PATH="$2"; shift 2; else echo "Error: --db-path requires an argument" >&2; exit 1; fi
      ;;
    --host)
      if [ -n "$2" ]; then HOST="$2"; shift 2; else echo "Error: --host requires an argument" >&2; exit 1; fi
      ;;
    --port)
      if [ -n "$2" ]; then PORT="$2"; shift 2; else echo "Error: --port requires an argument" >&2; exit 1; fi
      ;;
    --help|-h)
      show_help
      exit 0
      ;;
    *)
      echo "Error: Unknown option $1" >&2
      show_help
      exit 1
      ;;
  esac
done

# Validation Helpers
validate_port() {
  p="$1"
  case "$p" in
    ''|*[!0-9]*) return 1 ;;
  esac
  if [ "$p" -ge 1 ] && [ "$p" -le 65535 ]; then
    return 0
  fi
  return 1
}

is_loopback_host() {
  case "$1" in
    127.*|localhost|::1) return 0 ;;
    *) return 1 ;;
  esac
}

CR="$(printf '\rX')"
CR="${CR%X}"
LF="$(printf '\nX')"
LF="${LF%X}"

validate_path() {
  val="$1"
  name="$2"
  case "$val" in
    /*) ;;
    *) echo "Error: $name must be an absolute path starting with /: $val" >&2; exit 1 ;;
  esac
  case "$val" in
    *"$CR"* | *"$LF"*)
      echo "Error: $name contains invalid line break characters" >&2
      exit 1
      ;;
  esac
}

# Run validations
if ! validate_port "$PORT"; then
  echo "Error: Invalid port number '$PORT'. Port must be an integer between 1 and 65535." >&2
  exit 1
fi

if ! is_loopback_host "$HOST"; then
  if [ "$ALLOW_NONLOOPBACK" -ne 1 ]; then
    echo "Error: Binding to non-loopback host '$HOST' requires --allow-nonloopback flag." >&2
    exit 1
  fi
fi

validate_path "$APP_DIR" "APP_DIR"
validate_path "$DB_PATH" "DB_PATH"

# Service constants
SERVICE_NAME="memory-bank-dashboard.service"
USER_SYSTEMD_DIR="${HOME}/.config/systemd/user"
TARGET_UNIT_PATH="${USER_SYSTEMD_DIR}/${SERVICE_NAME}"
TIMESTAMP="$(date +%Y%m%d%H%M%S 2>/dev/null || date +%s).$$"
BACKUP_UNIT_PATH="${USER_SYSTEMD_DIR}/${SERVICE_NAME}.bak.${TIMESTAMP}"
TMP_UNIT_PATH="${USER_SYSTEMD_DIR}/${SERVICE_NAME}.tmp.${TIMESTAMP}"

# Port conflict pre-check helpers
is_port_in_use() {
  p_host="$1"
  p_port="$2"
  if command -v node >/dev/null 2>&1; then
    node -e "const net=require('net');const s=net.connect(${p_port},'${p_host}',()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(1));" >/dev/null 2>&1
    return $?
  elif command -v nc >/dev/null 2>&1; then
    nc -z "$p_host" "$p_port" >/dev/null 2>&1
    return $?
  elif command -v ss >/dev/null 2>&1; then
    ss -tuln 2>/dev/null | grep -q ":${p_port} "
    return $?
  elif command -v netstat >/dev/null 2>&1; then
    netstat -an 2>/dev/null | grep -q ":${p_port} "
    return $?
  fi
  return 1
}

# Returns 0 if FREE (available), 1 if LISTENING (in use / conflict)
check_port_available() {
  if is_port_in_use "$1" "$2"; then
    return 1
  else
    return 0
  fi
}

# Unit file generator helper
generate_unit_content() {
  cat << EOF
[Unit]
Description=Memory Bank Dashboard Service
After=network.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
ExecStart=/usr/bin/env node ui/server.cjs
Environment=MEMORY_BANK_DB_PATH=${DB_PATH}
Environment=MEMORY_BANK_DB_READONLY=1
Environment=MEMORY_BANK_UI_HOST=${HOST}
Environment=MEMORY_BANK_UI_PORT=${PORT}
Environment=PORT=${PORT}
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=default.target
EOF
}

# Dry-run execution path
if [ "$DRY_RUN" -eq 1 ]; then
  echo "=== Memory Bank Dashboard Deployment Tool [DRY-RUN MODE] ==="
  echo "Target Configuration:"
  echo "  App Dir : ${APP_DIR}"
  echo "  DB Path : ${DB_PATH}"
  echo "  bind=${HOST}"
  echo "  Port    : ${PORT}"
  echo "  DB read-only env: MEMORY_BANK_DB_READONLY=1"
  echo ""

  PREFLIGHT_FAIL=0
  echo "=== Pre-flight Checks ==="
  if [ -d "${APP_DIR}" ]; then
    echo "  [CHECK] App Directory existence: OK (${APP_DIR})"
  else
    echo "  [CHECK] App Directory existence: WARNING (${APP_DIR} does not exist)"
  fi

  if [ -f "${DB_PATH}" ]; then
    echo "  [CHECK] DB File existence: OK (${DB_PATH})"
  else
    echo "  [CHECK] DB File existence: WARNING (${DB_PATH} does not exist)"
  fi

  if check_port_available "$HOST" "$PORT"; then
    echo "  [CHECK] Port conflict check on port ${PORT}: OK (port ${PORT} is available)"
  else
    echo "  [CHECK] Port conflict check on port ${PORT}: CONFLICT DETECTED (port ${PORT} is in use)"
    PREFLIGHT_FAIL=1
  fi
  echo ""

  if [ "$PREFLIGHT_FAIL" -ne 0 ]; then
    echo "Dry-Run Pre-flight Checks FAILED. 0 file writes performed." >&2
    exit 1
  fi

  echo "=== Target Systemd Unit Template ==="
  generate_unit_content
  echo ""

  echo "=== Public Interface ==="
  echo "  ExecStart: /usr/bin/env node ui/server.cjs"
  echo "  Environment Variables:"
  echo "    MEMORY_BANK_DB_PATH=${DB_PATH}"
  echo "    MEMORY_BANK_DB_READONLY=1"
  echo "    MEMORY_BANK_UI_HOST=${HOST}"
  echo "    MEMORY_BANK_UI_PORT=${PORT}"
  echo "    PORT=${PORT}"
  echo ""

  echo "=== Rollback Plan ==="
  echo "  1. Backup existing unit file at ${TARGET_UNIT_PATH} to ${BACKUP_UNIT_PATH} if present."
  echo "  2. Write new unit file atomically via temporary file ${TMP_UNIT_PATH}."
  echo "  3. Monitor service start and perform localhost HTTP health probe on http://${HOST}:${PORT}/."
  echo "  4. Automatic Rollback Triggered on Failure:"
  echo "     - Stop failed unit: systemctl --user stop ${SERVICE_NAME}"
  echo "     - Restore backup: Move ${BACKUP_UNIT_PATH} back to ${TARGET_UNIT_PATH} (or delete ${TARGET_UNIT_PATH} if new install)"
  echo "     - Reload daemon: systemctl --user daemon-reload"
  echo "     - Restore state: Restart previous unit if it was active before installation."
  echo ""

  echo "=== Security & Remote Access Notice ==="
  echo "  - Public internet exposure and automatic firewall modifications are strictly forbidden."
  echo "  - Bound to host interface: bind=${HOST}"
  echo "  - Tailscale / Remote Access Guidance:"
  echo "    * Preferred: SSH Port Forwarding"
  echo "      ssh -L ${PORT}:${HOST}:${PORT} user@oracle-server"
  echo "    * Optional Opt-In Bind: Explicitly pass --host <non-loopback-ip> --allow-nonloopback (do NOT alter firewall/ACL rules automatically)."
  echo ""

  echo "Dry-Run Summary: 0 file writes performed."
  exit 0
fi

# Real Execution Actions (install, uninstall, status)

if [ "$ACTION" = "status" ]; then
  STATUS_FAIL=0
  echo "=== Memory Bank Dashboard Service Status ==="
  if command -v systemctl >/dev/null 2>&1; then
    if ! systemctl --user status "${SERVICE_NAME}"; then
      STATUS_FAIL=1
    fi
  else
    echo "systemctl command not available on this system." >&2
    STATUS_FAIL=1
  fi

  echo "=== Localhost Health Probe ==="
  HEALTH_FAIL=1
  PROBE_URL="http://${HOST}:${PORT}/"
  if command -v curl >/dev/null 2>&1; then
    if curl -s -f -o /dev/null --max-time 2 "${PROBE_URL}" 2>/dev/null || curl -s -I --max-time 2 "${PROBE_URL}" 2>/dev/null; then
      HEALTH_FAIL=0
    fi
  elif command -v wget >/dev/null 2>&1; then
    if wget -q -T 2 -O /dev/null "${PROBE_URL}" 2>/dev/null; then
      HEALTH_FAIL=0
    fi
  fi

  if [ "$HEALTH_FAIL" -eq 0 ]; then
    echo "Health probe connected successfully."
  else
    echo "Health probe failed to connect to ${PROBE_URL}." >&2
  fi

  if [ "$STATUS_FAIL" -ne 0 ] || [ "$HEALTH_FAIL" -ne 0 ]; then
    exit 1
  fi
  exit 0
fi

if [ "$ACTION" = "uninstall" ]; then
  echo "=== Uninstalling Memory Bank Dashboard Service ==="
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user stop "${SERVICE_NAME}" 2>/dev/null || true
    systemctl --user disable "${SERVICE_NAME}" 2>/dev/null || true
  fi
  if [ -f "${TARGET_UNIT_PATH}" ]; then
    rm -f "${TARGET_UNIT_PATH}"
    echo "Removed unit file: ${TARGET_UNIT_PATH}"
  fi
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user daemon-reload || true
  fi
  echo "Uninstall complete."
  exit 0
fi

if [ "$ACTION" = "install" ]; then
  echo "=== Pre-flight Installation Checks ==="
  if [ ! -d "${APP_DIR}" ]; then
    echo "Error: Oracle app directory does not exist: ${APP_DIR}" >&2
    exit 1
  fi
  if [ ! -f "${DB_PATH}" ]; then
    echo "Error: Oracle DB file does not exist: ${DB_PATH}" >&2
    exit 1
  fi
  if ! check_port_available "$HOST" "$PORT"; then
    echo "Error: Port conflict detected. Port ${PORT} on ${HOST} is already in use." >&2
    exit 1
  fi

  echo "=== Preparing Unit Installation ==="
  mkdir -p "${USER_SYSTEMD_DIR}"

  WAS_ACTIVE="inactive"
  if command -v systemctl >/dev/null 2>&1; then
    if systemctl --user is-active "${SERVICE_NAME}" >/dev/null 2>&1; then
      WAS_ACTIVE="active"
    fi
  fi

  BACKUP_CREATED=0
  if [ -f "${TARGET_UNIT_PATH}" ]; then
    cp "${TARGET_UNIT_PATH}" "${BACKUP_UNIT_PATH}"
    BACKUP_CREATED=1
    echo "Backed up existing unit to ${BACKUP_UNIT_PATH}"
  fi

  # Write new systemd unit file atomically via temp file
  generate_unit_content > "${TMP_UNIT_PATH}"
  mv "${TMP_UNIT_PATH}" "${TARGET_UNIT_PATH}"
  echo "Created user systemd unit at ${TARGET_UNIT_PATH}"

  rollback() {
    echo "!!! Installation or Health Check Failed. Executing Rollback... !!!" >&2
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user stop "${SERVICE_NAME}" 2>/dev/null || true
    fi
    if [ "$BACKUP_CREATED" -eq 1 ] && [ -f "${BACKUP_UNIT_PATH}" ]; then
      mv "${BACKUP_UNIT_PATH}" "${TARGET_UNIT_PATH}"
      echo "Restored previous unit file from backup (${BACKUP_UNIT_PATH})." >&2
    else
      rm -f "${TARGET_UNIT_PATH}"
      echo "Removed newly created unit file." >&2
    fi
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload 2>/dev/null || true
      if [ "$WAS_ACTIVE" = "active" ]; then
        systemctl --user start "${SERVICE_NAME}" 2>/dev/null || true
      fi
    fi
    echo "Rollback complete." >&2
  }

  if command -v systemctl >/dev/null 2>&1; then
    echo "Reloading systemd daemon & starting service..."
    if ! systemctl --user daemon-reload || ! systemctl --user enable --now "${SERVICE_NAME}"; then
      rollback
      exit 1
    fi
  else
    echo "Warning: systemctl command not found. Unit created, but service activation skipped."
  fi

  # Post-install Status & Localhost HTTP Health Probe
  echo "=== Post-Install Status & Health Probe ==="
  HEALTH_SUCCESS=0
  PROBE_URL="http://${HOST}:${PORT}/"

  for i in 1 2 3 4 5; do
    echo "Health probe attempt $i on ${PROBE_URL}..."
    if command -v curl >/dev/null 2>&1; then
      if curl -s -f -o /dev/null --max-time 2 "${PROBE_URL}" 2>/dev/null || curl -s -I --max-time 2 "${PROBE_URL}" 2>/dev/null; then
        HEALTH_SUCCESS=1
        break
      fi
    elif command -v wget >/dev/null 2>&1; then
      if wget -q -T 2 -O /dev/null "${PROBE_URL}" 2>/dev/null; then
        HEALTH_SUCCESS=1
        break
      fi
    fi
    sleep 1
  done

  if [ "$HEALTH_SUCCESS" -eq 1 ]; then
    echo "Localhost HTTP health probe succeeded!"
    if [ "$BACKUP_CREATED" -eq 1 ] && [ -f "${BACKUP_UNIT_PATH}" ]; then
      rm -f "${BACKUP_UNIT_PATH}"
    fi
    echo "Installation successful."
  else
    echo "Error: Localhost HTTP health probe failed after retries." >&2
    rollback
    exit 1
  fi
fi
