#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'usage: seed_secrets.sh ENV_JSON TERRAFORM_OUTPUT_JSON [--sources CONFIG_JSON] [--require ENV_KEY]... [--require-all] [--managed-by OWNER] [--prompt]' >&2
  exit 2
}

[[ $# -ge 2 ]] || usage
manifest=$1
outputs=$2
shift 2

sources=
prompt=false
managed_by=seed
required=()
require_all=false
while [[ $# -gt 0 ]]; do
  case $1 in
    --sources)
      [[ $# -ge 2 ]] || usage
      sources=$2
      shift 2
      ;;
    --require)
      [[ $# -ge 2 ]] || usage
      required+=("$2")
      shift 2
      ;;
    --require-all)
      require_all=true
      shift
      ;;
    --prompt)
      prompt=true
      shift
      ;;
    --managed-by)
      [[ $# -ge 2 && $2 == proxy-configuration ]] || usage
      managed_by=$2
      shift 2
      ;;
    *) usage ;;
  esac
done

command -v aws >/dev/null
command -v jq >/dev/null
jq -e '.secrets | type == "object"' "$manifest" >/dev/null
jq -e '[.secrets[].secretName | select(type == "string")] as $names |
  ($names | length) == ($names | unique | length)' "$manifest" >/dev/null
jq -e '.secret_arns.value | type == "object"' "$outputs" >/dev/null
if [[ -n $sources ]]; then
  jq -e '.secret_sources // {} | type == "object"' "$sources" >/dev/null
fi

umask 077
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

secret_arn() {
  jq -er --arg name "$1" '.secret_arns.value[$name] | select(type == "string" and length > 0)' "$outputs"
}

read_secret() {
  local arn=$1 destination=$2
  if aws secretsmanager get-secret-value --secret-id "$arn" --output json --no-cli-pager \
      > "$scratch/response.json" 2> "$scratch/error"; then
    if ! jq -jer '.SecretString | select(type == "string")' "$scratch/response.json" > "$destination"; then
      echo "Secret $arn does not contain a string value" >&2
      exit 1
    fi
    return 0
  fi
  if grep -q 'ResourceNotFoundException' "$scratch/error"; then
    return 1
  fi
  echo "Cannot read secret $arn" >&2
  exit 1
}

while IFS= read -r key; do
  [[ $key =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "Invalid environment key: $key" >&2; exit 1; }
  manager=$(jq -r --arg key "$key" '.secrets[$key].managedBy // "seed"' "$manifest")
  [[ $manager == seed || $manager == terraform || $manager == proxy-configuration ]] || {
    echo "Unknown secret manager for $key: $manager" >&2
    exit 1
  }

  [[ $manager == "$managed_by" ]] || continue
  name=$(jq -er --arg key "$key" '.secrets[$key].secretName | select(type == "string" and length > 0)' "$manifest")
  arn=$(secret_arn "$name")
  file_variable=${key}_FILE
  value=${!key-}
  source_file=${!file_variable-}
  [[ -z $value || -z $source_file ]] || { echo "Set only $key or $file_variable" >&2; exit 1; }

  desired="$scratch/desired"
  if [[ -n $source_file ]]; then
    [[ -f $source_file ]] || { echo "$file_variable does not name a file" >&2; exit 1; }
    cp -- "$source_file" "$desired"
  elif [[ -n $value ]]; then
    printf '%s' "$value" > "$desired"
  elif [[ -n $sources ]]; then
    source_arn=$(jq -r --arg name "$name" '.secret_sources[$name] // empty' "$sources")
    if [[ -n $source_arn ]]; then
      read_secret "$source_arn" "$desired" || { echo "Source for $key has no current value" >&2; exit 1; }
    else
      continue
    fi
  elif $prompt && [[ -t 0 ]]; then
    read -r -s -p "$key: " value
    echo >&2
    [[ -n $value ]] || continue
    printf '%s' "$value" > "$desired"
  else
    continue
  fi
  unset value

  [[ -s $desired ]] || { echo "$key is empty" >&2; exit 1; }
  format=$(jq -r --arg key "$key" '.secrets[$key].format // "text"' "$manifest")
  if [[ $format == json ]]; then
    jq -e 'type == "object"' "$desired" >/dev/null || { echo "$key must be a JSON object" >&2; exit 1; }
    while IFS= read -r field; do
      jq -e --arg field "$field" '.[$field] | type == "string" and length > 0' "$desired" >/dev/null || {
        echo "$key needs nonempty JSON field $field" >&2
        exit 1
      }
    done < <(jq -r --arg key "$key" '.secrets[$key].fields // [] | .[]' "$manifest")
  elif [[ $format == text ]]; then
    jq -Rrs -e 'length > 0 and ((contains("\n") or contains("\r") or contains("\u0000")) | not)' \
      "$desired" >/dev/null || { echo "$key must be a single nonempty line" >&2; exit 1; }
  else
    echo "Unsupported format for $key: $format" >&2
    exit 1
  fi

  if read_secret "$arn" "$scratch/current" && cmp -s "$desired" "$scratch/current"; then
    echo "$key is current"
  else
    aws secretsmanager put-secret-value --secret-id "$arn" \
      --secret-string "file://$desired" --output json --no-cli-pager > /dev/null
    echo "Seeded $key"
  fi
  rm -f -- "$desired" "$scratch/current"
done < <(jq -r '.secrets | keys[]' "$manifest")

if $require_all; then
  while IFS= read -r key; do
    required+=("$key")
  done < <(jq -r --arg manager "$managed_by" '.secrets | to_entries[] |
    select((.value.managedBy // "seed") == $manager and .value.required == true) | .key' "$manifest")
fi

for key in "${required[@]}"; do
  name=$(jq -er --arg key "$key" '.secrets[$key].secretName | select(type == "string" and length > 0)' "$manifest")
  arn=$(secret_arn "$name")
  read_secret "$arn" "$scratch/current" || { echo "$key has no current value" >&2; exit 1; }
  [[ -s $scratch/current ]] || { echo "$key has an empty value" >&2; exit 1; }
  rm -f -- "$scratch/current"
done
