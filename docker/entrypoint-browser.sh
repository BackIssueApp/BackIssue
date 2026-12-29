#!/bin/sh
# Start a virtual X display, then run the app against it. Sites behind Cloudflare
# block true-headless Chromium — so we run a REAL (headed) browser and give it
# this fake screen to render into.
#
# We start Xvfb directly rather than via `xvfb-run`: xvfb-run does not exit while
# orphaned Chromium processes still hold the display, which wedges the container.
set -e

export DISPLAY=:99

# Gives root's files in $DATA to PUID, leaving out whatever is mounted inside it
# (also from the same disk, which -xdev alone does not notice).
hand_over() {
  [ -r "${MOUNTS:-/proc/self/mountinfo}" ] || return 1 # what is mounted can't be told: touch nothing
  # An earlier PUID, whose files go along: the owner of the app's own database,
  # which is handed over last, so a start that is cut short is made up for.
  db="$DATA/catalog.db"
  before="$(stat -c %u "$db" 2>/dev/null || echo 0)"
  set -- "$DATA" -mindepth 1 -xdev -path "$(printf %s "$db" | sed 's/[][*?\\]/?/g')" -prune -o
  while IFS= read -r mounted; do
    [ -z "$mounted" ] || set -- "$@" -path "$mounted" -prune -o
  done <<EOF
$(awk -v top="$DATA/" '{ gsub(/\\040/, " ", $5); gsub(/\\011/, "\t", $5); gsub(/\\134/, "\\", $5) } index($5, top) == 1 { gsub(/[][*?\\]/, "?", $5); print $5 }' "${MOUNTS:-/proc/self/mountinfo}")
EOF
  find "$@" \( -user 0 -o -user "$before" \) -exec chown -h "$PUID:${PGID:-100}" {} +; rc=$?
  [ ! -e "$db" ] || chown -h "$PUID:${PGID:-100}" "$db" || rc=1
  return "$rc"
}
# A `docker restart` (e.g. autoheal, or the restart policy after a crash) keeps
# the container's /tmp, so a leftover lock/socket from the previous run makes
# Xvfb abort with "Server is already active for display 99". Clear any stale ones
# so Xvfb always starts clean — and so the socket wait below tracks the REAL new
# socket rather than being fooled by a stale one into launching against a dead
# display.
# (Before the user switch below: the leftovers may belong to root.)
if [ -z "$BACKISSUE_AS_USER" ]; then
  rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 /tmp/xvfb.log
  # PUID / PGID / UMASK work as in the standard image, once PUID is set. Without
  # it this image keeps running as root, as it always has: files written so far
  # belong to root, and a sudden switch would lock the app out of them.
  if [ -n "$PUID" ]; then
    mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix
    # Files this image wrote as root lie in the data folder, whoever it belongs to.
    # Only those change hands, and nothing mounted further down is touched.
    DATA="${DATA_DIR:-/data}"; DATA="${DATA%/}"
    mkdir -p "$DATA"
    DATA="$(cd "$DATA" && pwd -P)" # spelled as the list of mounts spells it
    if [ "$PUID" != 0 ] && [ -d "$DATA" ]; then
      hand_over || echo "backissue: some files in $DATA could not be handed over" >&2
    fi
    # With the folder itself handed over, the standard script below leaves what is
    # in it alone. (It would hand over everything, other people's files as well.)
    [ ! -d "$DATA" ] || chown "$PUID:${PGID:-100}" "$DATA" || true
    export BACKISSUE_AS_USER=1
    exec /app/docker/entrypoint.sh "$0" "$@"
  fi
  [ -n "$UMASK" ] && umask "$UMASK"
fi
Xvfb :99 -screen 0 1366x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &

# Wait for the display socket before launching anything that needs it.
i=0
while [ ! -S /tmp/.X11-unix/X99 ]; do
  i=$((i + 1))
  if [ "$i" -gt 100 ]; then echo "Xvfb failed to start:" >&2; cat /tmp/xvfb.log >&2; exit 1; fi
  sleep 0.1
done


# Image work (sharp/libvips) through glibc's malloc leaves the freed memory
# in per-thread arenas: measured on a production library, 100 cover resizes
# kept ~600 MB resident for good and it climbed with every burst to 4 GB+.
# jemalloc gives it back (same run settles at ~300 MB), which is sharp's own
# advice for glibc systems. The app removes LD_PRELOAD from its environment
# on startup so child processes (browser, unrar, ffmpeg) are not preloaded.
JEMALLOC="$(ls /usr/lib/*/libjemalloc.so.2 2>/dev/null | head -n 1)"
if [ -n "$JEMALLOC" ]; then export LD_PRELOAD="$JEMALLOC"; else export MALLOC_ARENA_MAX="${MALLOC_ARENA_MAX:-2}"; fi

exec "$@"
