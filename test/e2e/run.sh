#!/usr/bin/env bash
# Runs the end-to-end player checks against a separate dev instance of the app (Linux).
# See README.md. Needs: an NW.js SDK in cache/ (yarn gulp build fills it), mpv, ffmpeg
# with libx265, node_modules installed.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
export PT_E2E_DIR="${PT_E2E_DIR:-/tmp/pt-e2e}"
export PT_E2E_PORT="${PT_E2E_PORT:-9333}"
DIR="$PT_E2E_DIR"

NW="$(ls -d "$REPO"/cache/*-sdk/linux64/nw 2>/dev/null | sort -V | tail -n 1 || true)"
[ -x "$NW" ] || { echo "no NW.js SDK under $REPO/cache (run: yarn gulp build)"; exit 1; }
command -v mpv >/dev/null || { echo "mpv is not installed"; exit 1; }

rm -rf "$DIR" && mkdir -p "$DIR"/{tmp,profile,mpvhome,media}
# HEVC 10-bit + E-AC3 (Chromium can't play it) and H.264 + AAC (it can); a keyframe a second
ff() { ffmpeg -v error -y -f lavfi -i testsrc2=duration=40:size=320x240:rate=25 -f lavfi -i sine=duration=40 -g 25 "$@"; }
ff -c:v libx265 -pix_fmt yuv420p10le -x265-params log-level=error -c:a eac3 "$DIR/media/pt-e2e-clip.mkv"
ff -c:v libx264 -pix_fmt yuv420p -c:a aac "$DIR/media/pt-builtin-clip.mp4"
# mpv in its own window (MPV_HOME): no window, no sound. Inside the app window (the app's
# own mpv config): no sound, and no waiting for the display, which a hidden window
# (PT_E2E_LAUNCH on a hidden workspace) never gives
printf 'vo=null\nao=null\n' > "$DIR/mpvhome/mpv.conf"
MPV_OPTS='--ao=null --opengl-swapinterval=0'

# The instance has its own profile and temp folder, so it never touches an installed
# Popcorn Time (its settings, its single-instance lock, its stream cache).
cat > "$DIR/launch.sh" <<EOF
#!/bin/sh
export TMPDIR="$DIR/tmp" MPV_HOME="$DIR/mpvhome" POPCORN_MPV_OPTIONS="$MPV_OPTS"
exec "$NW" "$REPO" --user-data-dir="$DIR/profile" --remote-debugging-port=$PT_E2E_PORT > "$DIR/nw.log" 2>&1
EOF
chmod +x "$DIR/launch.sh"

# PT_E2E_LAUNCH: a command that launches the script given as its argument instead, e.g. a
# wrapper that opens the window on a hidden Hyprland workspace (see README.md)
if [ -n "${PT_E2E_LAUNCH:-}" ]; then
  "$PT_E2E_LAUNCH" "$DIR/launch.sh" >/dev/null
else
  "$DIR/launch.sh" &
fi

stop() {
  pkill -f "[u]ser-data-dir=$DIR/profile" || true
  pkill -f "[i]nput-ipc-server=$DIR/tmp/" || true
}
trap stop EXIT

for i in $(seq 1 60); do
  curl -s --max-time 2 "http://127.0.0.1:$PT_E2E_PORT/json/version" >/dev/null && break
  sleep 1
done

status=0
# mpv_trailer needs YouTube: only with PT_E2E_NETWORK=1. mpv_app_killed kills the instance: last
tests="mpv_in_window mpv_playback builtin_player mpv_next_episode mpv_remote mpv_metadata"
[ "${PT_E2E_NETWORK:-0}" = 1 ] && tests="$tests mpv_trailer"
for t in $tests mpv_app_killed; do
  echo "=== $t"
  node "$REPO/test/e2e/$t.js" || status=1
  sleep 2
done
exit $status
