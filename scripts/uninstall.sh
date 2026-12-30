#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dry_run=no
purge=no
confirmed=no
for argument in "$@"; do
  case "$argument" in
    --dry-run) dry_run=yes ;;
    --purge-state) purge=yes ;;
    --confirm-purge) confirmed=yes ;;
    -h|--help)
      echo 'usage: ./scripts/uninstall.sh [--dry-run] [--purge-state --confirm-purge]'
      exit 0
      ;;
    *) printf 'unknown uninstall option: %s\n' "$argument" >&2; exit 2 ;;
  esac
done

if [[ "$confirmed" == yes && "$purge" != yes ]]; then
  echo '--confirm-purge requires --purge-state' >&2
  exit 2
fi
if [[ "$purge" == yes && "$confirmed" != yes && "$dry_run" != yes ]]; then
  echo 'permanent state deletion requires --purge-state --confirm-purge' >&2
  exit 2
fi

echo 'Uninstall plan'
echo '- stop and disable giggabit-agent-mail-service.service'
echo '- remove installed program files, launchers, and service unit'
echo '- turn the account page off and forget its registered devices'
echo '- remove what the last upgrade saved: the earlier build, and the copy of the stored data'
if [[ "$purge" == yes ]]; then
  echo '- permanently delete encrypted provider state, audit state, the encrypted vault credential, and the account of the service'
else
  echo '- preserve encrypted provider state, audit state, and the encrypted vault credential'
fi

if [[ "$dry_run" == yes ]]; then
  echo 'Dry run complete; no files, credentials, or services were changed.'
  exit 0
fi

mode=preserve
[[ "$purge" == yes ]] && mode=purge
if ((EUID == 0)); then
  exec "$repo_root/gateway/scripts/uninstall-system-service.sh" "$mode"
fi
command -v pkexec >/dev/null 2>&1 || { echo 'pkexec is required' >&2; exit 1; }
command -v timeout >/dev/null 2>&1 || { echo 'timeout is required' >&2; exit 1; }
if [[ ! -t 0 && -z "${DISPLAY:-}" && -z "${WAYLAND_DISPLAY:-}" ]]; then
  echo 'Uninstallation requires an interactive terminal or graphical session to ask for administrator access.' >&2
  exit 1
fi
status=0
timeout --foreground --preserve-status --kill-after=5 120 pkexec "$repo_root/gateway/scripts/uninstall-system-service.sh" "$mode" || status=$?
if [[ "$status" -eq 124 || "$status" -eq 143 ]]; then
  echo 'Administrator authorization timed out.' >&2
fi
exit "$status"
