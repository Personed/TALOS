#!/bin/sh
# Run the image as its own user, with a fresh /app and no access to a live server.
set -eu
image=${1:-talos-computer}
docker run --rm --pull=never --network=none --memory=512m --memory-swap=512m \
  --cap-drop=ALL --security-opt=no-new-privileges --read-only \
  --tmpfs /app:rw,nosuid,nodev,mode=1777 --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
  --entrypoint /bin/sh -i "$image" -eu -s <<'CONTAINER'
test "$(id -u)" != 0
test "$TALOS_RUNNER_AUTO_UPDATE" = off
test -n "$(bun /srv/talos-runner.mjs --version)"

# A fresh disk must reject cleartext enrollment before the first attempt.
if PUBLIC_URL=http://example.invalid DOCKER_ENROLL_CODE=unused sh /srv/computer.sh > /tmp/start.log 2>&1; then
  echo "Computer accepted an insecure server URL" >&2
  exit 1
fi
grep -F 'Use HTTPS to connect to TALOS' /tmp/start.log
test ! -e /app/runner/config.json

# Use a local silent fixture and the same file-only probe as finish_stage.
clip='/tmp/stage check.y4m'
ffmpeg -v error -nostdin -f lavfi -i 'color=s=16x16:r=10:d=2' -an -f yuv4mpegpipe "$clip"
seconds=$(ffprobe -v error -protocol_whitelist file -show_entries format=duration \
  -of default=noprint_wrappers=1:nokey=1 -i "$clip")
test "$seconds" = 2.000000
echo "Runner started and ffprobe verified a 2 s file."
CONTAINER
