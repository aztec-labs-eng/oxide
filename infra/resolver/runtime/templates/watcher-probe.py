#!/usr/bin/env python3
import json
import os
import subprocess
import urllib.parse
import urllib.request

with open('/etc/oxide/probe.json', encoding='utf-8') as source:
    config = json.load(source)


def aws(*args):
    return subprocess.check_output(['aws', *args, '--region', config['region']], text=True).strip()


def secret(secret_id):
    return aws('secretsmanager', 'get-secret-value', '--secret-id', secret_id,
               '--query', 'SecretString', '--output', 'text')


def metric(name, value):
    aws('cloudwatch', 'put-metric-data', '--namespace', 'Oxide/Resolver',
        '--metric-name', name, '--value', str(value),
        '--dimensions', 'Name=Environment,Value=' + config['environment'])


try:
    with urllib.request.urlopen('http://127.0.0.1:8081/health', timeout=5) as response:
        healthy = int(response.status == 200)
except Exception:
    healthy = 0
metric('WatcherHealthy', healthy)

try:
    db = urllib.parse.urlsplit(secret(config['db_url_secret']))
    psql_env = os.environ.copy()
    psql_env.update(PGHOST=db.hostname, PGPORT=str(db.port or 5432),
                    PGUSER=urllib.parse.unquote(db.username),
                    PGPASSWORD=urllib.parse.unquote(db.password),
                    PGDATABASE=db.path.lstrip('/'), PGSSLMODE='verify-full',
                    PGSSLROOTCERT='/etc/oxide/rds-ca.pem')
    schema = config['db_schema']
    if not schema.replace('_', '').isalnum() or not schema[0].isalpha():
        raise ValueError('invalid schema')
    query = ('SELECT EXTRACT(EPOCH FROM now() - h.last_successful_poll_at)::bigint, '
             'c.block FROM "' + schema + '".watcher_heartbeat h '
             'CROSS JOIN "' + schema + '".last_scanned_block c')
    age, cursor = subprocess.check_output(['psql', '-At', '-c', query], env=psql_env,
                                           text=True, timeout=10).strip().split('|')
    metric('WatcherAgeSeconds', max(0, int(age)))
    rpc = urllib.request.Request(secret(config['l1_url_secret']),
                                 data=b'{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}',
                                 headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(rpc, timeout=10) as response:
        tip = int(json.load(response)['result'], 16)
    metric('WatcherScanLagBlocks', max(0, tip - int(cursor)))
except Exception as error:
    # A missing point is breaching in the CloudWatch alarms; do not print secret URLs.
    raise SystemExit(type(error).__name__) from None
