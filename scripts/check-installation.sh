#!/bin/sh
# usage: check-installation.sh INSTALL_DIR UNIT_FILE [STATE_DIR CREDENTIAL]
#
# Refuses a new installation where a complete one exists already. It changes nothing.
set -eu

work="${1%/*}/.${1##*/}-upgrade"
# An installation that failed part way has no unit yet, and can run again.
if { [ -e "$1" ] && [ -e "$2" ]; } || [ -e "$work/record" ]; then
  echo 'The service is installed already, or an upgrade was cut off. Use ./scripts/upgrade.sh. Nothing was changed.' >&2
  exit 1
fi

# Otherwise the new installation would inherit the saved build of an old one.
if [ -e "$work/previous" ]; then
  echo 'An earlier uninstall did not finish. Run ./scripts/uninstall.sh again. Nothing was changed.' >&2
  exit 1
fi

# The installation gives the stored data of an earlier one to the account of the service, and only files get there.
if [ "$#" -ge 4 ] && [ -d "$3" ]; then
  found="$(find "$3" -mindepth 1 ! -type f -print -quit)" || {
    echo "The stored data of an earlier installation could not be looked through: $3. Nothing was changed." >&2
    exit 1
  }
  if [ -n "$found" ]; then
    echo "The stored data of an earlier installation contains something else than files: $3. Nothing was changed." >&2
    exit 1
  fi
fi

if [ "$#" -ge 4 ] && [ -e "$3/vault.sqlite" ] && [ ! -e "$4" ]; then
  echo 'A login vault exists, but its master key is missing. A new key could not read it. Nothing was changed.' >&2
  echo 'Restore the encrypted credential. To delete all stored logins and state instead, run:' >&2
  echo '  ./scripts/uninstall.sh --purge-state --confirm-purge' >&2
  exit 1
fi
