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

# Admin wrapper handles help, missing args, unknown args, non-interactive refusal, and pkexec timeout.
admin_wrapper="$repo_root/gateway/bin/giggabit-agent-mail-service-admin.in"
mkdir -p "$sandbox/admin-fake"
cat > "$sandbox/admin-fake/id" <<'EOF'
#!/bin/sh
if [ "${1:-}" = -u ]; then echo 1000; else exec /usr/bin/id "$@"; fi
EOF
cat > "$sandbox/admin-fake/pkexec" <<EOF
#!/bin/sh
echo called >> "$sandbox/pkexec-called"
if [ -e "$sandbox/pkexec-hang" ]; then exec sleep 60; fi
echo "pkexec-ran \$*"
EOF
cat > "$sandbox/admin-fake/timeout" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >> "$sandbox/timeout-args"
if [ "\$1" = --foreground ] && [ "\$2" = --preserve-status ] && [ "\$3" = --kill-after=5 ]; then
  shift 4
  exec /usr/bin/timeout --foreground --preserve-status --kill-after=1 1 "\$@"
fi
exec /usr/bin/timeout "\$@"
EOF
chmod 755 "$sandbox/admin-fake/id" "$sandbox/admin-fake/pkexec" "$sandbox/admin-fake/timeout"

run_admin() {
  env -u DISPLAY -u WAYLAND_DISPLAY PATH="$sandbox/admin-fake:$PATH" sh "$admin_wrapper" "$@" </dev/null
}

help_out="$(run_admin --help)"
grep -q 'Usage: giggabit-agent-mail-service-admin' <<<"$help_out"
grep -q 'check-state' <<<"$help_out"
run_admin -h >/dev/null
run_admin help >/dev/null
run_admin list --help >/dev/null
[[ ! -e "$sandbox/pkexec-called" ]] || { echo 'admin --help unexpectedly invoked pkexec' >&2; exit 1; }

status=0
noarg_out="$(run_admin 2>&1)" || status=$?
[[ "$status" -eq 2 ]] || { echo "admin (no args) returned $status instead of 2" >&2; exit 1; }
grep -q 'Usage: giggabit-agent-mail-service-admin' <<<"$noarg_out"
[[ ! -e "$sandbox/pkexec-called" ]] || { echo 'admin (no args) unexpectedly invoked pkexec' >&2; exit 1; }

for bad_args in 'bogus' '--unknown' 'bogus --help'; do
  status=0
  # shellcheck disable=SC2086 # Intentional word splitting of test cases.
  bad_out="$(run_admin $bad_args 2>&1)" || status=$?
  [[ "$status" -eq 2 ]] || { echo "admin ($bad_args) returned $status instead of 2" >&2; exit 1; }
  grep -q 'Unknown command' <<<"$bad_out"
  [[ ! -e "$sandbox/pkexec-called" ]] || { echo "admin ($bad_args) unexpectedly invoked pkexec" >&2; exit 1; }
done

status=0
nonint_out="$(run_admin list 2>&1)" || status=$?
[[ "$status" -eq 1 ]] || { echo "non-interactive admin returned $status instead of 1" >&2; exit 1; }
grep -q 'interactive terminal or graphical session' <<<"$nonint_out"
[[ ! -e "$sandbox/pkexec-called" ]] || { echo 'non-interactive admin unexpectedly invoked pkexec' >&2; exit 1; }

# Non-interactive install and uninstall also refuse before calling pkexec.
status=0
install_nonint="$(env -u DISPLAY -u WAYLAND_DISPLAY PATH="$sandbox/admin-fake:$PATH" "$repo_root/scripts/install.sh" </dev/null 2>&1)" || status=$?
[[ "$status" -eq 1 ]] || { echo "non-interactive install returned $status instead of 1" >&2; exit 1; }
grep -q 'interactive terminal or graphical session' <<<"$install_nonint"
[[ ! -e "$sandbox/pkexec-called" ]] || { echo 'non-interactive install unexpectedly invoked pkexec' >&2; exit 1; }

status=0
uninstall_nonint="$(env -u DISPLAY -u WAYLAND_DISPLAY PATH="$sandbox/admin-fake:$PATH" "$repo_root/scripts/uninstall.sh" </dev/null 2>&1)" || status=$?
[[ "$status" -eq 1 ]] || { echo "non-interactive uninstall returned $status instead of 1" >&2; exit 1; }
grep -q 'interactive terminal or graphical session' <<<"$uninstall_nonint"
[[ ! -e "$sandbox/pkexec-called" ]] || { echo 'non-interactive uninstall unexpectedly invoked pkexec' >&2; exit 1; }

# With DISPLAY or WAYLAND_DISPLAY set, pkexec runs under timeout and a hanging pkexec times out cleanly.
touch "$sandbox/pkexec-hang"
: > "$sandbox/timeout-args"
status=0
timeout_out="$(DISPLAY=:0 env -u WAYLAND_DISPLAY PATH="$sandbox/admin-fake:$PATH" sh "$admin_wrapper" list </dev/null 2>&1)" || status=$?
[[ "$status" -eq 143 ]] || { echo "hanging admin pkexec returned $status instead of 143" >&2; exit 1; }
grep -q 'Administrator authorization timed out.' <<<"$timeout_out"
grep -q '^--foreground --preserve-status --kill-after=5 120 pkexec /usr/local/libexec/giggabit-agent-mail-service-admin-root list$' "$sandbox/timeout-args"

: > "$sandbox/timeout-args"
status=0
WAYLAND_DISPLAY=wayland-0 env -u DISPLAY PATH="$sandbox/admin-fake:$PATH" sh "$admin_wrapper" add-google </dev/null >/dev/null 2>&1 || status=$?
[[ "$status" -eq 143 ]] || { echo "hanging interactive admin pkexec returned $status instead of 143" >&2; exit 1; }
grep -q '^--foreground --preserve-status --kill-after=5 900 pkexec /usr/local/libexec/giggabit-agent-mail-service-admin-root add-google$' "$sandbox/timeout-args"

: > "$sandbox/timeout-args"
status=0
uninstall_timeout="$(DISPLAY=:0 env -u WAYLAND_DISPLAY PATH="$sandbox/admin-fake:$PATH" "$repo_root/scripts/uninstall.sh" </dev/null 2>&1)" || status=$?
[[ "$status" -eq 143 ]] || { echo "hanging uninstall pkexec returned $status instead of 143" >&2; exit 1; }
grep -q 'Administrator authorization timed out.' <<<"$uninstall_timeout"
grep -q '^--foreground --preserve-status --kill-after=5 120 pkexec .*/gateway/scripts/uninstall-system-service\.sh preserve$' "$sandbox/timeout-args"
rm -f "$sandbox/pkexec-hang"

echo 'Lifecycle command behavior passed.'
