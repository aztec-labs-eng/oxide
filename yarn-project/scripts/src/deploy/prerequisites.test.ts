import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

describe('cold prerequisite checker', () => {
  let fixture: string;
  let log: string;

  beforeEach(() => {
    fixture = mkdtempSync(path.join(tmpdir(), 'oxide-prerequisites-'));
    const bin = path.join(fixture, 'bin');
    mkdirSync(bin);
    log = path.join(fixture, 'aws.log');
    writeFileSync(log, '');
    const aws = path.join(bin, 'aws');
    writeFileSync(
      aws,
      `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >>"$STUB_LOG"
case "$1 $2" in
  "sts get-caller-identity") printf '{"Account":"%s","Arn":"arn:aws:sts::%s:assumed-role/aws-reserved/sso.amazonaws.com/eu-west-2/AWSReservedSSO_AdministratorAccess_4a2b506c8b2b35c2/session","UserId":"x"}\\n' "\${STUB_ACCOUNT:-936303389581}" "\${STUB_ACCOUNT:-936303389581}" ;;
  "organizations describe-organization")
    [ "\${STUB_ORG_DENIED:-false}" != true ] || { echo 'AccessDeniedException' >&2; exit 254; }
    printf '{"Organization":{"Id":"%s"}}\\n' "\${STUB_ORG:-o-52h87hybly}" ;;
  "iam get-role")
    [ "\${STUB_ROLE_MISSING:-false}" != true ] || { echo 'NoSuchEntity' >&2; exit 254; }
    printf '{"Role":{"Arn":"arn:aws:iam::936303389581:role/aws-reserved/sso.amazonaws.com/eu-west-2/AWSReservedSSO_AdministratorAccess_4a2b506c8b2b35c2"}}\\n' ;;
  "iam get-open-id-connect-provider") printf '{"Url":"token.actions.githubusercontent.com","ClientIDList":["sts.amazonaws.com"],"ThumbprintList":["6938fd4d98bab03faadb97b34396831e3780aea1"]}\\n' ;;
  "ec2 describe-vpcs")
    if [ -n "\${STUB_VPCS_JSON:-}" ]; then printf '%s\\n' "$STUB_VPCS_JSON"; else printf '{"Vpcs":[{"VpcId":"vpc-123"}]}\\n'; fi ;;
  "ssm get-parameter")
    case "$*" in
      *remote-builder*)
        [ "\${STUB_REMOTE_AMI_MISSING:-false}" != true ] || { echo 'ParameterNotFound' >&2; exit 254; }
        printf '{"Parameter":{"Value":"ami-11111111111111111"}}\\n' ;;
      *tee-host*)
        [ "\${STUB_TEE_AMI_MISSING:-false}" != true ] || { echo 'ParameterNotFound' >&2; exit 254; }
        printf '{"Parameter":{"Value":"ami-22222222222222222"}}\\n' ;;
    esac ;;
  "ec2 describe-images")
    case "$*" in
      *ami-11111111111111111*) printf '{"Images":[{"ImageId":"ami-11111111111111111","OwnerId":"936303389581","State":"%s"}]}\\n' "\${STUB_REMOTE_AMI_STATE:-available}" ;;
      *ami-22222222222222222*) printf '{"Images":[{"ImageId":"ami-22222222222222222","OwnerId":"936303389581","State":"%s"}]}\\n' "\${STUB_TEE_AMI_STATE:-available}" ;;
    esac ;;
  "s3api head-bucket") ;;
  "s3api get-public-access-block") printf '{"PublicAccessBlockConfiguration":{"BlockPublicAcls":true,"IgnorePublicAcls":true,"BlockPublicPolicy":true,"RestrictPublicBuckets":true}}\\n' ;;
  "s3api get-bucket-ownership-controls") printf '{"OwnershipControls":{"Rules":[{"ObjectOwnership":"BucketOwnerEnforced"}]}}\\n' ;;
  "s3api get-bucket-versioning") printf '{"Status":"Enabled"}\\n' ;;
  "s3api get-bucket-encryption") printf '{"ServerSideEncryptionConfiguration":{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}}\\n' ;;
  "route53 list-hosted-zones-by-name") printf '{"HostedZones":[{"Id":"/hostedzone/ZCHILD","Name":"staging.flocker.aztec-labs.com.","Config":{"PrivateZone":%s}}]}\\n' "\${STUB_ZONE_PRIVATE:-false}" ;;
  "route53 get-hosted-zone") printf '{"DelegationSet":{"NameServers":["ns-1.example.net.","ns-2.example.net."]}}\\n' ;;
  "acm list-certificates") printf '{"CertificateSummaryList":[{"CertificateArn":"arn:aws:acm:us-east-1:936303389581:certificate/abc","DomainName":"*.staging.flocker.aztec-labs.com","Status":"ISSUED"}]}\\n' ;;
  "acm describe-certificate") printf '{"Certificate":{"CertificateArn":"arn:aws:acm:us-east-1:936303389581:certificate/abc","DomainName":"*.staging.flocker.aztec-labs.com","SubjectAlternativeNames":["*.staging.flocker.aztec-labs.com"],"Status":"%s"}}\\n' "\${STUB_CERT_STATUS:-ISSUED}" ;;
  *) echo "unexpected aws call: $*" >&2; exit 99 ;;
esac
`,
    );
    chmodSync(aws, 0o755);
    const dig = path.join(bin, 'dig');
    writeFileSync(
      dig,
      '#!/usr/bin/env bash\necho "dig $*" >>"$STUB_LOG"\nprintf "ns-2.example.net.\\nns-1.example.net.\\n"\n',
    );
    chmodSync(dig, 0o755);
  });

  afterEach(() => rmSync(fixture, { recursive: true, force: true }));

  const run = (extraEnv: Record<string, string> = {}) =>
    spawnSync(path.join(REPO_ROOT, 'deploy', 'prerequisites.sh'), ['check', '--json'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${path.join(fixture, 'bin')}:${process.env.PATH ?? ''}`,
        ENV_NAME: 'staging',
        AWS_REGION: 'us-east-1',
        STUB_LOG: log,
        ...extraEnv,
      },
    });

  it('reports a stable all-OK document without calling a mutating AWS API', () => {
    const result = run();
    expect(result.status).toBe(0);
    const body = JSON.parse(result.stdout) as {
      schema_version: number;
      ready: boolean;
      components: { id: string; status: string; detail?: string }[];
    };
    expect(body.schema_version).toBe(1);
    expect(body.ready).toBe(true);
    expect(body.components.every(component => component.status === 'OK')).toBe(true);
    expect(body.components.find(component => component.id === 'aws.caller_operator')?.detail).toBe(
      'caller normalizes to a declared operator',
    );
    expect(readFileSync(log, 'utf8')).not.toMatch(/\b(create|put|delete|change|update)-/);
    expect(readFileSync(log, 'utf8')).toContain('dig @1.1.1.1 +short NS staging.flocker.aztec-labs.com');
  });

  it('treats account mismatch as fatal and performs no cross-account inventory', () => {
    const result = run({ STUB_ACCOUNT: '469938015483' });
    expect(result.status).toBe(3);
    const body = JSON.parse(result.stdout) as { ready: boolean; components: { id: string; status: string }[] };
    expect(body.ready).toBe(false);
    expect(body.components.find(component => component.id === 'aws.account')?.status).toBe('MISMATCH');
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('distinguishes denied organization access from a wrong organization', () => {
    const denied = JSON.parse(run({ STUB_ORG_DENIED: 'true' }).stdout) as {
      components: { id: string; status: string }[];
    };
    expect(denied.components.find(component => component.id === 'aws.organization')?.status).toBe('DENIED');

    const wrong = JSON.parse(run({ STUB_ORG: 'o-aaaaaaaaaa' }).stdout) as {
      components: { id: string; status: string }[];
    };
    expect(wrong.components.find(component => component.id === 'aws.organization')?.status).toBe('MISMATCH');
  });

  it('reports missing operator roles and missing or multiple default VPCs', () => {
    const missingRole = JSON.parse(run({ STUB_ROLE_MISSING: 'true' }).stdout) as {
      components: { id: string; status: string }[];
    };
    expect(missingRole.components.find(component => component.id === 'aws.operators')?.status).toBe('MISSING');

    const missingVpc = JSON.parse(run({ STUB_VPCS_JSON: '{"Vpcs":[]}' }).stdout) as {
      components: { id: string; status: string }[];
    };
    expect(missingVpc.components.find(component => component.id === 'aws.default_vpc')?.status).toBe('MISSING');

    const multipleVpcs = JSON.parse(
      run({ STUB_VPCS_JSON: '{"Vpcs":[{"VpcId":"vpc-1"},{"VpcId":"vpc-2"}]}' }).stdout,
    ) as { components: { id: string; status: string }[] };
    expect(multipleVpcs.components.find(component => component.id === 'aws.default_vpc')?.status).toBe('MISMATCH');
  });

  it('does not mistake a private hosted zone for the required public zone', () => {
    const body = JSON.parse(run({ STUB_ZONE_PRIVATE: 'true' }).stdout) as {
      components: { id: string; status: string }[];
    };
    expect(body.components.find(component => component.id === 'dns.zone')?.status).toBe('MISMATCH');
    expect(body.components.find(component => component.id === 'dns.delegation')?.status).toBe('PENDING');
  });

  it('reports an exact pending certificate as pending, not missing', () => {
    const body = JSON.parse(run({ STUB_CERT_STATUS: 'PENDING_VALIDATION' }).stdout) as {
      components: { id: string; status: string; handoff?: string }[];
    };
    const certificate = body.components.find(component => component.id === 'certificate.acm');
    expect(certificate?.status).toBe('PENDING');
    expect(certificate?.handoff).toContain('prerequisites provision --env staging --only certificate');
  });

  it('requires both published substrate AMIs to exist and remain available', () => {
    const missing = JSON.parse(run({ STUB_TEE_AMI_MISSING: 'true' }).stdout) as {
      components: { id: string; status: string; handoff?: string }[];
    };
    const tee = missing.components.find(component => component.id === 'substrate.tee_host_ami');
    expect(tee?.status).toBe('MISSING');
    expect(tee?.handoff).toContain('builder publish-tee-host-ami --env staging');

    const pending = JSON.parse(run({ STUB_REMOTE_AMI_STATE: 'pending' }).stdout) as {
      components: { id: string; status: string; handoff?: string }[];
    };
    const builder = pending.components.find(component => component.id === 'substrate.remote_builder_ami');
    expect(builder?.status).toBe('PENDING');
    expect(builder?.handoff).toContain('builder publish-ami --env staging');
  });
});
