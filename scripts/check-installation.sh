#!/bin/sh
# usage: check-installation.sh INSTALL_DIR [STATE_DIR CREDENTIAL]
#
# Refuses a new installation where one exists already. It changes nothing.
set -eu

work="${1%/*}/.${1##*/}-upgrade"
if [ -e "$1" ] || [ -e "$work/record" ]; then
  echo 'The service is installed already, or an upgrade was cut off. Use ./scripts/upgrade.sh. Nothing was changed.' >&2
  exit 1
fi

if [ "$#" -ge 3 ] && [ -e "$2/vault.sqlite" ] && [ ! -e "$3" ]; then
  echo 'A login vault exists, but its master key is missing. A new key could not read it. Nothing was changed.' >&2
  echo 'Restore the encrypted credential. To delete all stored logins and state instead, run:' >&2
  echo '  ./scripts/uninstall.sh --purge-state --confirm-purge' >&2
  exit 1
fi
