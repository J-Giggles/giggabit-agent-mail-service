#!/usr/bin/env bash
# Gives stored data from one user to another while a process of the first keeps the folder and a file open. It uses
# made-up data and private namespaces, and needs subordinate user IDs for the two users.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${1:-}" != inside ]]; then
  private=(unshare --user --map-root-user --map-auto --mount --pid --fork --mount-proc)
  # shellcheck disable=SC2016 # The inner shell expands it.
  if ! "${private[@]}" sh -c 'f=$(mktemp) && chown 1002:1002 "$f"; s=$?; rm -f "$f"; exit $s' 2>/dev/null; then
    echo 'Stored data test skipped: this host has no subordinate user IDs.'
    exit 0
  fi
  exec "${private[@]}" bash "${BASH_SOURCE[0]}" inside
fi

# shellcheck source=gateway/scripts/stored-data.sh
source "$here/../gateway/scripts/stored-data.sh"
t="$(mktemp -d)"
mount -t tmpfs -o mode=755 tmpfs "$t"
trap 'umount --lazy "$t"; rmdir "$t"' EXIT
state=$t/state
mkdir "$state"
# The names are the same in every installation. They hold no address and no account.
names=(audit.sqlite closed-accounts.sqlite outbound-state.sqlite vault.sqlite)
for name in "${names[@]}"; do echo former > "$state/$name"; done
chown -R 1002:1002 "$state"
chmod 700 "$state"
chmod 600 "$state"/*

cat > "$t/former.mjs" <<'JS'
import { closeSync, existsSync, fchmodSync, openSync, opendirSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
const [state, go] = process.argv.slice(2);
process.setgroups([]); process.setgid(1002); process.setuid(1002);
const listing = opendirSync(state);
const folder = openSync(state, "r"), file = openSync(`${state}/vault.sqlite`, "r+");
// As openat() on the open folder.
const inside = (name) => `/proc/self/fd/${folder}/${name}`;
console.log("open");
while (!existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 20));
const problems = [];
const refused = (name, work) => {
  try { work(); problems.push(`it could ${name}`); } catch (error) { if (!["EACCES", "EPERM"].includes(error.code)) problems.push(`${name}: ${error.code}`); }
};
refused("read the vault through the open folder", () => closeSync(openSync(inside("vault.sqlite"), "r")));
refused("read the vault by its path", () => closeSync(openSync(`${state}/vault.sqlite`, "r")));
refused("create a file", () => writeFileSync(inside("new"), "x"));
refused("replace the vault", () => renameSync(inside("audit.sqlite"), inside("vault.sqlite")));
refused("delete the vault", () => rmSync(inside("vault.sqlite")));
refused("open the folder to others", () => fchmodSync(folder, 0o777));
const content = Buffer.alloc(64);
if (content.toString("utf8", 0, readSync(file, content, 0, 64, 0)) !== "former\n") problems.push("its open file is not the former one");
writeSync(file, "written by the former user", 0);
// It can still see the names, as long as it runs.
const seen = [];
for (let entry = listing.readSync(); entry; entry = listing.readSync()) seen.push(entry.name);
if (seen.sort().join() !== "audit.sqlite,closed-accounts.sqlite,outbound-state.sqlite,vault.sqlite") problems.push("there are other names");
console.log(problems.length ? `FAIL ${problems.join("; ")}` : "ok");
JS
mkfifo "$t/said"
node "$t/former.mjs" "$state" "$t/go" > "$t/said" &
exec 3< "$t/said"
read -r -t 20 -u 3 word && [[ "$word" == open ]]
give_stored_data "$state" 1001 1001
# shellcheck disable=SC2016 # The inner shell expands it.
setpriv --reuid 1001 --regid 1001 --clear-groups sh -c 'echo later > "$1"' _ "$state/vault.sqlite"
touch "$t/go"
read -r -t 20 -u 3 word
[[ "$word" == ok ]] || { echo "Stored data test failed: $word" >&2; exit 1; }
[[ "$(< "$state/vault.sqlite")" == later ]] || { echo 'Stored data test failed: the former user changed the vault.' >&2; exit 1; }
for name in "${names[@]}"; do
  [[ "$(stat -c '%u %g %a' "$state/$name")" == '1001 1001 600' ]] || { echo "Stored data test failed: $name has the wrong owner or mode." >&2; exit 1; }
done
[[ "$(stat -c '%u %g %a' "$state")" == '1001 1001 700' ]]
wait
echo 'Stored data test passed.'
