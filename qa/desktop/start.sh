#!/bin/sh
set -eu
export DISPLAY=:97 JUDGE_DISPOSABLE_DESKTOP=1 XAUTHORITY=/tmp/judge.Xauthority
umask 077
touch "$XAUTHORITY"
xauth -f "$XAUTHORITY" add :97 . "$(mcookie)"
chown pwuser "$XAUTHORITY"
runuser -u pwuser -- Xvfb :97 -screen 0 1280x720x24 -nolisten tcp -auth "$XAUTHORITY" >/tmp/judge-xvfb.log 2>&1 &
supervisor=$!
trap 'kill "$supervisor" 2>/dev/null || true' EXIT
for i in $(seq 1 50); do
  pid=$(pgrep -u pwuser -x Xvfb || true)
  if [ -n "$pid" ] && runuser -u pwuser -- xdpyinfo -display :97 >/dev/null 2>&1; then break; fi
  sleep .1
done
printf '%s\n' "$pid" >/run/judge-xvfb.pid
chmod 0444 /run/judge-xvfb.pid
runuser -u pwuser -- node /opt/judge/dist/cli.js staging --headed --desktop "$@"
