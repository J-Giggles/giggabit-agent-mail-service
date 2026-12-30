#!/usr/bin/bash
# Tests upgrade-root.sh with small made-up builds, in private namespaces with a stand-in for systemd. It cannot reach
# an installed service. `upgrade.test.sh all` also kills the script after every single command.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${1:-}" != inside ]]; then
  private=(unshare --user --map-root-user --mount --pid --fork --mount-proc)
  if ! "${private[@]}" true 2>/dev/null; then
    [[ -z "${CI:-}" ]] || { echo 'The upgrade tests need user namespaces, which this host refuses.' >&2; exit 1; }
    echo 'Upgrade tests skipped: this host has no user namespaces.'
    exit 0
  fi
  if [[ "${1:-}" != all ]]; then
    # The groups do not depend on each other, so they run side by side.
    logs="$(mktemp -d)" status=0 pids=()
    trap 'rm -rf -- "${logs:?}"' EXIT
    # shellcheck disable=SC2086 # GROUPS_TO_RUN is a list.
    set -- ${GROUPS_TO_RUN:-july v010 shared failures account checks stored-data builds roles user-part}
    for group in "$@"; do "${private[@]}" bash "${BASH_SOURCE[0]}" inside cases "$group" > "$logs/$group" 2>&1 & pids+=($!); done
    for pid in "${pids[@]}"; do wait "$pid" || status=1; done
    for group in "$@"; do echo "-- $group"; cat "$logs/$group"; done
    exit "$status"
  fi
  jobs=${JOBS:-4} status=0 pids=()
  for ((job = 0; job < jobs; job++)); do
    "${private[@]}" bash "${BASH_SOURCE[0]}" inside kills "$job" "$jobs" & pids+=($!)
  done
  for pid in "${pids[@]}"; do wait "$pid" || status=1; done
  exit "$status"
fi

name=giggabit-agent-mail-service unit=$name.service
program=/opt/$name work=/opt/.$name-upgrade
t="$(mktemp -d)"
# Lazy, because a process that is just ending can still use it.
trap 'umount --lazy "$t/node" 2>/dev/null || true; rm -rf --one-file-system -- "${t:?}"' EXIT
mkdir "$t"/{fake,state,builds}
# Node.js may be below a directory that is about to be covered.
touch "$t/node"
mount --bind "$(node -p process.execPath)" "$t/node"
real_node=$t/node
for directory in /opt /run /etc /var/lib /usr/local; do mount -t tmpfs tmpfs "$directory"; done
mkdir -p /etc/systemd/system /etc/credstore.encrypted /usr/local/{bin,libexec} /var/lib/clamav "/var/lib/$name"
echo 'root:x:0:0::/:/bin/sh
tester:x:0:0::/:/bin/sh
other:x:0:0::/:/bin/sh' > /etc/passwd
printf '%s:x:0:\n' root tester other giggabit-mail > /etc/group
cp /etc/passwd "$t/passwd"
touch /var/lib/clamav/main.cvd "/etc/credstore.encrypted/$name-vault-master"
echo state > "/var/lib/$name/outbound-state.sqlite"

fake() { cat > "$t/fake/$1"; sed -i "s#@T@#$t#g; s#@NODE@#$real_node#g" "$t/fake/$1"; chmod 755 "$t/fake/$1"; }
fake node <<< $'#!/bin/sh\nif [ -e @T@/state/old-node ] && [ "$1" = -p ]; then echo 24.9.1; else exec @NODE@ "$@"; fi'
fake runuser <<'FAKE'
#!/usr/bin/bash
shift 3
if [[ "$1" == tar && -e @T@/state/no-space ]]; then echo part; exit 1; fi
[[ "$1" != du || ! -e @T@/state/no-du ]] || exit 1
[[ "$1" != find || ! -e @T@/state/no-find ]] || exit 1
exec "$@"
FAKE
for command in openssl systemd-creds tailscale bwrap clamscan setfacl; do fake "$command" <<< $'#!/bin/sh\nexit 0'; done
# There is only one real user in here, so these two note who would own the stored data and the operator policy.
fake useradd <<'FAKE'
#!/usr/bin/bash
[[ ! -e @T@/state/no-useradd ]] || exit 1
echo "$*" >> @T@/state/useradd
echo "${*: -1}:x:0:0::/:/usr/sbin/nologin" >> /etc/passwd
FAKE
fake chown <<'FAKE'
#!/usr/bin/bash
case "${*: -1}" in
  /var/lib/giggabit-agent-mail-service) [[ ! -e @T@/state/no-chown-${2%%:*} ]] || { [[ ! -e @T@/state/extra-draft ]] || mkdir -p /var/lib/giggabit-agent-mail-service/.renewed/deep; exit 1; }; echo "${2%%:*}" > @T@/state/owner ;;
  /var/lib/giggabit-agent-mail-service/*) [[ "$(cat @T@/state/owner)" == root ]] || echo 'copy in an open folder' >> @T@/state/unsafe ;;
  /etc/giggabit-agent-mail-service) echo "$1 $2" >> @T@/state/policy-chowns; [[ "$2" == root:* ]] && echo "${2#*:}" > @T@/state/policy-group ;;
  *) exec /usr/bin/chown "$@" ;;
esac
FAKE
fake stat <<'FAKE'
#!/usr/bin/bash
if [[ "$*" == '-c %U /var/lib/giggabit-agent-mail-service' ]]; then cat @T@/state/owner; else exec /usr/bin/stat "$@"; fi
FAKE
fake id <<'FAKE'
#!/usr/bin/bash
# As on a real host, where each of these users has a group of its own.
if [[ "$1" == -gn ]]; then grep -q "^$2:" /etc/passwd && echo "$2"; else exec /usr/bin/id "$@"; fi
FAKE
fake mv <<'FAKE'
#!/usr/bin/bash
# Debian 12 knows neither of these options.
[[ ! ( -e @T@/state/no-exchange && "$*" =~ --(exchange|no-copy) ) ]] || { echo "mv: unrecognized option" >&2; exit 1; }
/usr/bin/mv "$@" || exit
if [[ -e @T@/state/kill-between-renames && "$*" == *-upgrade/old/program ]]; then
  rm @T@/state/kill-between-renames; kill -KILL $PPID
fi
FAKE
# Starts only a complete build whose unit, launchers, and program belong together closely enough to run.
fake systemctl <<'FAKE'
#!/usr/bin/bash
s=@T@/state name=giggabit-agent-mail-service
echo "$*" >> $s/log
case "$1" in
  show) case "$4" in
      User) if [[ -e $s/other-user ]]; then echo other; else sed -n 's/^User=//p' /etc/systemd/system/$name.service; fi ;; ActiveState) cat $s/active ;; SubState) cat $s/sub 2>/dev/null || echo x ;;
      FragmentPath) echo /etc/systemd/system/$name.service ;;
    esac ;;
  is-enabled) [[ ! -e $s/disabled ]] || { echo disabled; exit 1; }; echo enabled ;;
  stop) if [[ "$2" != $name.service ]]; then kill -KILL "$(cat $s/check-pid 2>/dev/null)" 2>/dev/null; sleep 0.1; exit 0; fi
    [[ ! -e $s/no-stop ]] || exit 1
    rm -f $s/sub; echo inactive > $s/active ;;
  start)
    build="$(sed -n "s/.*build = '\(.*\)'.*/\1/p" /opt/$name/dist/gateway.js 2>/dev/null)"
    [[ -n "$build" ]] || exit 1
    [[ ! -e $s/no-start-$build ]] || exit 1
    # A service cannot read data that belongs to another user.
    [[ "$(cat $s/owner)" == "$(sed -n 's/^User=//p' /etc/systemd/system/$name.service)" ]] || { echo start >> $s/wrong-owner; exit 1; }
    ! grep -q operator-config /etc/systemd/system/$name.service || [[ -e /etc/$name/operator.json ]] || exit 1
    echo active > $s/active ;;
esac
FAKE
fake systemd-run <<'FAKE'
#!/usr/bin/bash
s=@T@/state; echo "$*" >> $s/checks
[[ "$*" == *"User=$(cat $s/owner) "* ]] || { echo check >> $s/wrong-owner; exit 1; }
[[ "$(cat $s/active)" != active ]] || { echo running >> $s/unsafe; exit 1; }
if [[ -e $s/kill-in-check ]]; then
  rm $s/kill-in-check
  (exec -a "node /opt/giggabit-agent-mail-service/dist/admin-main.js check-state" sleep 60) >/dev/null 2>&1 9>&- & echo $! > $s/check-pid
  kill -KILL "$(ps -o ppid= $PPID | tr -d ' ')" $PPID; exit 1
fi
[[ ! -e $s/extra-link ]] || { rm $s/extra-link; ln -s /nowhere /var/lib/giggabit-agent-mail-service/audit.sqlite; }
[[ ! -e $s/all-bad ]] || { echo '{"ok":false,"logins":{"july":0,"public":0,"unreadable":2},"problems":["logins"]}'; exit 1; }
[[ ! -e $s/bad-closed ]] || { echo '{"ok":false,"logins":{"july":2,"public":0,"unreadable":0},"closed_accounts":{"readable":1,"unreadable":1},"problems":["closed_accounts"]}'; exit 1; }
[[ ! -e $s/bad-state ]] || { echo '{"ok":false,"logins":{"july":1,"public":0,"unreadable":1},"problems":["logins"]}'; exit 1; }
[[ "$*" != *--adopt-july* ]] || echo july > $s/format
july=0 public=0; if [[ "$(cat $s/format)" == july ]]; then july=2; else public=2; fi
echo "{\"ok\":true,\"logins\":{\"july\":$july,\"public\":$public,\"unreadable\":0},\"problems\":[]}"
FAKE

tree_digest() { bash -c "$(sed -n '/^digest() {/,/^}/p' "$here/../gateway/scripts/upgrade-root.sh"); export LC_ALL=C; digest \"\$1\"" _ "$1"; }
# What stage() writes for the launchers and unit of a new build, which it renders without executable bits.
write_files_digest() {
  rm -rf "$t/plain"; cp -R --no-preserve=mode "$1/files" "$t/plain"
  tree_digest "$t/plain" > "$1/program/files.digest"
}

# make_build NAME LABELS CHECKS USER: a complete slot, as an installation of that build has it.
make_build() {
  local b=$t/builds/$1 file
  mkdir -p "$b"/{program/{dist,bin,node_modules/.bin},files}
  echo "$1" > "$b/program/build"
  echo '{"type":"module","version":"0.1.0"}' > "$b/program/package.json"
  for file in gateway mcp-handler imap-smtp-provider http-server; do echo "export const build = '$1';" > "$b/program/dist/$file.js"; done
  echo "export const labels = '$2';" > "$b/program/dist/vault.js"
  echo "// $3" > "$b/program/dist/admin-main.js"
  ln -s ../../dist/vault.js "$b/program/node_modules/.bin/tool"
  printf '#!/bin/sh\nexec %s %s/dist/service-main.js "$@"\n' "$t/fake/node" "$program" > "$b/program/bin/$name"
  # shellcheck disable=SC2016 # The launcher expands this.
  printf '#!/bin/sh\n# %s\n[ "$(cat %s/state/active)" = active ] && [ ! -e %s/state/bad-tools-%s ] && echo '\''{"result":{"tools":[{"name":"send"}]}}'\''\n' "$1" "$t" "$t" "$1" > "$b/files/agent"
  printf '#!/bin/sh\n# %s admin\n' "$1" > "$b/files/admin"
  printf '#!/bin/sh\n# %s root\n' "$1" > "$b/files/admin-root"
  printf '# %s\n[Service]\nUser=%s\nExecStart=x\n' "$1" "$4" > "$b/files/unit"
  [[ "$4" == tester ]] || printf '[X-Giggabit]\nAgentUser=tester\n' >> "$b/files/unit"
  [[ "$1" == july ]] || echo '# --operator-config' >> "$b/files/unit"
  chmod 755 "$b"/files/{agent,admin,admin-root} "$b/program/bin/$name"
  [[ "$3" == none ]] || write_files_digest "$b"
}
account=giggabit-mail
make_build july host-mail-vault none tester
make_build v010 giggabit-agent-mail-service-vault none tester
# Reads both kinds of login, and still runs under the account of the operator.
make_build shared 'host-mail-vault giggabit-agent-mail-service-vault' check-state tester
make_build next 'host-mail-vault giggabit-agent-mail-service-vault' check-state $account
make_build later 'host-mail-vault giggabit-agent-mail-service-vault' check-state $account
# The same program as next, with another unit.
cp -R --no-dereference "$t/builds/next" "$t/builds/unit"; echo '# hardened' >> "$t/builds/unit/files/unit"; write_files_digest "$t/builds/unit"

# The build as upgrade.sh hands it over, with values of the host still to fill in.
make_payload() {
  local p=$t/payload-$1 b=$t/builds/$1
  mkdir "$p"; cp -R --no-dereference "$b/program" "$p/program"; rm -r "$p/program/bin" "$p/program/files.digest"; mkdir "$p/templates"
  sed "s#$t/fake/node#@NODE_BIN@#" "$b/program/bin/$name" > "$p/templates/$name.in"
  cp "$b/files/agent" "$p/templates/$name-agent.in"; cp "$b/files/admin" "$p/templates/$name-admin.in"
  cp "$b/files/admin-root" "$p/templates/$name-admin-root.in"
  sed "s#=$account\$#=@RUNTIME_USER@#; s#=tester\$#=@AGENT_USER@#" "$b/files/unit" > "$p/templates/$unit.in"
}
make_payload next; make_payload later; make_payload unit
# Kept, so that a long run does not depend on the checkout.
declare -A payload_digests
for build in next later unit; do payload_digests[$build]="$(tree_digest "$t/payload-$build")"; done

# The script under test, with the stand-ins first in its path. KILL_AT stops it after that many commands.
sed "s#^export PATH=#export PATH=$t/fake:#; s#^umask 022#umask 022; . $t/hook#" "$here/../gateway/scripts/upgrade-root.sh" > "$t/script"
cp "$here/../gateway/scripts/stored-data.sh" "$t/"
grep -q "$t/hook" "$t/script" && grep -q "PATH=$t/fake" "$t/script"
cat > "$t/hook" <<'HOOK'
commands_run=0
count_command() {
  [[ $BASH_SUBSHELL == 0 && ( ${phase:-} == changing || -n "${record_phase:-}" ) ]] || return 0
  commands_run=$((commands_run + 1))
  echo $commands_run > "$COUNT_FILE"
  [[ $commands_run != "${KILL_AT:-0}" ]] || kill -KILL $$
}
if [[ -n "${COUNT_FILE:-}" ]]; then set -T; trap count_command DEBUG; fi
HOOK

file_of() { case "$1" in agent) echo "/usr/local/bin/$name-agent" ;; admin) echo "/usr/local/bin/$name-admin" ;; unit) echo "/etc/systemd/system/$unit" ;; *) echo "/usr/local/libexec/$name-admin-root" ;; esac; }
owner_of() { sed -n 's/^User=//p' "$t/builds/$1/files/unit"; }
reset() { # BUILD STATE FORMAT
  local file
  rm -rf "$program" "$work" "/etc/${name:?}" "$t"/state/*
  cp "$t/passwd" /etc/passwd
  rm -rf "/var/lib/${name:?}"; mkdir "/var/lib/$name"; echo state > "/var/lib/$name/outbound-state.sqlite"
  owner_of "$1" | tee "$t/state/owner" > "$t/state/policy-group"
  [[ "$(cat "$t/state/owner")" == tester ]] || echo "$account:x:0:0::/:/usr/sbin/nologin" >> /etc/passwd
  cp -R --no-dereference "$t/builds/$1/program" "$program"
  for file in agent admin unit admin-root; do cp "$t/builds/$1/files/$file" "$(file_of "$file")"; done
  [[ "$1" == july ]] || { mkdir "/etc/$name"; echo '{}' > "/etc/$name/operator.json"; }
  echo "$2" > "$t/state/active"; echo "$3" > "$t/state/format"
}
run() { # check|upgrade BUILD, rollback, or forward
  local args=("$1")
  [[ "$1" == rollback || "$1" == forward ]] || args+=("$t/payload-$2" "${3:-${payload_digests[$2]:-$(tree_digest "$t/payload-$2")}}" 100.64.0.1)
  out="$(bash -p -- "$t/script" "${args[@]}" 2>&1)" && code=0 || code=$?
  last="${out##*$'\n'}"
}

failures=0
bad() { echo "FAIL $1: $2"; [[ -z "${out:-}" ]] || tail -8 <<< "$out"; failures=$((failures + 1)); }
# Exactly one complete build, with its own launchers and unit, and nothing half done.
whole() { # CASE BUILD STATE [PREVIOUS]
  local file
  diff -r --no-dereference "$t/builds/$2/program" "$program" >/dev/null || { bad "$1" "the program is not $2"; return; }
  for file in agent admin unit admin-root; do
    cmp -s "$t/builds/$2/files/$file" "$(file_of "$file")" || { bad "$1" "$file does not belong to $2"; return; }
    [[ "$(stat -c %a "$(file_of "$file")")" == "$(stat -c %a "$t/builds/$2/files/$file")" ]] || { bad "$1" "$file has the wrong mode"; return; }
  done
  [[ "$(cat "$t/state/active")" == "$3" ]] || { bad "$1" "the service is $(cat "$t/state/active"), not $3"; return; }
  [[ "$(cat "$t/state/owner")" == "$(owner_of "$2")" ]] || { bad "$1" "the stored data belongs to $(cat "$t/state/owner"), not to the user of $2"; return; }
  [[ ! -e "/etc/$name" || "$(cat "$t/state/policy-group")" == "$(owner_of "$2")" ]] || { bad "$1" "the service of $2 cannot read the operator policy"; return; }
  [[ "$(cat "/var/lib/$name/outbound-state.sqlite")" == state && -z "$(find "/var/lib/$name" -name .renewed -o -type l)" ]] || { bad "$1" 'the stored data is not whole'; return; }
  [[ ! -e "$t/state/wrong-owner" ]] || { bad "$1" "a $(head -n 1 "$t/state/wrong-owner") ran as a user who does not own the stored data"; return; }
  [[ ! -e "$t/state/unsafe" ]] || { bad "$1" 'stored data was checked while the service ran'; return; }
  for file in "$work"/{record,new,old}; do [[ ! -e "$file" ]] || { bad "$1" "$file is left"; return; }; done
  if [[ -n "${4:-}" ]]; then
    if ! diff -r --no-dereference "$t/builds/$4/program" "$work/previous/program" >/dev/null ||
      ! diff -r "$t/builds/$4/files" "$work/previous/files" >/dev/null; then
      bad "$1" "the saved build is not $4"
    fi
  fi
  return 0
}
expect() { # CASE RESULT BUILD STATE [PREVIOUS]
  local before=$failures
  [[ "$last" == "$2"* ]] || bad "$1" "expected $2"
  ((failures > before)) || whole "$1" "$3" "$4" "${5:-}"
  ((failures > before)) || echo "ok   $1"
}

moves() {
  local from=$1
  format=public; [[ "$from" != july ]] || format=july
  for state in active inactive; do
    for exchange in yes no; do
      reset "$from" $state $format; [[ $exchange == yes ]] || touch "$t/state/no-exchange"
      run upgrade next; expect "upgrade from $from, $state, exchange $exchange" PASS next $state "$from"
      run rollback; expect '  and back' PASS "$from" $state next
      run rollback; expect '  and back once more changes nothing' 'PASS: The earlier build is back already. The service' "$from" $state next
      run forward; expect '  and forward again' PASS next $state "$from"
      run forward; expect '  and forward once more changes nothing' 'PASS: The newer build is in place already. The service' next $state "$from"
      run upgrade later; expect '  and on to a later build' PASS later $state next
      run upgrade later; expect '  and the same build again' 'PASS: This build is already installed. Nothing' later $state next
    done
  done
}
failure_cases() {
  reset july active july; run upgrade next
  grep -q -- '--adopt-july' "$t/state/checks" || bad 'adopting' 'the July format was not adopted'
  [[ "$(stat -c '%a %a' "$work/record" 2>/dev/null)" == '' && "$(stat -c %a "$work")" == 711 && "$(stat -c %a "$work/state.tar")" == 600 ]] || bad 'modes' 'the work directory is open'
  [[ "$(cat "/etc/$name/operator.json")" == '{"magic_link":{"enabled":false}}' ]] || bad 'policy' 'no policy was created'
  reset v010 active july; run upgrade next; run rollback; expect 'no way back to a build that cannot read every login' 'FAIL: The new build cannot read everything' next active v010

  for reason in no-start-next bad-tools-next bad-state no-stop; do
    reset july active july; touch "$t/state/$reason"; run upgrade next
    if [[ $reason == no-stop ]]; then
      [[ "$last" == ATTENTION* ]] || bad "$reason" 'expected ATTENTION'
      rm "$t/state/no-stop"; run rollback; expect 'a service that did not stop, then a second run' 'PASS: The old build is back' july active
    else
      expect "upgrade with $reason" 'FAIL' july active
    fi
  done
}
account_cases() {
  reset july active july; run check next
  [[ ! -e "$t/state/useradd" ]] || bad 'the service account' '--check created it'
  grep -q "account of its own: $account" <<< "$out" || bad 'the service account' '--check does not announce it'
  # The new owner gets files of its own.
  exec 7< "/var/lib/$name/outbound-state.sqlite"
  run upgrade next
  [[ "/dev/fd/7" -ef "/var/lib/$name/outbound-state.sqlite" ]] && bad 'the stored data' 'the account of the service did not get a file of its own'
  exec 7<&-
  run rollback; run forward
  [[ "$(wc -l < "$t/state/useradd")" == 1 ]] || bad 'the service account' 'it was not created exactly once'
  grep -q -- '--system .*--shell /usr/sbin/nologin' "$t/state/useradd" || bad 'the service account' 'somebody could sign in with it'
  reset july active july; touch "$t/state/no-useradd"; run upgrade next; expect 'no service account' 'FAIL: The account of the service could not be prepared. The old build is back' july active
  reset july active july; echo "$account:x:0:0::/:/bin/sh" >> /etc/passwd; run upgrade next
  expect 'an account that somebody uses' 'FAIL: The account of the service could not be prepared. The old build is back' july active
  reset july active july; touch "$t/state/no-chown-$account"; run upgrade next; expect 'stored data that cannot change hands' 'FAIL: The stored data could not be handed over' july active
  reset july active july; touch "$t/state/no-chown-$account"; touch "$t/state/extra-draft"; run upgrade next
  expect 'a leftover draft on the way back' 'FAIL: The stored data could not be handed over' july active
  reset july active july; run upgrade next; touch "$t/state/no-chown-tester"; run rollback; expect '  nor on the way back' 'FAIL: The stored data could not be handed over' next active july
  reset july active july; ln -s "$t/elsewhere" "/var/lib/$name/audit.sqlite"; run upgrade next
  # It is still there, because nothing was changed.
  rm "/var/lib/$name/audit.sqlite" || bad 'stored data with a link' 'the link is gone'
  expect 'stored data with a link' 'FAIL: The stored data contains something else than files. Nothing was changed.' july active
  ! grep -qE '^(stop|start)' "$t/state/log" || bad 'stored data with a link' 'the service was touched'
  # A renewal of the certificate must not stop the way back.
  reset july active july; touch "$t/state/no-start-next"; run upgrade next
  grep -q "^stop $name-certificate.service$" "$t/state/log" || bad 'the renewal of the certificate' 'it was not stopped before going back'
  # The folder of the policy changes hands before what is in it, and is closed to others.
  reset v010 active public; chmod 755 "/etc/$name"; run upgrade next
  [[ "$last" == PASS* && "$(head -n 1 "$t/state/policy-chowns")" == "-h root:$account" && "$(stat -c %a "/etc/$name")" == 750 ]] || bad 'the folder of the policy' 'it was not closed first'
  # Whoever goes back has to know whose data it is then.
  owner_said() { grep -c '^The stored data belongs to the user tester again\.$' <<< "$out" || true; }
  reset july active july; run upgrade next; [[ "$(owner_said)" == 0 ]] || bad 'the owner of the stored data' 'it is named after an upgrade'
  for _ in 1 2; do run rollback; [[ "$last" == PASS* && "$(owner_said)" == 1 ]] || bad 'the owner of the stored data' 'it is not named after going back'; done
  run forward; [[ "$(owner_said)" == 0 ]] || bad 'the owner of the stored data' 'it is named after going forward'
  touch "$t/state/no-start-later"; run upgrade later; [[ "$last" == FAIL* && "$(owner_said)" == 0 ]] || bad 'the owner of the stored data' 'it is named although nothing changed'
  reset july active july; touch "$t/state/no-start-next"; run upgrade next; [[ "$last" == FAIL* && "$(owner_said)" == 1 ]] || bad 'the owner of the stored data' 'it is not named after a failed upgrade'
  reset july active july; touch "$t/state/no-useradd"; run upgrade next
  [[ "$last" == FAIL* && "$(owner_said)" == 0 ]] || bad 'the owner of the stored data' 'it is named although the data stayed where it was'
  # Recovery hands the data back, and then the upgrade goes on.
  reset july active july; touch "$t/state/kill-between-renames" "$t/state/no-exchange"; run upgrade next
  [[ "$code" == 137 && "$(cat "$t/state/owner")" == "$account" ]] || bad 'the owner of the stored data' 'the run was not killed after the hand-over'
  run upgrade next; [[ "$last" == PASS* && "$(owner_said)" == 0 ]] || bad 'the owner of the stored data' 'the former one is named at the end'
  # A build without the account page runs as the user of the agents, who must not read its settings.
  reset july active july; run upgrade next
  for file in operator-page.json page-certificate.pem page-key.pem; do echo x > "/etc/$name/$file"; chmod 640 "/etc/$name/$file"; done
  page_modes() { stat -c %a "/etc/$name"/{operator-page.json,page-certificate.pem,page-key.pem} | sort -u; }
  run rollback; [[ "$last" == PASS* && "$(page_modes)" == 600 ]] || bad 'the settings of the account page' 'an older build could read them'
  run forward; [[ "$last" == PASS* && "$(page_modes)" == 640 ]] || bad 'the settings of the account page' 'the service cannot read them again'
  # Undo also works when something else than files appears meanwhile.
  reset july active july; run upgrade next; touch "$t/state/extra-link" "$t/state/bad-state"; run rollback
  expect 'a link that appears during a rollback' 'FAIL: The new build cannot read everything' next active july
  # remove-old-key deletes the saved copy.
  reset july active july; run upgrade next; rm "$work/state.tar"; run rollback; expect 'a way back without the saved copy' 'PASS: The earlier build is back' july active next
  [[ -s "$work/state.tar" ]] || bad 'a way back without the saved copy' 'it saved no new copy'
  rm "$work/state.tar"; run forward; expect '  and forward again' PASS next active july
  reset next active july; touch "/var/lib/$name/.key-change"; run upgrade later
  expect 'an unfinished change of the master key' 'FAIL: A change of the master key was cut off. Run this first' next active
  # As after an upgrade with a script from before the account.
  reset next active july; run upgrade later; sed -i '/AgentUser/d' "$(file_of unit)"; run upgrade next
  expect 'a unit that does not name the user of the agents' PASS next active
  reset next active july; sed -i '/AgentUser/d' "$(file_of unit)"; run upgrade later
  [[ "$last" == 'FAIL: The user whose agents use the service is unknown. Nothing was changed.' ]] || bad 'an unknown user of the agents' 'it was not refused'
  reset july active july; touch "$t/state/other-user"; run upgrade next; rm "$t/state/other-user"
  expect 'a unit whose user was changed elsewhere' 'FAIL: The user of the service is set somewhere else than in its unit file. Nothing was changed.' july active

}
check_cases() {
  reset next active july; run upgrade later; touch "$t/state/no-start-next"; run rollback; expect 'a failed rollback keeps its target' FAIL later active next
  rm "$t/state/no-start-next"; run rollback; expect '  and works later' PASS next active later
  reset july activating july; echo auto-restart > "$t/state/sub"; touch "$t/state/no-start-july" "$t/state/no-start-next"; run upgrade next
  expect 'a service that was failing before' 'FAIL: The service did not start. The old build is back. Its service was already failing before.' july inactive
  reset july activating july; echo auto-restart > "$t/state/sub"; run upgrade next; expect 'an upgrade repairs a failing service' PASS next active july

  reset july active july; cp -R --no-dereference /opt "$t/before"
  run check next; expect '--check' 'PASS: Ready to upgrade' july active
  diff -r --no-dereference "$t/before" /opt || bad '--check' 'it changed something'
  ! grep -qE 'stop|start' "$t/state/log" || bad '--check' 'it touched the service'
  run upgrade next 0000; expect 'a changed build' 'FAIL: The new build changed while it was copied. Nothing was changed.' july active
  cp -R --no-dereference "$t/payload-next" "$t/payload-link"; ln -s /etc/passwd "$t/payload-link/program/dist/passwd"
  run upgrade link; expect 'a build with a link that leads outside' 'FAIL: The new build has a link' july active
  run rollback; expect 'rollback without an earlier build' 'FAIL: There is no other build' july active
  echo x >> "$program/dist/vault.js"; sed -i 's/host-mail-vault//' "$program/dist/vault.js"; run upgrade next
  [[ "$last" == 'FAIL: The installed build is unknown'* ]] || bad 'an unknown build' 'it was not refused'
  reset next active july; run upgrade later; echo x >> "$work/previous/program/dist/gateway.js"
  for _ in 1 2; do run rollback; [[ "$last" == 'FAIL: The other build is damaged'* ]] || bad 'a damaged earlier build' 'it was not refused'; done
  whole 'a damaged earlier build' later active

  reset july active july
  # A process whose command line is that of the admin command.
  (exec -a "node $program/dist/admin-main.js list" sleep 30) & sleep 0.2
  run upgrade next; expect 'a running admin command' 'FAIL: An admin command is running. Finish it first. Nothing was changed.' july active
  ! grep -qE '^(stop|start)' "$t/state/log" || bad 'a running admin command' 'the service was touched'
  kill %% 2>/dev/null; wait 2>/dev/null || true
  reset next active july; (exec -a "node $program/dist/operator-cli.js page-setup" sleep 30) & sleep 0.2
  run upgrade later; expect 'a running command of the account page' 'FAIL: An admin command is running. Finish it first. Nothing was changed.' next active
  kill %% 2>/dev/null; wait 2>/dev/null || true
  reset next active july; touch "$t/state/bad-closed"; run upgrade later; expect 'a damaged login of a closed account' FAIL next active
  grep -q 'closed to agents has a damaged login' <<< "$out" || bad 'a damaged login of a closed account' 'it does not say what to do'
  reset july active july
  [[ "$(stat -c %a "/run/$name-upgrade.lock")" == 600 ]] || bad 'the lock' 'other users can hold it'
  (exec 8> "/run/$name-upgrade.lock"; flock 8; run upgrade next; [[ "$last" == 'FAIL: Another upgrade is running'* ]]) || bad 'two upgrades at once' 'the second was not refused'
  whole 'two upgrades at once' july active
  umask 077; run upgrade next; umask 022; expect 'a caller with a strict umask' PASS next active july
}

# The whole path through upgrade.sh, as a normal user, with stand-ins for the build tools and for sudo.
user_part() {
  local repo=$t/repo b=$t/payload-next/program
  mkdir -p "$repo"/{scripts,gateway/{scripts,bin,systemd}}
  cp "$here"/{upgrade.sh,version-policy.mjs} "$repo/scripts/"
  cp "$t/script" "$repo/gateway/scripts/upgrade-root.sh"; cp "$t/stored-data.sh" "$repo/gateway/scripts/"
  cp "$t/payload-next/templates/$name"{,-agent,-admin,-admin-root}.in "$repo/gateway/bin/"
  cp "$t/payload-next/templates/$unit.in" "$repo/gateway/systemd/"
  cp -R --no-dereference "$b/package.json" "$b/node_modules" "$repo/gateway/"
  touch "$repo/gateway/bun.lock" "$repo/gateway/README.md"
  cp -R "$b/dist" "$t/built"; cp "$b/build" "$t/built/"
  fake bun <<'FAKE'
#!/usr/bin/bash
echo "bun $*" >> @T@/state/log
case "$*" in --version) echo 1.3.9 ;; 'run check') [[ ! -e @T@/state/bad-tests ]] ;; 'run build') cp -R @T@/built dist; rm dist/build ;; esac
FAKE
  fake sudo <<'FAKE'
#!/usr/bin/bash
[[ ! -e @T@/state/no-sudo ]] || exit 1
[[ "$1" != -v && "$*" != '-n -v' ]] || exit 0
exec unshare --user --map-root-user "$@"
FAKE
  fake pkexec <<'FAKE'
#!/bin/sh
echo "pkexec $*" >> @T@/state/log
if [ -e @T@/state/pkexec-hang ]; then exec sleep 60; fi
exit 127
FAKE
  fake timeout <<'FAKE'
#!/bin/sh
echo "timeout $*" >> @T@/state/timeout-log
if [ -e @T@/state/pkexec-hang ] && [ "$1" = --foreground ] && [ "$2" = --preserve-status ] && [ "$3" = --kill-after=5 ]; then
  shift 4
  exec /usr/bin/timeout --foreground --preserve-status --kill-after=1 1 "$@"
fi
exec /usr/bin/timeout "$@"
FAKE
  fake tailscale <<< $'#!/bin/sh\n[ ! -e @T@/state/no-tailscale ] || exit 1\necho 100.64.0.1'
}
as_user() {
  out="$(env -u DISPLAY -u WAYLAND_DISPLAY PATH="$t/fake:$PATH" unshare --user --map-user=1000 --map-group=1000 bash "$t/repo/scripts/upgrade.sh" "$@" </dev/null 2>&1)" && code=0 || code=$?
  last="${out##*$'\n'}"
}
as_display_user() {
  out="$(DISPLAY=:0 PATH="$t/fake:$PATH" unshare --user --map-user=1000 --map-group=1000 bash "$t/repo/scripts/upgrade.sh" </dev/null 2>&1)" && code=0 || code=$?
  last="${out##*$'\n'}"
}
says() { if [[ "$code" == "$2" && "$last" == "$3"* ]]; then echo "ok   $1"; else bad "$1" "expected $2 $3, got $code"; fi; }

stored_data_cases() {
  reset july active july; run upgrade next; run upgrade unit; expect 'a build that differs only in its unit' PASS unit active next

  reset july active july; run upgrade next; echo good > "$work/state.tar"
  touch "$t/state/no-space"; run upgrade later; expect 'no space for the stored data' 'FAIL: The stored data could not be copied.' next active july
  [[ "$(cat "$work/state.tar")" == good && -z "$(find "$work" -name '.state*' -o -name 'state.new')" ]] || bad 'no space for the stored data' 'the last good copy was lost, or a draft is left'
  rm "$t/state/no-space"; touch "$t/state/bad-state"; run upgrade later; expect 'damaged stored data' 'FAIL: The new build cannot read everything' next active july
  [[ "$(cat "$work/state.tar")" == good ]] || bad 'damaged stored data' 'it replaced the last good copy'
  mount -t tmpfs -o size=150M tmpfs /opt
  reset july active july; head -c 80M /dev/zero > "/var/lib/$name/large"
  run upgrade next; expect 'too little space for the stored data' 'FAIL: There is not enough free space' july active
  ! grep -qE '^(stop|start)' "$t/state/log" || bad 'too little space for the stored data' 'the service was touched'
  umount /opt; rm "/var/lib/$name/large"
  # Where the stored data has a file system of its own.
  reset july active july; mount -t tmpfs -o size=100M tmpfs "/var/lib/$name"
  echo state > "/var/lib/$name/outbound-state.sqlite"; head -c 60M /dev/zero > "/var/lib/$name/large"
  run upgrade next; expect 'too little space beside the stored data' "FAIL: There is not enough free space in /var/lib/$name for" july active
  ! grep -qE '^(stop|start)' "$t/state/log" || bad 'too little space beside the stored data' 'the service was touched'
  umount "/var/lib/$name"
  reset july active july; touch "$t/state/no-find"; run upgrade next
  expect 'stored data that cannot be looked through' 'FAIL: The stored data could not be looked through. Nothing was changed.' july active
  ! grep -qE '^(stop|start)' "$t/state/log" || bad 'stored data that cannot be looked through' 'the service was touched'

  reset july active july
  { closed=0; bash -p -- "$t/script" upgrade "$t/payload-next" "${payload_digests[next]}" 100.64.0.1 2>&1 || closed=$?; echo "$closed" > "$t/code"; } | true
  out='' last="$(cat "$t/code")"; expect 'a closed output' 10 next active july

  reset july active july; run upgrade next; touch "$t/state/kill-in-check"; run rollback
  [[ "$code" == 137 && -e "$work/record" ]] || bad 'a check that outlives a kill' 'the run was not killed'
  run rollback; expect 'a check that outlives a kill' PASS july active next

  reset july active july; touch "$t/state/kill-between-renames" "$t/state/no-exchange"; run upgrade next
  [[ "$code" == 137 && ! -e "$program" ]] || bad 'a kill between two renames' 'the program directory is still there'
  /usr/bin/mv "$t/fake/node" "$t/fake/node.away"
  run rollback; expect 'recovery without a usable Node.js' 'PASS: The old build is back' july active
  /usr/bin/mv "$t/fake/node.away" "$t/fake/node"

}
build_cases() {
  reset july active july; touch "$t/state/old-node"; run upgrade next; expect 'an old Node.js' 'FAIL: The new build needs Node.js 24.18.0' july active
  run check next; expect '--check with an old Node.js' 'FAIL: The new build needs Node.js 24.18.0' july active; rm "$t/state/old-node"
  touch "$t/state/no-du"; run upgrade next; expect 'stored data that cannot be measured' 'FAIL: The size of the stored data could not be read. Nothing was changed.' july active; rm "$t/state/no-du"
  touch "$t/state/bad-state"; run upgrade next; expect 'a damaged login' FAIL july active
  grep -q 'Add the same mailbox grant again' <<< "$out" || bad 'a damaged login' 'it does not say what to do'

  reset next active july; run upgrade later; run rollback; run upgrade unit; expect 'an upgrade right after a rollback' PASS unit active next
  run rollback; expect '  and back' PASS next active unit
  reset july active july; run upgrade next; run rollback; run upgrade later; run rollback; expect 'rollback, a third build, rollback' PASS july active later

}
role_cases() {
  for role in missing empty wrong turned; do
    reset july active july; run upgrade next
    case $role in missing) rm "$work/previous/role" ;; empty) : > "$work/previous/role" ;; wrong) echo x > "$work/previous/role" ;; turned) echo newer > "$work/previous/role" ;; esac
    for command in rollback forward; do run $command; expect "a role that is $role, $command" 'FAIL: The other build is damaged, or was saved by an earlier version of this script. Nothing was changed.' next active; done
  done

  reset next active july; run upgrade later; touch "$t/state/kill-between-renames" "$t/state/no-exchange"; run upgrade unit
  [[ "$code" == 137 ]] || bad 'forward after a cut-off upgrade' 'the run was not killed'
  run forward; expect 'forward after a cut-off upgrade' 'FAIL: The old build is back. The upgrade was not finished. To start it again: ./scripts/upgrade.sh without an option.' later active next

  reset july active july; run upgrade next; touch "$t/state/old-node"
  run rollback; expect 'a rollback needs no new Node.js' PASS july active next
  run forward; expect 'going forward needs it' 'FAIL: The new build needs Node.js 24.18.0' july active next; rm "$t/state/old-node"
  touch "$t/state/all-bad"; run upgrade later; expect 'no readable login at all' FAIL july active
  grep -q 'Check first that the master key' <<< "$out" || bad 'no readable login at all' 'it does not name the master key'
  rm "$t/state/all-bad"; chmod 644 "/run/$name-upgrade.lock"; run upgrade later
  [[ "$(stat -c %a "/run/$name-upgrade.lock")" == 600 ]] || bad 'an older lock file' 'it stays open to others'

  reset july active july; touch "$t/state/disabled"; run upgrade next; expect 'a service that is not enabled' PASS next active july
  grep -q 'does not start by itself' <<< "$out" || bad 'a service that is not enabled' 'it does not say so'
  reset july active july; run upgrade next; ! grep -q 'does not start by itself' <<< "$out" || bad 'an enabled service' 'it says that it is not'

}
user_part_cases() {
  user_part
  for command in upgrade rollback; do
    reset july active july; touch "$t/state/kill-between-renames" "$t/state/no-exchange"; run upgrade next
    if [[ $command == upgrade ]]; then as_user; else as_user --rollback; fi
    says "upgrade.sh, $command after a power cut between two renames" 0 PASS
    [[ -d "$program" && ! -e "$work/record" && "$(cat "$t/state/active")" == active ]] || bad 'upgrade.sh after a power cut' 'the service is not back'
  done
  whole 'upgrade.sh --rollback after a power cut' july active
  reset july active july; as_user --check; says 'upgrade.sh --check' 0 'PASS: Ready to upgrade'; whole 'upgrade.sh --check' july active
  as_user; says 'upgrade.sh' 0 'PASS: The new build is installed'
  as_user; says 'upgrade.sh again' 0 'PASS: This build is already installed'
  as_user --forward; says 'upgrade.sh --forward, already there' 0 'PASS: The newer build is in place already'
  as_user --rollback; says 'upgrade.sh --rollback' 0 'PASS: The earlier build is back'; whole 'upgrade.sh --rollback' july active
  touch "$t/state/no-tailscale"; as_user; says 'upgrade.sh without Tailscale' 1 'FAIL: An authenticated Tailscale'; rm "$t/state/no-tailscale"
  touch "$t/state/bad-tests"; as_user; says 'upgrade.sh with failing tests' 1 'FAIL: A step failed before the upgrade began. Nothing was changed.'; whole 'upgrade.sh with failing tests' july active
  rm "$t/state/bad-tests"; touch "$t/state/no-sudo"
  as_user; says 'upgrade.sh without terminal or display refuses before pkexec' 1 'FAIL: An upgrade requires an interactive terminal or graphical session'; whole 'upgrade.sh without terminal or display' july active
  ! grep -q '^pkexec ' "$t/state/log" || bad 'upgrade.sh without terminal or display' 'it invoked pkexec'
  as_display_user; says 'upgrade.sh without root access' 3 'ATTENTION: No result came back.'; whole 'upgrade.sh without root access' july active
  grep -q '^timeout --foreground --preserve-status --kill-after=5 1200 pkexec ' "$t/state/timeout-log" || bad 'upgrade.sh pkexec timeout' 'pkexec did not run under timeout'
  touch "$t/state/pkexec-hang"; as_display_user; says 'upgrade.sh hanging pkexec times out' 3 'ATTENTION: No result came back.'; whole 'upgrade.sh hanging pkexec' july active
  rm "$t/state/pkexec-hang" "$t/state/no-sudo"; sed -i 's/"0.1.0"/"9.0.0"/' "$program/package.json"; as_user
  says 'upgrade.sh to an older version' 1 'FAIL: A step failed before the upgrade began.'
  [[ -z "$(find /tmp -maxdepth 2 -name payload -newer "$t/repo" 2>/dev/null)" ]] || bad 'upgrade.sh' 'a payload is left in the temporary directory'
}

# Kills one kind of run after each of its commands, then runs a second command and looks at the end state.
kill_series() { # CASE FIRST SECOND EXCHANGE, where FIRST is upgrade, rollback, or forward and SECOND is same, back, or none
  local n=0 total end
  while :; do
    n=$((n + 1))
    if (((n - 1) % jobs != job)); then
      [[ -z "${total:-}" ]] || ((n <= total)) || break
      [[ -n "${total:-}" ]] || total=$(measure "$2" "$4")
      continue
    fi
    prepare "$2" "$4"
    export KILL_AT=$n COUNT_FILE=$t/count
    if [[ "$2" == upgrade ]]; then run upgrade next; else run "$2"; fi
    unset KILL_AT COUNT_FILE
    [[ "$code" == 137 ]] || break
    # What recovery has to leave: the build before the run, or the one after it once that was committed. Without a
    # record, the run had not begun or was complete, and whole() checks that nothing is mixed.
    case "$2" in upgrade | forward) before=july after=next ;; *) before=next after=july ;; esac
    expected_end=$before
    if [[ -e "$work/record" ]]; then ! grep -q ' committed ' "$work/record" || expected_end=$after; else expected_end="$(cat "$program/build")"; fi
    case "$3" in
      same) case "$2" in upgrade) run upgrade next; end=next ;; rollback) run rollback; end=july ;; forward) run forward; end=next ;; esac ;;
      back) case "$2" in rollback) run forward; end=next ;; *) run rollback; end=july ;; esac
        [[ -e "$work/record" || "$last" != 'FAIL: There is no other build'* ]] || last=PASS ;;
      none) run upgrade next 0000
        end=$expected_end
        [[ "$last" != 'FAIL: The new build changed'* ]] || last=PASS ;;
    esac
    [[ "$last" == PASS* ]] || { bad "$1 killed after command $n" 'the second run did not pass'; continue; }
    whole "$1 killed after command $n" "$end" active
  done
  echo "done $1: killed after each of $((n - 1)) commands (part $((job + 1)) of $jobs)"
}
# Kills a run, then also kills the recovery after each of its commands. The third run has to put everything right.
double_kills() { # FIRST EXCHANGE
  local total n m=0 end
  total=$(measure "$1" "$2")
  for ((n = 1 + job * 7; n <= total; n += jobs * 7)); do
    for ((m = 1; ; m++)); do
      prepare "$1" "$2"
      export COUNT_FILE=$t/count KILL_AT=$n
      if [[ "$1" == upgrade ]]; then run upgrade next; else run "$1"; fi
      [[ "$code" == 137 && -e "$work/record" ]] || { unset COUNT_FILE KILL_AT; break; }
      end=july; ! grep -q ' committed ' "$work/record" || end=next
      [[ "$1" != rollback ]] || { if [[ $end == july ]]; then end=next; else end=july; fi; }
      KILL_AT=$m; run upgrade next 0000; unset COUNT_FILE KILL_AT
      [[ "$code" == 137 ]] || break
      run upgrade next 0000
      whole "$1 killed after $n, recovery killed after $m" "$end" active
      doubles=$((doubles + 1))
    done
  done
}
prepare() { # FIRST EXCHANGE
  reset july active july
  if [[ "$1" != upgrade ]]; then run upgrade next; [[ "$last" == PASS* ]] || bad prepare 'the upgrade failed'; fi
  if [[ "$1" == forward ]]; then run rollback; [[ "$last" == PASS* ]] || bad prepare 'the rollback failed'; fi
  [[ "$2" == yes ]] || touch "$t/state/no-exchange"
}
measure() { # FIRST EXCHANGE
  prepare "$1" "$2"; export COUNT_FILE=$t/count
  if [[ "$1" == upgrade ]]; then run upgrade next; else run "$1"; fi
  unset COUNT_FILE; cat "$t/count"
}

case "$2" in
  cases)
    case "$3" in
      july | v010 | shared) moves "$3" ;; failures) failure_cases ;; account) account_cases ;; checks) check_cases ;;
      stored-data) stored_data_cases ;; builds) build_cases ;; roles) role_cases ;; user-part) user_part_cases ;;
      *) echo "unknown group: $3" >&2; exit 2 ;;
    esac
    ;;
  kills)
    job=$3 jobs=$4
    for first in ${FIRST:-upgrade rollback forward}; do
      for second in ${SECOND:-same back none}; do
        for exchange in ${EXCHANGE:-yes no}; do kill_series "$first, then $second, exchange $exchange" "$first" "$second" "$exchange"; done
      done
    done
    [[ "${DOUBLES:-yes}" == yes ]] || EXCHANGE=none
    doubles=0
    for first in ${FIRST:-upgrade rollback forward}; do for exchange in ${EXCHANGE:-yes no}; do [[ "$exchange" == none ]] || double_kills "$first" "$exchange"; done; done
    echo "done: killed the recovery too, in $doubles ways (part $((job + 1)) of $jobs)"
    ;;
esac
if ((failures == 0)); then echo 'Upgrade tests passed.'; else echo "$failures upgrade tests failed."; exit 1; fi
