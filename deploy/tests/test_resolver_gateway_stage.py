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

    if command == 'curl':
        state['pools_at_smoke'] = state.get('pools', {})
        save()
        if state.get('operator_change'):
            state['alias'] = {'FunctionVersion': '9', 'RevisionId': 'operator', 'Description': ''}
            save()
        if state.get('smoke_fail'):
            error('Unhealthy')
        return
    if command in ('docker', 'sleep'):
        return
    service, action = args[:2]
    if service == 'ecr' and action == 'describe-images':
        return
    if service == 'apigatewayv2' and action == 'get-integration':
        print('arn:aws:lambda:us-east-1:123:function:test' + ('' if state.get('unqualified') else ':live'))
        return
    if service == 'lambda':
        config = {'CodeSha256': 'same', 'Version': '2'}
        if action == 'get-provisioned-concurrency-config':
            pool = state.get('pools', {}).get(option('--qualifier'))
            if pool is None:
                error('ProvisionedConcurrencyConfigNotFoundException')
            print(pool[option('--query')] if '--query' in args else json.dumps(pool))
            return
        if action == 'put-provisioned-concurrency-config':
            state.setdefault('pools', {})[option('--qualifier')] = {
                'Status': 'FAILED' if state.get('pool_fail') else 'READY',
                'RequestedProvisionedConcurrentExecutions': int(option('--provisioned-concurrent-executions')),
            }
            save()
            return
        if action == 'delete-provisioned-concurrency-config':
            if state.get('pool_delete_fail'):
                error('AccessDeniedException')
            state.setdefault('pools', {}).pop(option('--qualifier'), None)
            save()
            return
        if action == 'get-function':
            if state.get('missing_function'):
                error('ResourceNotFoundException')
            return
        if action == 'create-function':
            state['missing_function'] = False
            save()
            return
        if action == 'get-alias':
            alias = state.get('alias', {'FunctionVersion': '1', 'RevisionId': 'original', 'Description': ''})
            if alias is None:
                error('ResourceNotFoundException')
            print(alias[option('--query')] if '--query' in args else json.dumps(alias))
            return
        if action == 'create-alias':
            state['alias'] = {'FunctionVersion': option('--function-version'), 'RevisionId': 'created', 'Description': ''}
            save()
            return
        if action == 'update-alias':
            alias = state.get('alias', {'FunctionVersion': '1', 'RevisionId': 'original', 'Description': ''})
            if option('--revision-id') != alias['RevisionId']:
                error('PreconditionFailedException')
            if '--function-version' in args:
                alias['FunctionVersion'] = option('--function-version')
            if '--description' in args:
                alias['Description'] = option('--description')
            alias['RevisionId'] += '-next'
            state['alias'] = alias
            save()
            if state.get('cutover_response_lost') and alias['Description'].startswith('oxide-pending:'):
                error('Connection reset after accepted update')
            print(alias['RevisionId'] if '--query' in args else json.dumps(alias))
            return
        if action == 'get-function-configuration':
            print(json.dumps(config))
            return
        if action == 'list-versions-by-function':
            print(json.dumps([config]))
            return
        if action == 'publish-version':
            print('2')
            return
    if service == 'lambda' and action in (
        'get-function', 'wait', 'update-function-code', 'update-function-configuration',
        'put-function-concurrency', 'add-permission', 'remove-permission',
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
            SECRET_ID_PRIVATE_KEY SECRET_ID_DB_URL SECRET_ID_REDIS_URL
            OXIDE_RESOLVER_NAME_REGISTRY_ADDRESS OXIDE_RESOLVER_ADDRESS OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS
            OXIDE_RESOLVER_L1_RPC_URL OXIDE_RESOLVER_DEPOSIT_TOKENS'''.split():
            self.env[key] = 'test'
        self.env.update(PROVISIONED_CONCURRENCY='14', API_INTEGRATION_ID='integration', API_EXECUTION_ARN='arn:aws:execute-api:us-east-1:123:api', BOOTSTRAP_ALIAS='false', FAKE_STATE=str(self.state_path), PATH=f'{self.root}:{os.environ["PATH"]}', FORCE='false')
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

    def test_existing_bootstrap_preserves_latest(self):
        result = self.run_stage({'unqualified': True, 'alias': None}, BOOTSTRAP_ALIAS='true')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.state['alias']['FunctionVersion'], '2')
        for operation in ('update-function-code', 'update-function-configuration', 'put-function-concurrency', 'create-function'):
            self.assertNotIn('aws lambda ' + operation, self.calls)
        self.assertFalse(any(c.startswith('aws ecr') or c.startswith('docker') for c in self.calls))

    def test_fresh_bootstrap_reserves_and_grants_both_routes(self):
        result = self.run_stage({'unqualified': True, 'alias': None, 'missing_function': True}, BOOTSTRAP_ALIAS='true')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('aws lambda create-function', self.calls)
        self.assertIn('aws lambda put-function-concurrency', self.calls)
        grants = [c for c in self.state['calls'] if c[:3] == ['aws', 'lambda', 'add-permission']]
        self.assertEqual(len(grants), 2)

    def test_unqualified_routing_refuses_mutation(self):
        result = self.run_stage({'unqualified': True})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('BOOTSTRAP_ALIAS=true', result.stderr)
        self.assertNotIn('aws lambda update-function-code', self.calls)

    def test_smoke_failure_restores_previous_version(self):
        result = self.run_stage({'smoke_fail': True})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.state['alias']['FunctionVersion'], '1')
        self.assertEqual(self.state['alias']['Description'], '')

    def test_operator_change_blocks_rollback(self):
        result = self.run_stage({'smoke_fail': True, 'operator_change': True})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.state['alias']['FunctionVersion'], '9')
        self.assertIn('PreconditionFailedException', result.stderr)

    def test_interrupted_cutover_preserves_target_and_blocks_retry(self):
        result = self.run_stage({'cutover_response_lost': True})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.state['alias']['Description'], 'oxide-pending:previous=1,candidate=2')
        self.state['calls'] = []
        result = self.run_stage(self.state)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('previous=1,candidate=2', result.stderr)
        self.assertNotIn('aws lambda update-function-code', self.calls)
        self.assertNotIn('aws lambda update-alias', self.calls)

    def test_operator_change_blocks_success_clearance(self):
        result = self.run_stage({'operator_change': True})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.state['alias']['FunctionVersion'], '9')
        self.assertIn('metadata clearance failed', result.stderr)

    def test_bootstrap_never_moves_existing_alias(self):
        result = self.run_stage({'unqualified': True}, BOOTSTRAP_ALIAS='true')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('aws lambda update-alias', self.calls)
        self.assertNotIn('aws lambda create-alias', self.calls)



    def test_bootstrap_does_not_allocate_pool(self):
        for missing in (False, True):
            with self.subTest(missing=missing):
                result = self.run_stage({'missing_function': missing, 'alias': None, 'unqualified': True}, BOOTSTRAP_ALIAS='true')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse(any('provisioned-concurrency-config' in c for c in self.calls))

    def test_unqualified_routing_does_not_allocate_pool(self):
        result = self.run_stage({'unqualified': True})
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('aws lambda put-provisioned-concurrency-config', self.calls)

    def test_pool_ready_precedes_cutover(self):
        result = self.run_stage()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertLess(self.calls.index('aws lambda put-provisioned-concurrency-config'), self.calls.index('aws lambda update-alias'))
        self.assertEqual(self.state['pools']['2']['Status'], 'READY')

    def test_failed_candidate_pool_preserves_alias(self):
        result = self.run_stage({'pool_fail': True})
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('aws lambda update-alias', self.calls)
        self.assertNotIn('2', self.state['pools'])

    def test_previous_pool_survives_until_smoke(self):
        result = self.run_stage({'pools': {'1': {'Status': 'READY', 'RequestedProvisionedConcurrentExecutions': 14}}})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('1', self.state['pools_at_smoke'])
        self.assertIn('2', self.state['pools_at_smoke'])
        self.assertNotIn('1', self.state['pools'])

    def test_failed_smoke_keeps_rollback_pool(self):
        result = self.run_stage({'smoke_fail': True, 'pools': {'1': {'Status': 'READY', 'RequestedProvisionedConcurrentExecutions': 14}}})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.state['alias']['FunctionVersion'], '1')
        self.assertIn('1', self.state['pools'])
        self.assertNotIn('2', self.state['pools'])

    def test_previous_pool_cleanup_failure_keeps_recovery_metadata(self):
        result = self.run_stage({'pool_delete_fail': True, 'pools': {'1': {'Status': 'READY', 'RequestedProvisionedConcurrentExecutions': 14}}})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('1', self.state['pools'])
        self.assertEqual(self.state['alias']['Description'], 'oxide-pending:previous=1,candidate=2')
        self.assertIn('Could not release the previous pool', result.stderr)

    def test_failed_live_pool_is_retried(self):
        result = self.run_stage({'alias': {'FunctionVersion': '2', 'RevisionId': 'live', 'Description': ''},
                                 'pools': {'2': {'Status': 'FAILED', 'RequestedProvisionedConcurrentExecutions': 14}}})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('aws lambda put-provisioned-concurrency-config', self.calls)
        self.assertEqual(self.state['pools']['2']['Status'], 'READY')


if __name__ == '__main__':
    if '--fake' in sys.argv:
        fake_command()
    else:
        unittest.main()
