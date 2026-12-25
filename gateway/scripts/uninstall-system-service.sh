#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this uninstaller through pkexec." >&2
  exit 1
fi

MODE=${1:-preserve}
case "$MODE" in
  preserve|purge) ;;
  *) echo "uninstall mode must be preserve or purge" >&2; exit 2 ;;
esac

SERVICE_NAME=giggabit-agent-mail-service
INSTALL_DIR=/opt/$SERVICE_NAME
STATE_DIR=/var/lib/$SERVICE_NAME
CREDENTIAL=/etc/credstore.encrypted/$SERVICE_NAME-vault-master
CONFIG_DIR=/etc/$SERVICE_NAME

systemctl disable --now "$SERVICE_NAME.service" >/dev/null 2>&1 || true
rm -f "/etc/systemd/system/$SERVICE_NAME.service"
systemctl disable --now "$SERVICE_NAME-certificate.timer" >/dev/null 2>&1 || true
rm -f "/etc/systemd/system/$SERVICE_NAME-certificate.timer" "/etc/systemd/system/$SERVICE_NAME-certificate.service"
# The account page is off after this, because nothing renews its certificate any more. page-setup turns it on again.
rm -f "$CONFIG_DIR/operator-page.json" "$CONFIG_DIR/page-certificate.pem" "$CONFIG_DIR/page-key.pem"
rm -f /usr/local/bin/giggabit-agent-mail-service-agent
rm -f /usr/local/bin/giggabit-agent-mail-service-admin
rm -f /usr/local/libexec/giggabit-agent-mail-service-admin-root
rm -rf "$INSTALL_DIR" "/opt/.$SERVICE_NAME-upgrade" "/opt/.$SERVICE_NAME-check."*
systemctl daemon-reload
systemctl reset-failed "$SERVICE_NAME.service" >/dev/null 2>&1 || true

if [ "$MODE" = purge ]; then
  rm -rf "$STATE_DIR" "/run/$SERVICE_NAME"
  rm -f "$CREDENTIAL"
  rm -rf "/var/lib/.$SERVICE_NAME-key-change"
  rm -f "$CREDENTIAL.old" "$CREDENTIAL.next" "$CREDENTIAL.next-worker"
  rm -rf "$CONFIG_DIR"
  # Without the stored data, nothing belongs to the account of the service any more.
  if grep -qE '^giggabit-mail:.*/(nologin|false)$' /etc/passwd; then userdel giggabit-mail; fi
fi

echo "Giggabit Agent Mail Service uninstalled; state mode=$MODE"
