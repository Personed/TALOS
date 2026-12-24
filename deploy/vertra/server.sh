#!/bin/sh
set -eu
umask 077
: "${PUBLIC_URL:?Set PUBLIC_URL to the HTTPS origin of the Vertra app}"
: "${TALOS_SECRET:?Provide a stable random TALOS_SECRET in the application settings}"
: "${WHATSAPP_GATEWAY_KEY:?Provide a separate stable WHATSAPP_GATEWAY_KEY}"
if [ "$TALOS_SECRET" = "$WHATSAPP_GATEWAY_KEY" ]; then
  echo "Use two independent secrets for TALOS and WhatsApp" >&2
  exit 1
fi
# A runner with this app's UID could read its database and secrets.
case "${MACHINE_PROVISIONING:-off}" in
  docker|off) ;;
  *) echo "Unsupported computer provisioner for the Vertra image" >&2; exit 1 ;;
esac
export HOME=/app/data/home
mkdir -p "$HOME" "$FILES_DIR" "$AGENT_WORKSPACES_DIR"
export WHATSAPP_HOOK_URL="http://127.0.0.1:${PORT:-3000}"
exec /srv/talos-server "$@"
