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
  keys == ["attachment_previews", "node_supported", "required_commands", "service_account", "service_active", "systemd_supported", "tailscale_ready", "values_suppressed"] and
  .values_suppressed == true and
  ([.attachment_previews,.node_supported,.required_commands,.service_account,.service_active,.systemd_supported,.tailscale_ready] | all(type == "boolean"))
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

sandbox="$(mktemp -d)"
trap 'rm -rf -- "${sandbox:?}"' EXIT
mkdir "$sandbox/state"
check_installation() {
  "$repo_root/scripts/check-installation.sh" "$sandbox/service" "$sandbox/unit" "$@" 2>&1
}
expect_refusal() {
  local message
  if message="$(check_installation "$sandbox/state" "$sandbox/credential")"; then
    echo "an installation unexpectedly passed: $1" >&2
    exit 1
  fi
  grep -q 'Nothing was changed' <<<"$message"
  grep -q "$1" <<<"$message"
}
check_installation
mkdir "$sandbox/service"
# An installation that failed before it wrote its unit can run again.
check_installation
touch "$sandbox/unit"
expect_refusal 'scripts/upgrade.sh'
rmdir "$sandbox/service"
check_installation
mkdir -p "$sandbox/.service-upgrade/previous"
expect_refusal 'uninstall.sh'
rmdir "$sandbox/.service-upgrade/previous"
check_installation
touch "$sandbox/.service-upgrade/record"
expect_refusal 'scripts/upgrade.sh'
rm "$sandbox/.service-upgrade/record"
touch "$sandbox/state/vault.sqlite"
expect_refusal 'master key'
touch "$sandbox/credential"
check_installation "$sandbox/state" "$sandbox/credential"
ln -s /etc/passwd "$sandbox/state/audit.sqlite"
expect_refusal 'something else than files'
rm "$sandbox/state/audit.sqlite"
mkdir "$sandbox/fake"
printf '#!/bin/sh\nexit 1\n' > "$sandbox/fake/find"
chmod 755 "$sandbox/fake/find"
PATH="$sandbox/fake:$PATH" expect_refusal 'could not be looked through'

# Giving the stored data away replaces every file, whatever its name is and whoever owns it, and drops everything else.
chown() { :; }
setfacl() { :; }
# shellcheck source=gateway/scripts/stored-data.sh
source "$repo_root/gateway/scripts/stored-data.sh"
long="$(printf 'x%.0s' {1..250})"
for file in one .two ..three "$long"; do echo "$file" > "$sandbox/state/$file"; done
ln -s /etc/passwd "$sandbox/state/link"
mkdir -p "$sandbox/state/folder/deep"
echo left > "$sandbox/state/.renewed"
exec 7< "$sandbox/state/one"
give_stored_data "$sandbox/state" somebody somebody
[[ ! /dev/fd/7 -ef "$sandbox/state/one" ]] || { echo 'the new owner did not get a file of its own' >&2; exit 1; }
exec 7<&-
for file in one .two ..three "$long"; do [[ "$(cat "$sandbox/state/$file")" == "$file" ]] || { echo "lost: $file" >&2; exit 1; }; done
[[ "$(find "$sandbox/state" -mindepth 1 | wc -l)" == 5 ]] || { echo 'something else than the files is left' >&2; exit 1; }
unset -f chown setfacl

if "$repo_root/scripts/upgrade.sh" --unknown >/dev/null 2>&1 || "$repo_root/scripts/upgrade.sh" --check --rollback >/dev/null 2>&1; then
  echo 'an unknown or doubled upgrade option unexpectedly passed' >&2
  exit 1
fi

# Every way to install must check first, before it stops or replaces anything.
for script in scripts/install.sh gateway/scripts/install-system-service.sh; do
  check_line="$(grep -n 'check-installation.sh' "$repo_root/$script" | head -n 1 | cut -d: -f1)"
  change_line="$(grep -nE 'bun install|exec "|pacman -S|systemctl stop|rm -rf' "$repo_root/$script" | head -n 1 | cut -d: -f1)"
  if [[ -z "$check_line" || -z "$change_line" ]] || ((check_line >= change_line)); then
    echo "$script does not check the installation before it changes something" >&2
    exit 1
  fi
done

# Only root can see the credential, so the root installer has to pass it.
# shellcheck disable=SC2016
grep -qF 'check-installation.sh" "$INSTALL_DIR" "/etc/systemd/system/$SERVICE_NAME.service" "$STATE_DIR" "$CREDENTIAL"' "$repo_root/gateway/scripts/install-system-service.sh"
# shellcheck disable=SC2016
grep -qF -- '--operator-config /etc/giggabit-agent-mail-service/operator.json' "$repo_root/gateway/bin/giggabit-agent-mail-service-admin-root.in"

minimum="$(sed -n 's/^readonly minimum_node=//p' "$repo_root/gateway/scripts/upgrade-root.sh")"
[[ ">=$minimum" == "$(jq -r .engines.node "$repo_root/gateway/package.json")" ]] || {
  echo 'upgrade-root.sh and package.json disagree about the oldest Node.js version' >&2
  exit 1
}

echo 'Lifecycle command behavior passed.'
