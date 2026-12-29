#!/bin/sh
# Dumps the database and stores it in a private S3-compatible bucket, then
# reads it back and compares, so a run that ends well is a backup that exists.
#
# Keys repeat, so nothing has to be cleaned up: the daily one lasts a month and
# the monthly one a year.
set -eu

: "${DATABASE_URL:?}" "${BUCKET:?}" "${ENDPOINT:?}" "${ACCESS_KEY_ID:?}" "${SECRET_ACCESS_KEY:?}"
region="${REGION:-auto}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
umask 077

# The credentials go in a file, not in arguments that other processes can list.
printf 'user = "%s:%s"\naws-sigv4 = "aws:amz:%s:s3"\n' \
  "$ACCESS_KEY_ID" "$SECRET_ACCESS_KEY" "$region" > "$work/curl.conf"

pg_dump --dbname="$DATABASE_URL" --schema=public --format=custom --no-owner --no-privileges \
  --file="$work/revo.dump"

# Without these a dump is not worth keeping: they hold the sealed keys and the ledger.
pg_restore --list "$work/revo.dump" > "$work/contents"
for table in treasuries operators treasury_wallet onchain_transfers audit_events; do
  grep -q "TABLE DATA public $table " "$work/contents" || { echo "Backup is missing $table" >&2; exit 1; }
done

for key in "daily/$(date -u +%d).dump" "monthly/$(date -u +%m).dump"; do
  # The bucket is part of the host name: https://<bucket>.<endpoint>/<key>
  url="${ENDPOINT%%://*}://$BUCKET.${ENDPOINT#*://}/$key"
  curl --config "$work/curl.conf" --fail --silent --show-error --retry 3 --max-time 300 \
    --upload-file "$work/revo.dump" "$url" --output /dev/null
  curl --config "$work/curl.conf" --fail --silent --show-error --retry 3 --max-time 300 \
    "$url" --output "$work/check"
  cmp "$work/revo.dump" "$work/check"
  echo "Stored and verified $key ($(wc -c < "$work/revo.dump") bytes)"
done
