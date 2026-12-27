#!/bin/sh
# Creates each secret that does not exist yet, and never changes one that does.
set -eu
dir="$(dirname "$0")/secrets"
mkdir -p "$dir"
# The containers read these files as different users, so the files are readable and the
# directory is what keeps other users of this host out.
chmod 700 "$dir"

put() {
  if [ -e "$dir/$1" ]; then return; fi
  printf '%s' "$2" > "$dir/$1"
  chmod 444 "$dir/$1"
  echo "created $1"
}
random() { openssl rand -hex 32; }

put postgres_password "$(random)"
put database_url "postgresql://fluxgate:$(cat "$dir/postgres_password")@postgres:5432/fluxgate"
put redis_password "$(random)"
put redis_url "redis://:$(cat "$dir/redis_password")@redis:6379"
put jwt_secret "$(random)"
put internal_alert_secret "$(random)"
put secrets_encryption_key "$(random)"
put secrets_encryption_previous_keys ""
put metrics_token "$(random)"
