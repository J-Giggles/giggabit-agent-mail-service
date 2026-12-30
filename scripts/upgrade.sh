#!/usr/bin/env bash
# Moves an installation to the build in this checkout, or back to the one before. See docs/operations.md.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
gateway="$repo_root/gateway"
name=giggabit-agent-mail-service
mode=upgrade
work=''

result() {
  trap - EXIT
  [[ -z "$work" ]] || rm -rf -- "${work:?}"
  printf '%s: %s\n' "$1" "$2"
  case "$1" in PASS) exit 0 ;; FAIL) exit 1 ;; *) exit 3 ;; esac
}
fail() { result FAIL "$*"; }

main() {
  local argument code=0 address digest installed
  for argument in "$@"; do
    case "$argument" in
      --check | --dry-run) mode=check ;;
      --rollback) mode=rollback ;;
      --forward) mode=forward ;;
      -h | --help)
        echo 'usage: ./scripts/upgrade.sh [--check | --rollback | --forward]'
        exit 0
        ;;
      *) printf 'unknown upgrade option: %s\n' "$argument" >&2; exit 2 ;;
    esac
  done
  (($# <= 1)) || { echo 'Use one option at a time.' >&2; exit 2; }
  trap 'fail "A step failed before the upgrade began. Nothing was changed."' EXIT
  ((EUID != 0)) || fail 'Run this as the normal user. It asks for root access itself. Nothing was changed.'
  installed=/opt/$name/package.json
  # After a power cut the program directory can be missing. The root part puts it back.
  [[ -r "$installed" || -e "/opt/.$name-upgrade/record" ]] || fail 'The service is not installed. Use ./scripts/install.sh. Nothing was changed.'

  if [[ "$mode" == rollback || "$mode" == forward ]]; then
    as_root "$mode"
  fi
  for argument in bun node jq tailscale; do
    command -v "$argument" >/dev/null 2>&1 || fail "A required command is missing: $argument. Nothing was changed."
  done
  node "$repo_root/scripts/version-policy.mjs" at-least "$(node -p 'process.versions.node')" 24.18.0
  node "$repo_root/scripts/version-policy.mjs" at-least "$(bun --version)" 1.3.0
  [[ ! -r "$installed" ]] || node "$repo_root/scripts/version-policy.mjs" upgrade "$(jq -r .version "$installed")" "$(jq -r .version "$gateway/package.json")"
  address="$(tailscale ip -4 2>/dev/null | head -n 1)" || address=''
  [[ -n "$address" ]] || fail 'An authenticated Tailscale IPv4 address is required. Nothing was changed.'

  echo 'Building and testing the new build. The service keeps running.'
  cd "$gateway"
  bun install --frozen-lockfile
  bun run check
  rm -rf -- "$gateway/dist"
  bun run build

  work="$(mktemp -d)"
  mkdir -p "$work/payload/program" "$work/payload/templates"
  cp -R -- dist node_modules package.json bun.lock README.md "$work/payload/program/"
  # Caches of the tests are not part of the program.
  rm -rf -- "$work/payload/program/node_modules/.vite" "$work/payload/program/node_modules/.vitest"
  cp -- bin/*.in "systemd/$name.service.in" "$work/payload/templates/"
  digest="$(tree_digest "$work/payload")"

  if [[ "$mode" == upgrade ]]; then
    echo 'The service now stops for about a minute. Do not run its admin command meanwhile.'
  fi
  as_root "$mode" "$work/payload" "$digest" "$address"
}

# The same digest as in upgrade-root.sh, which checks its copy with it.
tree_digest() {
  (
    cd "$1"
    export LC_ALL=C
    {
      find . \( -type d -printf 'd %p\n' \) -o \( -type l -printf 'l %p %l\n' \) -o \( -type f -perm /111 -printf 'x %p\n' \) | sort
      find . -type f -print0 | sort -z | xargs -0r sha256sum
    } | sha256sum | cut -d' ' -f1
  )
}

as_root() {
  local code=0 elevate=pkexec
  # A user without sudo rights may still be allowed to use pkexec.
  if command -v sudo >/dev/null 2>&1; then
    if [[ ! -t 0 && -z "${DISPLAY:-}" && -z "${WAYLAND_DISPLAY:-}" ]]; then
      if sudo -n -v 2>/dev/null; then elevate=sudo; fi
    elif sudo -v; then
      elevate=sudo
    fi
  fi
  if [[ "$elevate" == pkexec ]]; then
    command -v pkexec >/dev/null 2>&1 || fail 'pkexec is required when sudo is unavailable. Nothing was changed.'
    command -v timeout >/dev/null 2>&1 || fail 'timeout is required when using pkexec. Nothing was changed.'
    if [[ ! -t 0 && -z "${DISPLAY:-}" && -z "${WAYLAND_DISPLAY:-}" ]]; then
      fail 'An upgrade requires an interactive terminal or graphical session to ask for administrator access. Nothing was changed.'
    fi
  fi
  # The root part ignores these signals, so wait for its result.
  trap '' INT TERM HUP QUIT TSTP PIPE
  if [[ "$elevate" == pkexec ]]; then
    # GNU timeout resets SIGTERM for its child; --preserve-status preserves upgrade-root.sh's exit code if it outlives the limit.
    timeout --foreground --preserve-status --kill-after=5 1200 pkexec /usr/bin/bash -p -- "$gateway/scripts/upgrade-root.sh" "$@" || code=$?
  else
    sudo /usr/bin/bash -p -- "$gateway/scripts/upgrade-root.sh" "$@" || code=$?
  fi
  case "$code" in
    10 | 11 | 13)
      # It has already printed the result.
      trap - EXIT
      [[ -z "$work" ]] || rm -rf -- "${work:?}"
      exit $((code - 10))
      ;;
  esac
  result ATTENTION 'No result came back. If root access was refused, nothing was changed. Otherwise run the same command again: it first finishes or undoes what was cut off.'
}

main "$@"
# shellcheck disable=SC2317 # A safeguard: nothing after this may run.
exit
