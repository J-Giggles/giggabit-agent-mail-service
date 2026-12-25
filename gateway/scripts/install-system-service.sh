#!/bin/sh
set -eu
# shellcheck source=gateway/scripts/stored-data.sh
. "$(dirname -- "$0")/stored-data.sh"

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this installer through pkexec." >&2
  exit 1
fi

SOURCE_DIR=${1:?source package directory is required}
AGENT_USER=${2:?the user whose agents use the service is required}
TAILSCALE_IP=${3:?Tailscale IPv4 address is required}
case "$TAILSCALE_IP" in
  100.*) ;;
  *) echo "A Tailscale IPv4 address is required." >&2; exit 1 ;;
esac

# The service runs under this account. As in upgrade-root.sh.
RUNTIME_USER=giggabit-mail
RUNTIME_GROUP=giggabit-mail
id -u "$AGENT_USER" >/dev/null
[ "$AGENT_USER" != "$RUNTIME_USER" ] || { echo "Run the installation as the user whose agents use the service." >&2; exit 1; }
SERVICE_NAME=giggabit-agent-mail-service
INSTALL_DIR=/opt/$SERVICE_NAME
STATE_DIR=/var/lib/$SERVICE_NAME
CREDENTIAL=/etc/credstore.encrypted/$SERVICE_NAME-vault-master
CONFIG_DIR=/etc/$SERVICE_NAME
OPERATOR_CONFIG=$CONFIG_DIR/operator.json

"$SOURCE_DIR/../scripts/check-installation.sh" "$INSTALL_DIR" "/etc/systemd/system/$SERVICE_NAME.service" "$STATE_DIR" "$CREDENTIAL"

systemd_version=$(systemd-creds --version | awk 'NR == 1 { print $2 }')
case "$systemd_version" in
  ''|*[!0-9]*) echo "Could not determine the systemd version." >&2; exit 1 ;;
esac
if [ "$systemd_version" -lt 250 ]; then
  echo "systemd 250 or newer is required." >&2
  exit 1
fi

if command -v pacman >/dev/null 2>&1; then
  pacman -S --needed --noconfirm acl bubblewrap clamav file polkit
elif command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends acl bubblewrap clamav file policykit-1
else
  echo "A supported Arch or Debian-family package manager is required." >&2
  exit 1
fi

for command in node openssl systemd-creds tailscale setfacl useradd bwrap clamscan file; do
  command -v "$command" >/dev/null 2>&1 || {
    echo "A required runtime command is unavailable: $command" >&2
    exit 1
  }
done
NODE_BIN=$(command -v node)
NODE_BIN=$(readlink -f "$NODE_BIN")
NODE_WRITES=$(stat -c %A "$NODE_BIN" | cut -c6,9)
if [ "$(stat -c %U "$NODE_BIN")" != root ] || printf '%s' "$NODE_WRITES" | grep -q w; then
  echo "The production Node.js executable must be root-owned and not writable by the invoking user." >&2
  exit 1
fi
node "$SOURCE_DIR/../scripts/version-policy.mjs" at-least "$(node -p 'process.versions.node')" 24.18.0

if ! grep -q "^$RUNTIME_USER:" /etc/passwd; then
  useradd --system --user-group --no-create-home --home-dir / --shell /usr/sbin/nologin "$RUNTIME_USER"
fi
if ! grep -qE "^$RUNTIME_USER:.*/(nologin|false)\$" /etc/passwd || [ "$(id -gn "$RUNTIME_USER")" != "$RUNTIME_GROUP" ]; then
  echo "An account named $RUNTIME_USER exists already and is not one for a service." >&2
  exit 1
fi

freshclam --stdout

install -d -m 755 "$INSTALL_DIR" "$INSTALL_DIR/bin" /usr/local/libexec
systemctl stop "$SERVICE_NAME.service" >/dev/null 2>&1 || true
rm -rf "$INSTALL_DIR/dist" "$INSTALL_DIR/node_modules"
cp -R "$SOURCE_DIR/dist" "$SOURCE_DIR/node_modules" "$INSTALL_DIR/"
install -m 644 "$SOURCE_DIR/package.json" "$SOURCE_DIR/bun.lock" "$SOURCE_DIR/README.md" "$INSTALL_DIR/"
sed "s#@NODE_BIN@#$NODE_BIN#g" "$SOURCE_DIR/bin/giggabit-agent-mail-service.in" \
  > "$INSTALL_DIR/bin/giggabit-agent-mail-service"
chmod 755 "$INSTALL_DIR/bin/giggabit-agent-mail-service"
sed -e "s/@TAILSCALE_IP@/$TAILSCALE_IP/g" -e "s#@NODE_BIN@#$NODE_BIN#g" \
  "$SOURCE_DIR/bin/giggabit-agent-mail-service-agent.in" \
  > /usr/local/bin/giggabit-agent-mail-service-agent
sed -e "s/@RUNTIME_USER@/$RUNTIME_USER/g" -e "s/@RUNTIME_GROUP@/$RUNTIME_GROUP/g" \
  -e "s#@NODE_BIN@#$NODE_BIN#g" \
  "$SOURCE_DIR/bin/giggabit-agent-mail-service-admin-root.in" \
  > /usr/local/libexec/giggabit-agent-mail-service-admin-root
install -m 755 "$SOURCE_DIR/bin/giggabit-agent-mail-service-admin.in" \
  /usr/local/bin/giggabit-agent-mail-service-admin
chmod 755 /usr/local/bin/giggabit-agent-mail-service-agent \
  /usr/local/libexec/giggabit-agent-mail-service-admin-root
chown -R root:root "$INSTALL_DIR"

install -d -m 700 /etc/credstore.encrypted
if [ ! -e "$CREDENTIAL" ]; then
  plaintext=$(mktemp --tmpdir=/run)
  trap 'rm -f "$plaintext"' EXIT HUP INT TERM
  chmod 600 "$plaintext"
  openssl rand 32 > "$plaintext"
  # Written beside it first, so that an interrupted installation leaves no half key.
  systemd-creds encrypt --with-key=auto --name=mail-vault-master "$plaintext" "$CREDENTIAL.new"
  sync "$CREDENTIAL.new"
  mv "$CREDENTIAL.new" "$CREDENTIAL"
  rm -f "$plaintext"
  trap - EXIT HUP INT TERM
fi
chmod 600 "$CREDENTIAL"

install -d -m 750 -o root -g "$RUNTIME_GROUP" "$CONFIG_DIR"
if [ ! -e "$OPERATOR_CONFIG" ]; then
  printf '%s\n' '{"magic_link":{"enabled":false}}' > "$OPERATOR_CONFIG"
fi
# An earlier installation may have left files of another user.
chown -hR root:"$RUNTIME_GROUP" "$CONFIG_DIR"
chmod 640 "$OPERATOR_CONFIG"

[ -d "$STATE_DIR" ] || install -d -o "$RUNTIME_USER" -g "$RUNTIME_GROUP" -m 700 "$STATE_DIR"
# An earlier installation may have run as another user.
give_stored_data "$STATE_DIR" "$RUNTIME_USER" "$RUNTIME_GROUP"

sed -e "s/@TAILSCALE_IP@/$TAILSCALE_IP/g" -e "s/@RUNTIME_USER@/$RUNTIME_USER/g" \
  -e "s/@RUNTIME_GROUP@/$RUNTIME_GROUP/g" -e "s/@AGENT_USER@/$AGENT_USER/g" "$SOURCE_DIR/systemd/giggabit-agent-mail-service.service.in" \
  > "/etc/systemd/system/.$SERVICE_NAME.service.new"
chmod 644 "/etc/systemd/system/.$SERVICE_NAME.service.new"
# With it in place, install.sh counts this as installed, and upgrade.sh takes over.
sync "/etc/systemd/system/.$SERVICE_NAME.service.new"
mv "/etc/systemd/system/.$SERVICE_NAME.service.new" "/etc/systemd/system/$SERVICE_NAME.service"
systemctl daemon-reload
systemctl enable --now "$SERVICE_NAME.service"
systemctl is-active --quiet "$SERVICE_NAME.service"
systemctl --no-pager --full status "$SERVICE_NAME.service"
