#!/usr/bin/env bats
#
# Unit tests for `.github/scripts/next-dev-tag.sh`. The script powers the
# tag-name computation in `release-dev.yml`; getting it wrong means colliding
# tags or out-of-order release names.

setup() {
  SCRIPT="$(git rev-parse --show-toplevel)/.github/scripts/next-dev-tag.sh"
}

@test "no existing tags → first cut of the day" {
  run bash -c "printf '' | bash '$SCRIPT' --date 2026.05.18"
  [ "$status" -eq 0 ]
  [ "$output" = "dev-2026.05.18" ]
}

@test "one existing same-day tag → second cut" {
  run bash -c "printf 'dev-2026.05.18\n' | bash '$SCRIPT' --date 2026.05.18"
  [ "$status" -eq 0 ]
  [ "$output" = "dev-2026.05.18-2" ]
}

@test "two existing same-day tags → third cut" {
  run bash -c "printf 'dev-2026.05.18\ndev-2026.05.18-2\n' | bash '$SCRIPT' --date 2026.05.18"
  [ "$status" -eq 0 ]
  [ "$output" = "dev-2026.05.18-3" ]
}

@test "tags from other dates are ignored" {
  run bash -c "printf 'dev-2026.05.17\ndev-2026.05.16-2\ndev-2025.12.31\n' | bash '$SCRIPT' --date 2026.05.18"
  [ "$status" -eq 0 ]
  [ "$output" = "dev-2026.05.18" ]
}

@test "malformed candidates that share a prefix are ignored" {
  run bash -c "printf 'dev-foo\ndev-2026.05.18.beta\ndev-2026.05.18-x\n' | bash '$SCRIPT' --date 2026.05.18"
  [ "$status" -eq 0 ]
  [ "$output" = "dev-2026.05.18" ]
}

@test "--date=YYYY.MM.DD form also accepted" {
  run bash -c "printf '' | bash '$SCRIPT' --date=2026.05.18"
  [ "$status" -eq 0 ]
  [ "$output" = "dev-2026.05.18" ]
}

@test "default date is today UTC" {
  TODAY="$(date -u +%Y.%m.%d)"
  run bash -c "printf '' | bash '$SCRIPT'"
  [ "$status" -eq 0 ]
  [ "$output" = "dev-$TODAY" ]
}

@test "rejects malformed --date" {
  run bash -c "printf '' | bash '$SCRIPT' --date '2026/05/18'"
  [ "$status" -ne 0 ]
  [[ "$output" == *"invalid --date"* ]]
}

@test "rejects unknown arg" {
  run bash -c "printf '' | bash '$SCRIPT' --bogus 1"
  [ "$status" -ne 0 ]
}
