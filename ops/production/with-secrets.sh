#!/bin/sh
# For each NAME_FILE variable, sets NAME to that file's contents, then runs the command.
# The services read their secrets from the environment. This keeps the values out of the
# compose file, `docker inspect` and the shell history of whoever deploys.
set -eu
for name in $(env | sed -n 's/^\([A-Z][A-Z0-9_]*\)_FILE=.*/\1/p'); do
  eval "path=\$${name}_FILE"
  value=$(cat "$path")
  export "$name=$value"
  unset "${name}_FILE"
done
exec "$@"
