#!/bin/sh
# usage: check-installation.sh INSTALL_DIR [STATE_DIR CREDENTIAL]
#
# Refuses to replace an installation that this version cannot upgrade safely. It changes nothing.
set -eu

vault="$1/dist/vault.js"
if [ -e "$vault" ] && [ ! -r "$vault" ]; then
  echo 'The installed program files cannot be read, so their build is unknown. Nothing was changed.' >&2
  exit 1
fi
# The labels under which each build stores logins. Newer builds know both.
if [ -e "$vault" ] && grep -q '\bhost-mail-vault\b' "$vault" && ! grep -q '\bgiggabit-agent-mail-service-vault\b' "$vault"; then
  echo 'This installation was made from an older build that this version cannot upgrade yet.' >&2
  echo 'Nothing was changed. See issue #30: https://github.com/J-Giggles/giggabit-agent-mail-service/issues/30' >&2
  exit 1
fi

if [ "$#" -ge 3 ] && [ -e "$2/vault.sqlite" ] && [ ! -e "$3" ]; then
  echo 'A login vault exists, but its master key is missing. A new key could not read it. Nothing was changed.' >&2
  echo 'Restore the encrypted credential. To delete all stored logins and state instead, run:' >&2
  echo '  ./scripts/uninstall.sh --purge-state --confirm-purge' >&2
  exit 1
fi
