#!/usr/bin/bash
# The part of an upgrade that runs as root. Start it with scripts/upgrade.sh.
#
# usage: upgrade-root.sh check|upgrade PAYLOAD DIGEST TAILSCALE_IP
#        upgrade-root.sh rollback|forward
#
# It ends with one line that starts with PASS, FAIL, or ATTENTION. The service is stopped for about a minute. If
# anything fails, the old build is put back. If this script is killed, the next run finishes or undoes what it started.
# Stored data is never put back: an old copy has forgotten which messages were already sent.
set -euo pipefail
umask 022
export PATH=/usr/sbin:/usr/bin LC_ALL=C
# shellcheck source=gateway/scripts/stored-data.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/stored-data.sh"

readonly name=giggabit-agent-mail-service
readonly unit=$name.service
# As in package.json.
readonly minimum_node=24.18.0
readonly check_unit=$name-upgrade-check.service
readonly program=/opt/$name
readonly state_dir=/var/lib/$name
readonly config_dir=/etc/$name
readonly policy=$config_dir/operator.json
readonly credential=/etc/credstore.encrypted/$name-vault-master
readonly launcher=/usr/local/bin/$name-agent
readonly admin_root=/usr/local/libexec/$name-admin-root
# The service runs under this account. As in install-system-service.sh.
readonly account=giggabit-mail

# A slot is one complete build: program/, files/ with its launchers and unit, and the digests of both. After the swap,
# new/ holds the old program. Without a record, new/ and old/ are rubbish. role says whether a saved build is older or
# newer than the one that replaced it, so that a repeated command never turns around.
readonly work=/opt/.$name-upgrade
readonly record=$work/record
readonly old=$work/old new=$work/new previous=$work/previous

# Where each file of a slot belongs. The admin launcher comes last, because it stays closed until the end.
readonly file_names=(agent admin unit admin-root)
declare -rA destinations=(
  [agent]=$launcher
  [admin]=/usr/local/bin/$name-admin
  [unit]=/etc/systemd/system/$unit
  [admin-root]=$admin_root
)
declare -rA modes=([agent]=755 [admin]=755 [unit]=644 [admin-root]=755)

# before: nothing to undo. changing: the exit handler must undo it. done: the result was printed.
phase=before
problem='A step failed.'
unchanged='Nothing was changed.'
kind='' record_phase='' service='' old_digest='' new_digest=''
# user owns the stored data and runs the installed build. agent is the user whose agents may enroll.
user='' group='' agent='' node='' temporary=''
# The user who has the stored data back from the account of the service.
returned_to=''

# A closed terminal must not stop the run, so failing to print is not an error.
say() { printf '%s\n' "$*" 2>/dev/null || true; }
# These codes tell the caller a result from a sudo or shell failure.
result() {
  phase='done'
  [[ -z "$temporary" ]] || rm -rf -- "$temporary" || true
  [[ -z "$returned_to" ]] || say "The stored data belongs to the user $returned_to again."
  say "$1: $2"
  case "$1" in PASS) exit 10 ;; FAIL) exit 11 ;; *) exit 13 ;; esac
}
pass() { result PASS "$*"; }
fail() { result FAIL "$*"; }
attention() { result ATTENTION "$*"; }

property() { systemctl show "$unit" -p "$1" --value; }
is_running() { [[ "$(property ActiveState)" =~ ^(active|activating|reloading|deactivating)$ ]]; }
state_word() { if is_running; then echo running; else echo stopped; fi; }
service_state() {
  local active sub
  active="$(property ActiveState)" sub="$(property SubState)"
  if [[ "$active" == failed || "$sub" == auto-restart ]]; then
    echo failing
  elif is_running; then
    echo running
  else
    echo stopped
  fi
}
# Other users cannot hold up an upgrade with a process that only looks like it.
admin_is_running() { pgrep -u "root,$(id -u "$user")$(id -u "$account" 2>/dev/null | sed 's/^/,/')" -f "($admin_root|$program/dist/(admin-main|operator-cli)\\.js)( |\$)" >/dev/null; }

# Writes standard input to a file in one step.
put() {
  local mode=$1 owner=$2 destination=$3 draft
  draft="$(mktemp "${destination%/*}/.${destination##*/}.XXXXXX")" || return 1
  if ! { cat > "$draft" && chmod "$mode" "$draft" && chown "$owner" "$draft" && sync "$draft" && mv -T -- "$draft" "$destination"; }; then
    # On a full disk, what is left has to make room for putting the old build back.
    rm -f -- "$draft"
    return 1
  fi
  sync "${destination%/*}"
}

# One digest for the names, contents, executable bits, and symlink targets of a directory.
digest() {
  [[ -d "$1" && ! -L "$1" ]] || { echo none; return 0; }
  (
    cd "$1"
    {
      find . \( -type d -printf 'd %p\n' \) -o \( -type l -printf 'l %p %l\n' \) -o \( -type f -perm /111 -printf 'x %p\n' \) | sort
      find . -type f -print0 | sort -z | xargs -0r sha256sum
    } | sha256sum | cut -d' ' -f1
  )
}

# Removes drafts that a killed run left behind.
remove_drafts() {
  local file
  for file in "${destinations[@]}" "$policy" "$record" "$work/state.new"; do
    rm -f -- "${file%/*}/.${file##*/}".?????? || return 1
  done
  rm -rf -- "/opt/.$name-check."*
}

write_record() { printf '%s\n' "$kind $record_phase $service $old_digest $new_digest" | put 600 root:root "$record"; }
read_record() {
  local line
  line="$(< "$record")" || return 1
  [[ "$line" =~ ^(upgrade|rollback|forward)\ (started|committed)\ (running|failing|stopped)\ ([0-9a-f]{64})\ ([0-9a-f]{64})$ ]] || return 1
  kind=${BASH_REMATCH[1]} record_phase=${BASH_REMATCH[2]} service=${BASH_REMATCH[3]}
  old_digest=${BASH_REMATCH[4]} new_digest=${BASH_REMATCH[5]}
}

# Which logins a build can read: those of builds older than 0.1.0 (july), those of 0.1.0 (public), or both.
labels_of() {
  local vault=$1/dist/vault.js july=no public=no
  [[ -r "$vault" ]] || { echo unknown; return 0; }
  ! grep -q '\bhost-mail-vault\b' "$vault" || july=yes
  ! grep -q '\bgiggabit-agent-mail-service-vault\b' "$vault" || public=yes
  case "$july $public" in 'yes no') echo july ;; 'no yes') echo public ;; 'yes yes') echo both ;; *) echo unknown ;; esac
}
can_check_state() { grep -q 'check-state' "$1/dist/admin-main.js" 2>/dev/null; }

save_files() {
  local file
  for file in "${file_names[@]}"; do cp -P -- "${destinations[$file]}" "$1/$file" || return 1; done
}
# Puts every file of a slot in place, except the admin launcher.
place_files() {
  local file
  for file in "${file_names[@]}"; do
    [[ "$file" == admin-root ]] || put "${modes[$file]}" root:root "${destinations[$file]}" < "$1/files/$file" || return 1
  done
  systemctl daemon-reload
}
open_admin() { put "${modes[admin-root]}" root:root "$admin_root" < "$1/files/admin-root"; }
close_admin() {
  put 755 root:root "$admin_root" <<'EOF'
#!/bin/sh
echo 'The mail service is being upgraded. Try again in a few minutes. If no upgrade is running, run it again.' >&2
exit 1
EOF
}

# Tries it, because the file system has to support it too. Everything here is on one file system.
can_exchange() {
  local probe=${work%/*}/.$name-check.probe supported=no
  rm -rf -- "$probe" && mkdir -p "$probe/a" "$probe/b/moved" || return 1
  if mv -T --exchange -- "$probe/a" "$probe/b" 2>/dev/null && [[ -d "$probe/a/moved" ]]; then supported=yes; fi
  rm -rf -- "$probe"
  [[ "$supported" == yes ]]
}
# Moves the new program into place and keeps the old one in a slot.
swap_in() {
  if can_exchange; then
    mv -T --exchange -- "$new/program" "$program"
  else
    mv -T -- "$program" "$old/program" && mv -T -- "$new/program" "$program"
  fi
}
# Finds the old program by its digest, puts it back, and leaves the other one in new/program.
swap_back() {
  if [[ "$(digest "$program")" != "$old_digest" ]]; then
    if [[ "$(digest "$old/program")" != "$old_digest" ]]; then
      [[ "$(digest "$new/program")" == "$old_digest" ]] || return 1
      mv -T -- "$new/program" "$old/program" || return 1
    fi
    if [[ -d "$program" ]] && can_exchange; then
      mv -T --exchange -- "$old/program" "$program" || return 1
    else
      [[ ! -d "$program" ]] || mv -T -- "$program" "$new/program" || return 1
      mv -T -- "$old/program" "$program" || return 1
    fi
  fi
  if [[ -d "$old/program" && ! -e "$new/program" && -d "$new" ]]; then
    mv -T -- "$old/program" "$new/program" || return 1
  fi
}

# Asks the running service for its tools, as an agent does.
check_service() {
  local tries=15
  while ((tries-- > 0)); do
    if is_running && printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' |
      timeout 10 runuser -u "$agent" -- "$launcher" 2>/dev/null |
      jq -es '.[0].result.tools | length > 0' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}
# The user in the unit file of a build.
user_of() { sed -n 's/^User=//p' "$1" | grep -xE '[a-zA-Z_][a-zA-Z0-9_.-]*'; }
# Creates the account of the service, unless an older build runs without it. Nobody can sign in with it.
prepare_account() {
  [[ "$1" == "$account" ]] || return 0
  if ! grep -q "^$account:" /etc/passwd; then
    useradd --system --user-group --no-create-home --home-dir / --shell /usr/sbin/nologin "$account" || return 1
  fi
  [[ "$agent" != "$account" && "$(id -gn "$account")" == "$account" ]] &&
    grep -qE "^$account:.*/(nologin|false)\$" /etc/passwd
}
# Gives the stored data and the operator policy to the user of a slot. It can run again at any time.
hand_over() {
  local owner owner_group
  owner="$(user_of "$1/files/unit")" && owner_group="$(id -gn "$owner")" || return 1
  if [[ "$owner" == "$account" ]]; then
    give_stored_data "$state_dir" "$owner" "$owner_group" || return 1
    returned_to=''
  else
    # Going back to a build without the account must work whatever is in there, so a leftover draft may stay too.
    rm -rf --one-file-system -- "$state_dir/.renewed" || true
    [[ "$(stat -c %U "$state_dir")" == "$owner" ]] || returned_to=$owner
    chown -hR "$owner:$owner_group" "$state_dir" || return 1
  fi
  [[ -e "$config_dir" ]] || return 0
  local file
  if [[ "$owner" != "$account" ]]; then
    # Such a build has no account page, and its user must not read the settings or the key of the page.
    for file in operator-page.json page-certificate.pem page-key.pem; do
      [[ ! -e "$config_dir/$file" ]] || chmod 600 "$config_dir/$file" || return 1
    done
    chown -hR "root:$owner_group" "$config_dir"
  else
    # The folder first. After a power cut in between, an earlier build that needs no policy then sees none, and starts.
    chown -h "root:$owner_group" "$config_dir" && chmod 750 "$config_dir" || return 1
    chown -hR "root:$owner_group" "$config_dir" || return 1
    for file in operator-page.json page-certificate.pem page-key.pem; do
      [[ ! -e "$config_dir/$file" ]] || chmod 640 "$config_dir/$file" || return 1
    done
  fi
}
stop_service() { systemctl stop "$unit" && ! is_running; }

# Completes an upgrade that was committed. Every line can run again.
finish() {
  if [[ "$(digest "$new/program")" == "$old_digest" ]]; then mv -T -- "$new/program" "$old/program" || return 1; fi
  open_admin "$new" || return 1
  if [[ -d "$old" ]]; then
    rm -rf -- "$previous" && mv -T -- "$old" "$previous" || return 1
  fi
  sync -f "$work" && rm -f -- "$record" && sync -f "$work" && rm -rf -- "$new"
}

# Puts the old build back. Returns 1 if that failed, and 2 if only its service check failed.
undo() {
  local checked=yes
  # A check that outlived a killed run looks like an admin command.
  systemctl stop "$check_unit" 2>/dev/null || true
  # The weekly renewal looks like one too.
  systemctl stop "$name-certificate.service" 2>/dev/null || true
  ! admin_is_running || return 1
  # A commit that failed half way must not count as one if this is cut off too.
  record_phase=started
  if [[ "$service" == stopped ]] && is_running; then service=running; fi
  write_record || return 1
  stop_service || return 1
  swap_back || return 1
  place_files "$old" || return 1
  hand_over "$old" || return 1
  agent="$(agent_of "$old/files/unit")" || agent=$user
  if [[ "$service" != stopped ]]; then
    systemctl start "$unit" && check_service || checked=no
  fi
  # The owner may need the admin command to repair a login, so it opens again whatever the check found.
  open_admin "$old" || return 1
  if [[ "$kind" != upgrade && -d "$new" && ! -e "$previous" ]]; then mv -T -- "$new" "$previous" || return 1; fi
  sync -f "$work" && rm -f -- "$record" && sync -f "$work" && rm -rf -- "$new" "$old" "$work/state.new" || return 1
  [[ "$checked" == yes || "$service" == failing ]] || return 2
}

place_of() {
  local slot
  for slot in "$program" "$old/program" "$new/program"; do
    [[ "$(digest "$slot")" != "$1" ]] || { echo "in $slot"; return 0; }
  done
  echo 'not found'
}
undo_failed() {
  case "$2" in
    2) attention "$1 The old build is back, but the service did not pass its check. It is $(state_word)." ;;
    *) attention "$1 Putting the old build back did not finish. The service is $(state_word). The old build is $(place_of "$old_digest"). Do not change anything by hand. Run the same command again." ;;
  esac
}

# shellcheck disable=SC2317,SC2329 # Set as the exit handler.
on_exit() {
  local reason=$problem code=0
  trap - EXIT
  set +e
  case "$phase" in
    before) fail "$reason $unchanged" ;;
    changing)
      if [[ "$record_phase" == committed ]]; then
        attention "The new build is in place, but cleaning up did not finish. The service is $(state_word). Run the same command again."
      fi
      say "$reason Putting the old build back."
      undo || code=$?
      ((code == 0)) || undo_failed "$reason" "$code"
      if [[ "$service" == failing && "$(service_state)" != running ]]; then
        fail "$reason The old build is back. Its service was already failing before."
      fi
      fail "$reason The old build is back, and the service is $(state_word), as before."
      ;;
  esac
}

# ---- Before anything stops ----
recover() {
  local code=0
  if [[ ! -e "$record" ]]; then
    # Whatever a killed run left here was never in use, or not any more.
    [[ "$action" == check ]] || rm -rf -- "$new" "$old" "$work/state.new"
    return 0
  fi
  say 'An earlier run did not finish.'
  read_record || attention "The record of an earlier run is damaged. Nothing was changed. See $record."
  if [[ "$record_phase" == committed ]]; then
    finish || attention 'An earlier upgrade passed, but cleaning up did not finish.'
    unchanged='The cleanup of an earlier upgrade was finished, and nothing else was changed.'
    return 0
  fi
  undo || code=$?
  ((code == 0)) || undo_failed 'An earlier run did not finish.' "$code"
  unchanged='The old build was put back after an earlier run, and nothing else was changed.'
  # Another step back would be one too many.
  [[ "$action$kind" != rollbackupgrade ]] || pass "The old build is back. The service is $(state_word)."
  # Going forward would mean the build that was just undone, and that one is gone.
  [[ "$action$kind" != forwardupgrade ]] || fail "The old build is back. The upgrade was not finished. To start it again: ./scripts/upgrade.sh without an option. The service is $(state_word)."
}

find_user() {
  user="$(property User)"
  if [[ -z "$user" || "$user" == root ]] || ! group="$(id -gn "$user" 2>/dev/null)"; then
    fail "The service user is unknown. $unchanged"
  fi
  # Recovery needs it only where the unit file of the old build names nobody.
  agent="$(agent_of "${destinations[unit]}")" || agent=$user
}
# The user whose agents use a build. One whose service has no account of its own runs as that user.
agent_of() {
  local found
  found="$(sed -n 's/^AgentUser=//p' "$1" 2>/dev/null)" || return 1
  [[ -n "$found" ]] || found="$(user_of "$1")" || return 1
  [[ "$found" != "$account" ]] && id -u "$found" >/dev/null 2>&1 && printf '%s\n' "$found"
}
find_agent() {
  # An older version of this script writes a unit file that does not name them. Then the saved build knows, or else the
  # user who runs this.
  agent="$(agent_of "${destinations[unit]}" || agent_of "$previous/files/unit" || id -nu "${SUDO_UID:-${PKEXEC_UID:-none}}" 2>/dev/null)" || agent=''
  [[ -n "$agent" && "$agent" != root && "$agent" != "$account" ]] || fail "The user whose agents use the service is unknown. $unchanged"
}
find_node() {
  command -v node >/dev/null || fail "Node.js is not installed. $unchanged"
  node="$(readlink -f -- "$(command -v node)")"
  safe_node "$node" || fail "The Node.js executable must belong to root, and nobody else may write to it. $unchanged"
  # An older build may accept an older Node.js, and is tried by loading it.
  [[ "$action" == rollback ]] || new_enough "$("$node" -p process.versions.node)" ||
    fail "The new build needs Node.js $minimum_node or newer in /usr/bin. $unchanged"
}
new_enough() { [[ "$(printf '%s\n' "$minimum_node" "$1" | sort -V | sed -n 1p)" == "$minimum_node" ]]; }
safe_node() { [[ -x "$1" && "$(stat -Lc %u "$1")" == 0 && -z "$(find -L "$1" -maxdepth 0 -perm /022)" ]]; }

check_requirements() {
  local command missing=()
  for command in "$node" openssl systemd-creds systemd-run runuser setfacl useradd tailscale bwrap clamscan file jq pgrep flock; do
    command -v "$command" >/dev/null || missing+=("$command")
  done
  if ((${#missing[@]} > 0)); then
    say 'Arch: pacman -S --needed acl bubblewrap clamav file jq openssl'
    say 'Debian and Ubuntu: apt-get install acl bubblewrap clamav file jq openssl'
    fail "Missing commands: ${missing[*]}. $unchanged"
  fi
  [[ -n "$(find /var/lib/clamav -maxdepth 1 \( -name '*.cvd' -o -name '*.cld' \) -print -quit 2>/dev/null)" ]] ||
    fail "ClamAV has no signatures. Run freshclam, then run this again. $unchanged"
  [[ -e "$credential" ]] || fail "The master key of the stored logins is missing. $unchanged"
}

render() { sed -e "s#@TAILSCALE_IP@#$address#g" -e "s#@RUNTIME_USER@#$account#g" -e "s#@RUNTIME_GROUP@#$account#g" -e "s#@AGENT_USER@#$agent#g" -e "s#@NODE_BIN@#$node#g" "$1"; }
# Copies the build into a slot that only root can write, checks it, and fills in the values of this host.
stage() {
  local payload=$1 expected=$2 slot=$3 needed available link inside
  needed="$(du -sk --apparent-size "$payload" | cut -f1)"
  available="$(df -Pk "${slot%/*}" | awk 'NR == 2 { print $4 }')"
  ((available > needed * 2 + 102400)) || fail "There is not enough free space in ${slot%/*}. $unchanged"
  problem='The new build could not be copied.'
  mkdir "$slot"
  cp -R --no-dereference --no-preserve=all -- "$payload/program" "$payload/templates" "$slot/"
  # The copy has fixed modes. Only the executable bit of the source counts.
  (cd "$payload" && find . -type f -perm /111 -print0) | (cd "$slot" && xargs -0r chmod 755)
  [[ -z "$(find "$slot" ! -type f ! -type d ! -type l -print -quit)" ]] || fail "The new build has an unexpected kind of file. $unchanged"
  inside="$(readlink -f -- "$slot")/program/"
  while IFS= read -r -d '' link; do
    [[ "$(readlink -m -- "$link")" == "$inside"* ]] || fail "The new build has a link that leads outside it. $unchanged"
  done < <(find "$slot" -type l -print0)
  [[ "$(digest "$slot")" == "$expected" ]] || fail "The new build changed while it was copied. $unchanged"
  mkdir "$slot/files" "$slot/program/bin"
  render "$slot/templates/$name.in" > "$slot/program/bin/$name"
  chmod 755 "$slot/program/bin/$name"
  render "$slot/templates/$name-agent.in" > "$slot/files/agent"
  render "$slot/templates/$name-admin.in" > "$slot/files/admin"
  render "$slot/templates/$name-admin-root.in" > "$slot/files/admin-root"
  render "$slot/templates/$unit.in" > "$slot/files/unit"
  ! grep -rqE '@[A-Z_]+@' "$slot/files" "$slot/program/bin" || fail "A launcher of the new build is incomplete. $unchanged"
  rm -rf -- "$slot/templates"
  # Makes a build with other launchers or another address another program, so that it is not taken for the installed one.
  digest "$slot/files" > "$slot/program/files.digest"
  digests "$slot" "$slot/program" > "$slot/digests"
}
# older or newer. Anything else is damage, because a guess could turn a command around.
role_of() { local role=none; [[ ! -r "$1/role" ]] || role="$(< "$1/role")"; [[ "$role" =~ ^(older|newer)$ ]] && echo "$role" || echo none; }
# What a slot whose program is in $2 has to keep. The role is part of it.
digests() { printf '%s\n%s\n%s\n' "$(digest "$2")" "$(digest "$1/files")" "$(role_of "$1")"; }

# The stored data is copied while the service is stopped, so its space is checked before.
check_state_space() {
  local needed available found place
  problem='The size of the stored data could not be read.'
  needed="$(runuser -u "$user" -- du -sk --apparent-size "$state_dir" | cut -f1)"
  # Links and folders would not get to the new owner. The service itself makes only files.
  problem='The stored data could not be looked through.'
  found="$(runuser -u "$user" -- find "$state_dir" -mindepth 1 ! -type f -print -quit)"
  [[ -z "$found" ]] || fail "The stored data contains something else than files. $unchanged"
  # One copy is saved with the builds, and the new owner gets fresh files where the data is. Going back needs room too.
  for place in "${work%/*}" "$state_dir"; do
    problem="The free space in $place could not be read."
    available="$(df -Pk "$place" | awk 'NR == 2 { print $4 }')"
    ((available > needed * 3 + 20480)) || fail "There is not enough free space in $place for a copy of the stored data. $unchanged"
  done
}

# Loads the program once as the service user, without starting anything, because an old build may not fit this Node.js.
check_loads() {
  local slot=$1 path
  path="$(sed -n 's/^exec \([^ ]*\) .*/\1/p' "$slot/program/bin/$name")"
  [[ "$path" == /* ]] && safe_node "$path" || return 1
  # shellcheck disable=SC2016 # Node.js expands this, not the shell.
  timeout 60 runuser -u "$user" -- "$path" --input-type=module -e '
    for (const file of ["vault", "gateway", "mcp-handler", "imap-smtp-provider", "http-server"]) await import(`${process.argv[1]}/dist/${file}.js`);
  ' "$slot/program" </dev/null >/dev/null 2>&1
}

# ---- While the service is stopped ----
# Runs check-state of one build on the stored data as its new owner, and requires that the target build can read every login.
check_state() {
  local checker=$1 target_labels=$2 owner=$3 report allowed
  shift 3
  report="$(systemd-run --quiet --wait --collect --pipe --unit="$check_unit" -p "User=$owner" -p "Group=$(id -gn "$owner")" \
    -p "LoadCredentialEncrypted=mail-vault-master:$credential" -p PrivateNetwork=yes -p NoNewPrivileges=yes -p PrivateTmp=yes \
    -p ProtectSystem=strict -p ProtectHome=yes -p "ReadWritePaths=$state_dir" -p LimitCORE=0 -p RuntimeMaxSec=120 \
    "$node" "$checker/dist/admin-main.js" check-state "$@" --state-dir "$state_dir" --operator-config "$policy" </dev/null)" || {
    [[ -z "$report" ]] || say "Stored data: $report"
    explain_logins "${report:-null}"
    return 1
  }
  say "Stored data: $report"
  case "$target_labels" in
    july) allowed='.logins.public == 0' ;;
    public) allowed='.logins.july == 0' ;;
    *) allowed=true ;;
  esac
  jq -e ".ok == true and .logins.unreadable == 0 and ($allowed)" <<< "$report" >/dev/null
}

explain_logins() {
  if jq -e '.logins.unreadable > 0 and .logins.july + .logins.public == 0' <<< "$1" >/dev/null 2>&1; then
    say 'No stored login can be read. Check first that the master key belongs to this installation, because new logins would replace the stored ones.'
    say 'If the key is right, the logins are damaged. Revoke them, add them again with the installed admin command, and run this again.'
  elif jq -e '.logins.unreadable > 0' <<< "$1" >/dev/null 2>&1; then
    say 'A stored login is damaged. Add the same mailbox grant again with the installed admin command, and run this again.'
  elif jq -e '.closed_accounts.unreadable > 0' <<< "$1" >/dev/null 2>&1; then
    say 'An account that is closed to agents has a damaged login. Add it again with the same ID, or revoke it, with the installed admin command. Then run this again.'
  fi
}
copy_state() {
  runuser -u "$user" -- tar -C "$state_dir" -cf - . | put 600 root:root "$work/state.new"
}
create_policy() {
  [[ ! -e "$policy" ]] || return 0
  say "Creating $policy with magic links turned off."
  install -d -m 750 -o root -g "$group" "$config_dir"
  printf '%s\n' '{"magic_link":{"enabled":false}}' | put 640 "root:$group" "$policy"
}

main() {
  action=${1:-}
  local payload='' expected='' address='' from to checker options=()
  # Ignored signals stay ignored in every command below, so nothing is cut off half way.
  trap '' INT TERM HUP QUIT TSTP PIPE
  trap on_exit EXIT
  ((EUID == 0)) || fail "Run scripts/upgrade.sh instead. $unchanged"
  case "$action" in
    check | upgrade)
      (($# == 4)) || fail "This command is internal. $unchanged"
      payload=$2 expected=$3 address=$4
      [[ "$address" =~ ^100\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || fail "An authenticated Tailscale IPv4 address is required. $unchanged"
      ;;
    rollback | forward) (($# == 1)) || fail "This command is internal. $unchanged" ;;
    *) fail "This command is internal. $unchanged" ;;
  esac
  # Nobody else may open the lock, or they could hold it.
  umask 077
  exec 9> "/run/$name-upgrade.lock"
  # Also one that an earlier version left open.
  chmod 600 "/run/$name-upgrade.lock"
  umask 022
  # After a kill, the last command of the earlier run can hold the lock for a moment longer.
  flock -w 5 9 || fail "Another upgrade is running. $unchanged"

  if [[ "$action" == check && -e "$record" ]]; then
    attention "An earlier run did not finish. The next run finishes or undoes it first. $unchanged"
  fi
  find_user
  [[ "$action" == check ]] || remove_drafts
  # Putting an old build back needs nothing else from this host.
  recover
  # Recovery may have put another build in place.
  find_user
  [[ "$user" == "$(user_of "${destinations[unit]}")" ]] ||
    fail "The user of the service is set somewhere else than in its unit file. $unchanged"
  find_agent
  [[ ! -e "$state_dir/.key-change" && ! -e "/var/lib/.$name-key-change/service-ran" && ! -e "/var/lib/.$name-key-change/record" ]] ||
    fail "A change of the master key was cut off. Run this first: $name-admin new-key. $unchanged"
  find_node
  [[ -d "$program" && ! -L "$program" ]] || fail "The service is not installed. $unchanged"
  [[ "$(stat -c %d "$program")" == "$(stat -c %d "${work%/*}")" ]] || fail "$program must not be a file system of its own. $unchanged"
  [[ "$(property FragmentPath)" == "${destinations[unit]}" ]] || fail "The service unit is not in its usual place. $unchanged"
  from="$(labels_of "$program")"
  [[ "$from" != unknown ]] || fail "The installed build is unknown. $unchanged"

  if [[ "$action" == rollback || "$action" == forward ]]; then
    [[ -d "$previous/program" ]] || fail "There is no other build to go to. $unchanged"
    # Checked before the role is used, because the role decides which way the command goes.
    [[ "$(role_of "$previous")" != none && "$(< "$previous/digests")" == "$(digests "$previous" "$previous/program")" ]] ||
      fail "The other build is damaged, or was saved by an earlier version of this script. $unchanged"
    if [[ "$action$(role_of "$previous")" == rollbacknewer ]]; then
      [[ "$user" == "$account" ]] || returned_to=$user
      pass "The earlier build is back already. The service is $(state_word). To go forward again: ./scripts/upgrade.sh --forward"
    elif [[ "$action$(role_of "$previous")" == forwardolder ]]; then
      pass "The newer build is in place already. The service is $(state_word). To go back: ./scripts/upgrade.sh --rollback"
    fi
    check_loads "$previous" || fail "The other build does not run with the installed Node.js. $unchanged"
    to="$(labels_of "$previous/program")"
    new_digest="$(head -n 1 "$previous/digests")"
  else
    check_requirements
    if [[ "$action" == check ]]; then
      temporary="$(mktemp -d "/opt/.$name-check.XXXXXX")"
      chmod 711 "$temporary"
      stage "$payload" "$expected" "$temporary/new"
      check_loads "$temporary/new" || fail "The new build does not run with the installed Node.js. $unchanged"
      [[ "$(digest "$program")" != "$(head -n 1 "$temporary/new/digests")" ]] || pass "This build is already installed. $unchanged"
      can_exchange || say 'This system cannot exchange directories in one step. If the power fails at the wrong moment, the service stays stopped until you run the upgrade again.'
      check_state_space
      [[ "$user" == "$account" ]] || say "The upgrade gives the service an account of its own: $account."
      [[ -e "$policy" ]] || say "The upgrade creates $policy with magic links turned off."
      pass "Ready to upgrade. The stored logins are checked during the upgrade, once the service has stopped. $unchanged"
    fi
    install -d -m 711 "$work"
    rm -rf -- "$new"
    # Deleted again if anything fails before the service stops.
    temporary=$new
    stage "$payload" "$expected" "$new"
    problem='The new build does not run with the installed Node.js.'
    check_loads "$new"
    to=both
    new_digest="$(head -n 1 "$new/digests")"
  fi
  check_state_space
  problem='The installed build could not be read.'
  old_digest="$(digest "$program")"
  if [[ "$old_digest" == "$new_digest" ]]; then
    rm -rf -- "$new"
    pass "This build is already installed. $unchanged"
  fi

  problem='The installed build could not be saved.'
  kind=$action record_phase=started service="$(service_state)"
  rm -rf -- "$old"
  [[ "$kind" == upgrade ]] || rm -rf -- "$new"
  mkdir "$old" "$old/files"
  save_files "$old/files"
  if [[ "$kind" == rollback ]]; then echo newer; else echo older; fi > "$old/role"
  digests "$old" "$program" > "$old/digests"
  sync -f "$work"
  temporary=''
  write_record
  phase=changing

  problem='The admin command could not be closed.'
  close_admin
  if admin_is_running; then
    # Nothing else was changed, and that command may have stopped the service itself. Leave the service alone.
    if ! open_admin "$old" || ! rm -f -- "$record"; then
      attention 'The admin command could not be opened again. Run the same command again.'
    fi
    [[ "$kind" != upgrade ]] || rm -rf -- "$new"
    rm -rf -- "$old"
    phase=before
    fail "An admin command is running. Finish it first. $unchanged"
  fi
  [[ "$kind" == upgrade ]] || mv -T -- "$previous" "$new"
  service="$(service_state)"
  write_record

  problem='The account of the service could not be prepared.'
  prepare_account "$(user_of "$new/files/unit")"
  problem='The service did not stop.'
  stop_service
  problem='The stored data could not be copied.'
  copy_state
  problem='The operator policy could not be created.'
  create_policy
  problem='The stored data could not be handed over.'
  hand_over "$new"
  problem='The new build cannot read everything that is stored.'
  checker=''
  if can_check_state "$new/program"; then checker=$new/program; elif can_check_state "$program"; then checker=$program; fi
  [[ "$to$from" != bothjuly ]] || options=(--adopt-july)
  [[ -z "$checker" ]] || check_state "$checker" "$to" "$(user_of "$new/files/unit")" "${options[@]}"
  # Only data that passed the check replaces the last good copy.
  mv -T -- "$work/state.new" "$work/state.tar"

  problem='The new build could not be put in place.'
  if is_running; then false; fi
  sync -f "$work"
  swap_in
  [[ "$(digest "$program")" == "$new_digest" ]]
  place_files "$new"
  sync -f /opt
  if [[ "$service" != stopped ]]; then
    problem='The service did not start.'
    systemctl start "$unit"
    problem='The service did not pass its check.'
    check_service
  fi

  problem='The upgrade could not be recorded.'
  record_phase=committed
  write_record || { record_phase=started; false; }
  finish
  # For example after an installation that was cut off at the very end.
  [[ "$(systemctl is-enabled "$unit" 2>/dev/null)" == enabled ]] ||
    say "The service does not start by itself when this machine starts. To change that: systemctl enable $unit"
  if [[ "$kind" == rollback ]]; then
    pass "The earlier build is back. The service is $(state_word). To go forward again: ./scripts/upgrade.sh --forward"
  fi
  pass "The new build is installed and checked. The service is $(state_word). To go back: ./scripts/upgrade.sh --rollback"
}

# Bash reads all of this before it runs any of it, so later edits to the file have no effect on a run.
main "$@"
# shellcheck disable=SC2317 # A safeguard: nothing after this may run.
exit
