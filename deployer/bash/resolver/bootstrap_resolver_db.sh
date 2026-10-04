#!/usr/bin/env bash
set -euo pipefail

[[ $# -eq 2 ]] || { echo 'usage: bootstrap_resolver_db FOUNDATION_OUTPUT_JSON RUNTIME_VARS_JSON' >&2; exit 2; }
foundation=$1
runtime=$2
instance=$(jq -er '.bootstrap_instance_id.value | select(type == "string")' "$foundation")
master=$(jq -er '.db_master_secret_arn.value | select(type == "string")' "$foundation")
app=$(jq -er '.secret_arns.value["db-app"] | select(type == "string")' "$foundation")
endpoint=$(jq -er '.db_endpoint.value | select(type == "string")' "$foundation")
database=$(jq -er '.db_name.value | select(test("^[a-z][a-z0-9_]*$"))' "$foundation")
schema=$(jq -er '.db_schema | select(test("^[a-z][a-z0-9_]*$"))' "$runtime")
[[ $instance =~ ^i-[a-f0-9]+$ && $master =~ ^arn:aws:secretsmanager: &&
   $app =~ ^arn:aws:secretsmanager: && $endpoint =~ ^[a-zA-Z0-9.-]+:[0-9]+$ ]] || {
  echo 'Invalid database bootstrap inputs' >&2; exit 1;
}
umask 077
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
cat > "$scratch/migrate.py" <<'PY'
import json, os, re, subprocess

def secret(arn):
    data = subprocess.check_output(['aws', 'secretsmanager', 'get-secret-value',
        '--secret-id', arn, '--query', 'SecretString', '--output', 'text'])
    return json.loads(data)

master = secret(os.environ['MASTER_ARN'])
app = secret(os.environ['APP_ARN'])
schema = os.environ['DB_SCHEMA']
database = os.environ['DB_NAME']
for value in (schema, database, app['username'], master['username']):
    if not re.fullmatch(r'[a-z][a-z0-9_]*', value):
        raise ValueError('invalid SQL identifier')
host = os.environ['DB_ENDPOINT'].split(':')[0]
port = os.environ['DB_ENDPOINT'].split(':')[1]

def psql(user, password, statements):
    env = dict(os.environ, PGPASSWORD=password)
    return subprocess.run(['psql', '-X', '-v', 'ON_ERROR_STOP=1', '-h', host, '-p', port,
        '-U', user, '-d', database, '-tAc', statements], env=env,
        check=True, capture_output=True, text=True).stdout.strip()

role = app['username']
role_password = app['password'].replace("'", "''")
if psql(master['username'], master['password'],
        f"SELECT 1 FROM pg_roles WHERE rolname = '{role}'") != '1':
    psql(master['username'], master['password'], f'CREATE ROLE {role} LOGIN')
psql(master['username'], master['password'], f"ALTER ROLE {role} PASSWORD '{role_password}'")
# PostgreSQL 16+ only lets a non-superuser create a schema owned by a role it can SET ROLE to, and the RDS
# master is not a superuser. Grant it membership (idempotent) before creating the schema.
psql(master['username'], master['password'], f"GRANT {role} TO {master['username']}")
psql(master['username'], master['password'], f'CREATE SCHEMA IF NOT EXISTS {schema} AUTHORIZATION {role}')
psql(master['username'], master['password'], f'ALTER SCHEMA {schema} OWNER TO {role}')
psql(master['username'], master['password'], f'GRANT CONNECT ON DATABASE {database} TO {role}')
psql(app['username'], app['password'], f'''
CREATE TABLE IF NOT EXISTS {schema}.nonces (user_address TEXT NOT NULL, day INTEGER NOT NULL,
  n INTEGER NOT NULL, PRIMARY KEY (user_address, day));
CREATE TABLE IF NOT EXISTS {schema}.resolutions (sipa TEXT PRIMARY KEY,
  recipient_commitment TEXT NOT NULL, shared_secret_salt TEXT NOT NULL,
  recovery_commitment TEXT NOT NULL, recipient_l2_address TEXT NOT NULL,
  rollup_version BIGINT NOT NULL, portal TEXT NOT NULL, day INTEGER NOT NULL,
  nonce INTEGER NOT NULL, sipa_state TEXT NOT NULL CHECK
  (sipa_state IN ('unfunded', 'funded', 'broadcasted', 'blocked')), broadcast_tx_hash TEXT);
CREATE INDEX IF NOT EXISTS resolutions_sipa_state_day_idx ON {schema}.resolutions (sipa_state, day);
CREATE TABLE IF NOT EXISTS {schema}.last_scanned_block (id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  block BIGINT NOT NULL, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS {schema}.deposit_tokens (id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  tokens TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS {schema}.watcher_heartbeat (id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  last_successful_poll_at TIMESTAMPTZ NOT NULL);
''')
tables = psql(app['username'], app['password'],
    f"SELECT count(*) FROM information_schema.tables WHERE table_schema='{schema}' "
    "AND table_name IN ('nonces','resolutions','last_scanned_block','deposit_tokens','watcher_heartbeat')")
if tables != '5':
    raise RuntimeError('resolver schema migration did not produce five tables')
print('resolver application role and schema verified')
PY
python3 - "$scratch/migrate.py" "$master" "$app" "$endpoint" "$database" "$schema" > "$scratch/ssm.json" <<'PY'
import base64, json, pathlib, sys
file, master, app, endpoint, database, schema = sys.argv[1:]
for value in (master, app, endpoint, database, schema):
    if "'" in value or '\n' in value:
        raise ValueError('invalid SSM argument')
payload = base64.b64encode(pathlib.Path(file).read_bytes()).decode()
script = ("set -euo pipefail\n"
    "sudo dnf install -y postgresql15 >/dev/null\n"
    f"export MASTER_ARN='{master}' APP_ARN='{app}' DB_ENDPOINT='{endpoint}' "
    f"DB_NAME='{database}' DB_SCHEMA='{schema}'\n"
    f"printf '%s' '{payload}' | base64 -d > /tmp/oxide-resolver-migrate.py\n"
    "python3 /tmp/oxide-resolver-migrate.py\n"
    "rm -f /tmp/oxide-resolver-migrate.py")
print(json.dumps({'commands': [script]}))
PY
# A host launched right after its instance profile is created can boot before the role propagates; its SSM agent
# then backs off for a long time. Wait for it to register, and reboot it once if it hasn't after five minutes.
registered() {
  [[ $(aws ssm describe-instance-information --filters "Key=InstanceIds,Values=$instance" \
    --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null) == Online ]]
}
wait_registered() {
  local attempt
  for ((attempt = 0; attempt < 30; attempt++)); do registered && return 0; sleep 10; done
  return 1
}
if ! wait_registered; then
  echo "Bootstrap host $instance has not registered with SSM; rebooting it once" >&2
  aws ec2 reboot-instances --instance-ids "$instance"
  wait_registered || { echo "Bootstrap host $instance did not register with SSM" >&2; exit 1; }
fi
command_id=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
  --parameters "file://$scratch/ssm.json" --query 'Command.CommandId' --output text)
aws ssm wait command-executed --command-id "$command_id" --instance-id "$instance"
status=$(aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance" \
  --query Status --output text)
[[ $status == Success ]] || { echo "Database bootstrap failed: $status" >&2; exit 1; }
printf '%s\n' "$command_id"
