#!/usr/bin/env bash
#
# Given a YYYY.MM.DD date (default: today UTC) and a list of existing
# tag names on stdin (one per line), prints the next dev-* tag name.
#
# Naming: `dev-YYYY.MM.DD` for the first cut of the day, `dev-YYYY.MM.DD-N`
# for the N-th subsequent cut (N >= 2). N is computed as
#   (count of existing dev-YYYY.MM.DD[-*] tags) + 1
# so two dispatches the same day produce `dev-YYYY.MM.DD` then
# `dev-YYYY.MM.DD-2`.
#
# Usage:
#   git tag --list 'dev-*' | .github/scripts/next-dev-tag.sh [--date YYYY.MM.DD]

set -euo pipefail

DATE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --date) DATE="$2"; shift 2 ;;
    --date=*) DATE="${1#--date=}"; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "next-dev-tag: unknown arg: $1" >&2; exit 64 ;;
  esac
done

if [ -z "$DATE" ]; then
  DATE="$(date -u +%Y.%m.%d)"
fi

if ! [[ "$DATE" =~ ^[0-9]{4}\.[0-9]{2}\.[0-9]{2}$ ]]; then
  echo "next-dev-tag: invalid --date: $DATE (want YYYY.MM.DD)" >&2
  exit 64
fi

PREFIX="dev-$DATE"

# Count matching tags from stdin. Accepts either "dev-YYYY.MM.DD" or
# "dev-YYYY.MM.DD-N" exactly; anything else is ignored.
COUNT="$(awk -v p="$PREFIX" '
  $0 == p { c++; next }
  $0 ~ "^" p "-[0-9]+$" { c++; next }
  END { print c + 0 }
')"

NEXT=$((COUNT + 1))
if [ "$NEXT" -eq 1 ]; then
  echo "$PREFIX"
else
  echo "$PREFIX-$NEXT"
fi
