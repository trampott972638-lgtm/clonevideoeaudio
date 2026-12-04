#!/bin/sh
set -eu
# Railway volumes are mounted as root. Initialize only the application's
# directories, then drop privileges before parsing any uploaded media.
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR/uploads" "$DATA_DIR/samples" "$DATA_DIR/outputs"
  chown node:node "$DATA_DIR" "$DATA_DIR/uploads" "$DATA_DIR/samples" "$DATA_DIR/outputs"
  exec gosu node "$@"
fi
exec "$@"
