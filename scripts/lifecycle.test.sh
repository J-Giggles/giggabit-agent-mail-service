#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

arch_plan="$("$repo_root"/scripts/install.sh --dry-run --platform=arch)"
grep -q 'platform family: arch' <<<"$arch_plan"
grep -q 'no files, packages, credentials, or services were changed' <<<"$arch_plan"

debian_plan="$("$repo_root"/scripts/install.sh --dry-run --platform=debian)"
grep -q 'platform family: debian' <<<"$debian_plan"

if "$repo_root/scripts/install.sh" --platform=debian >/dev/null 2>&1; then
  echo 'non-dry platform override unexpectedly succeeded' >&2
  exit 1
fi

if "$repo_root/scripts/uninstall.sh" --purge-state >/dev/null 2>&1; then
  echo 'unconfirmed state purge unexpectedly succeeded' >&2
  exit 1
fi

purge_plan="$("$repo_root"/scripts/uninstall.sh --dry-run --purge-state)"
grep -q 'permanently delete encrypted provider state' <<<"$purge_plan"

doctor_status=0
doctor_report="$("$repo_root"/scripts/doctor.sh --json 2>/dev/null)" || doctor_status=$?
jq -e '
  keys == ["node_supported", "required_commands", "service_active", "systemd_supported", "tailscale_ready", "values_suppressed"] and
  .values_suppressed == true and
  ([.node_supported,.required_commands,.service_active,.systemd_supported,.tailscale_ready] | all(type == "boolean"))
' <<<"$doctor_report" >/dev/null
if grep -Eq '(/home/|/Users/|100\.[0-9]|@|\.sqlite|\.log)' <<<"$doctor_report"; then
  echo 'Diagnostic Report exposed a sensitive value shape' >&2
  exit 1
fi
[[ "$doctor_status" == 0 || "$doctor_status" == 1 ]]

node "$repo_root/scripts/version-policy.mjs" at-least 24.18.0 24.18.0
node "$repo_root/scripts/version-policy.mjs" at-least 25.0.0 24.18.0
if node "$repo_root/scripts/version-policy.mjs" at-least 24.17.9 24.18.0 >/dev/null 2>&1; then
  echo 'unsupported Node.js version unexpectedly passed' >&2
  exit 1
fi
node "$repo_root/scripts/version-policy.mjs" upgrade 0.1.0 0.2.0
if node "$repo_root/scripts/version-policy.mjs" upgrade 0.2.0 0.1.0 >/dev/null 2>&1; then
  echo 'downgrade unexpectedly passed' >&2
  exit 1
fi

installed="$(mktemp -d)"
trap 'rm -rf -- "${installed:?}"' EXIT
mkdir "$installed/dist" "$installed/state"
check_installation() {
  "$repo_root/scripts/check-installation.sh" "$installed" "$@" 2>&1
}
check_installation
july='const label = "host-mail-vault";'
public='const label = "giggabit-agent-mail-service-vault";'
printf '%s\n' "$public" > "$installed/dist/vault.js"
check_installation
printf '%s\n' "$july" "$public" > "$installed/dist/vault.js"
check_installation
printf '%s\n' "$july" > "$installed/dist/vault.js"
if message="$(check_installation)"; then
  echo 'an installation from the July build unexpectedly passed' >&2
  exit 1
fi
grep -q 'made from an older build' <<<"$message"
grep -q 'Nothing was changed' <<<"$message"
if ((EUID != 0)); then
  chmod 000 "$installed/dist/vault.js"
  if check_installation >/dev/null; then
    echo 'an installation that cannot be read unexpectedly passed' >&2
    exit 1
  fi
fi
rm -f "$installed/dist/vault.js"
check_installation "$installed/state" "$installed/credential"
touch "$installed/state/vault.sqlite"
if message="$(check_installation "$installed/state" "$installed/credential")"; then
  echo 'a vault without its master key unexpectedly passed' >&2
  exit 1
fi
grep -q 'master key' <<<"$message"
touch "$installed/credential"
check_installation "$installed/state" "$installed/credential"

# Every way to install must check first, before it stops or replaces anything.
for script in scripts/upgrade.sh scripts/install.sh gateway/scripts/install-system-service.sh; do
  check_line="$(grep -n 'check-installation.sh' "$repo_root/$script" | head -n 1 | cut -d: -f1)"
  change_line="$(grep -nE 'bun install|exec "|pacman -S|systemctl stop|rm -rf' "$repo_root/$script" | head -n 1 | cut -d: -f1)"
  if [[ -z "$check_line" || -z "$change_line" ]] || ((check_line >= change_line)); then
    echo "$script does not check the installation before it changes something" >&2
    exit 1
  fi
done

# Only root can see the credential, so the root installer has to pass it.
# shellcheck disable=SC2016
grep -qF 'check-installation.sh" "$INSTALL_DIR" "$STATE_DIR" "$CREDENTIAL"' "$repo_root/gateway/scripts/install-system-service.sh"
# shellcheck disable=SC2016
grep -qF -- '--operator-config /etc/giggabit-agent-mail-service/operator.json' "$repo_root/gateway/bin/giggabit-agent-mail-service-admin-root.in"

echo 'Lifecycle command behavior passed.'
