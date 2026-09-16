"""Focused deployment tests. Run: python3 -m unittest discover -s deploy/tests.

Commands use a temporary fake AWS account. This suite is not wired into CI.
"""

import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'resolver-gateway-stage.sh'


def fake_command():
    path = Path(os.environ['FAKE_STATE'])
    state = json.loads(path.read_text())
    command, *args = sys.argv[2:]
    state.setdefault('calls', []).append([command, *args])
    path.write_text(json.dumps(state))

    def save():
        path.write_text(json.dumps(state))

    def error(message):
        print(message, file=sys.stderr)
        sys.exit(1)

    def option(name):
        return args[args.index(name) + 1]

    if command in ('docker', 'sleep', 'curl'):
        return
    service, action = args[:2]
    if service == 's3api':
        if action == 'put-object':
            if state.get('lock'):
                error('PreconditionFailed')
            state['lock'] = json.loads(Path(option('--body')).read_text())
        elif action == 'get-object':
            if state.get('release_error'):
                error('AccessDenied')
            if not state.get('lock'):
                error('NoSuchKey')
            Path(args[-1]).write_text(json.dumps(state['lock']))
        elif action == 'delete-object':
            if state.get('delete_error'):
                error('AccessDenied')
            state.pop('lock', None)
        else:
            error('Unexpected S3 command')
        save()
        return
    if service == 'ecr' and action == 'describe-images':
        return
    if service == 'lambda' and action in (
        'get-function', 'wait', 'update-function-code', 'update-function-configuration',
        'put-function-concurrency', 'add-permission',
    ):
        return
    error(f'Unexpected command: {command} {args}')


class StageTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.state_path = self.root / 'state.json'
        self.state_path.write_text('{}')
        self.env = dict(os.environ)
        for key in '''RESOLVER_SERVICE_URI FUNCTION_NAME EXECUTION_ROLE_ARN KMS_KEY_ARN
            SUBNET_IDS SECURITY_GROUP_ID API_ENDPOINT API_EXECUTION_ARN RESERVED_CONCURRENCY
            DEPLOY_LOCK_BUCKET SECRET_ID_PRIVATE_KEY SECRET_ID_DB_URL SECRET_ID_REDIS_URL
            OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS OXIDE_RESOLVER_ADDRESS OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS
            OXIDE_RESOLVER_L1_RPC_URL OXIDE_RESOLVER_DEPOSIT_TOKENS'''.split():
            self.env[key] = 'test'
        self.env.update(FAKE_STATE=str(self.state_path), PATH=f'{self.root}:{os.environ["PATH"]}', FORCE='false')
        for name in ('aws', 'docker', 'curl', 'sleep'):
            executable = self.root / name
            executable.write_text('#!/bin/sh\nexec ' + shlex.join([sys.executable, str(Path(__file__).resolve()), '--fake', name]) + ' "$@"\n')
            executable.chmod(0o700)

    def run_stage(self, state=None, **env):
        if state is not None:
            self.state_path.write_text(json.dumps(state))
        result = subprocess.run(['bash', str(SCRIPT)], env=self.env | env, capture_output=True, text=True)
        self.state = json.loads(self.state_path.read_text())
        self.calls = [' '.join(c[:3]) for c in self.state.get('calls', [])]
        return result

    def test_lock_contention_prevents_deployment(self):
        result = self.run_stage({'lock': {'run_id': 'other'}})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.state['lock']['run_id'], 'other')
        self.assertFalse(any(c.startswith('aws lambda') or c.startswith('aws ecr') for c in self.calls))

    def test_success_releases_lock(self):
        result = self.run_stage()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('lock', self.state)
        self.assertEqual(self.calls[0], 'aws s3api put-object')
        self.assertEqual(self.calls[-1], 'aws s3api delete-object')

    def test_release_delete_failure_is_failure(self):
        result = self.run_stage({'delete_error': True})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('lock', self.state)

    def test_release_read_failure_is_failure(self):
        result = self.run_stage({'release_error': True})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('lock', self.state)
        self.assertIn('Could not read the deploy lock', result.stderr)


if __name__ == '__main__':
    if '--fake' in sys.argv:
        fake_command()
    else:
        unittest.main()
