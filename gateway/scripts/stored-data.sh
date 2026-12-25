# shellcheck shell=sh
# Gives the stored data to another user. The installer and the upgrade read this file.
#
# usage: give_stored_data DIRECTORY USER GROUP
#
# The new owner gets files of its own: fresh copies under the old names, without links or access rules. The directory is
# closed meanwhile. It does this each time, so that the result does not depend on who owned the files before. After an
# interruption it can run again.
give_stored_data() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 1
  chown -h root:root "$1" && chmod 700 "$1" && setfacl -b -k "$1" || return 1
  # The service makes only files, so nothing else belongs here.
  find "$1" -mindepth 1 -maxdepth 1 ! -type f -exec rm -r --one-file-system -- {} + || return 1
  rm -rf --one-file-system -- "$1/.renewed" || return 1
  for stored in "$1"/* "$1"/.[!.]* "$1"/..?*; do
    [ -f "$stored" ] || continue
    cp --no-dereference -- "$stored" "$1/.renewed" && setfacl -b "$1/.renewed" && chmod 600 "$1/.renewed" &&
      chown -h "$2:$3" "$1/.renewed" && sync "$1/.renewed" && mv -T -- "$1/.renewed" "$stored" || return 1
  done
  chown -h "$2:$3" "$1" && sync "$1"
}
