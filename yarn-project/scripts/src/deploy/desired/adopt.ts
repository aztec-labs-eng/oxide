import { DescribeAddressesCommand, EC2Client } from '@aws-sdk/client-ec2';
import { GetFunctionCommand, GetFunctionConcurrencyCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { copyFileSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { REPO_ROOT, readBootstrap } from './artifacts.js';
import { findHost } from './cloud_resources.js';
import type { DesiredContext } from './context.js';
import { oxideTerraformTarget, terraformRunner, terraformState } from './terraform.js';

export async function adoptEnvironment(context: DesiredContext, planOnly: boolean): Promise<void> {
  const { spec } = context;
  const bootstrap = await readBootstrap(context);
  const config = { region: spec.aws.region, credentials: context.credentials };
  const ec2 = new EC2Client(config);
  const lambda = new LambdaClient(config);
  try {
    const host = await findHost(context, `oxide-svc-${spec.environment}-host`);
    if (!host) {
      throw new Error('No existing service host to adopt.');
    }
    const address = (
      await ec2.send(new DescribeAddressesCommand({ AllocationIds: [bootstrap['svc-host/eip-allocation-id']] }))
    ).Addresses?.[0];
    if (address?.InstanceId !== host || !address.AssociationId) {
      throw new Error('The service EIP is not associated with the host.');
    }
    const name = bootstrap['resolver-gateway/function-name'];
    const fn = await lambda.send(new GetFunctionCommand({ FunctionName: name }));
    const concurrency = await lambda.send(new GetFunctionConcurrencyCommand({ FunctionName: name }));
    if (!fn.Code?.ResolvedImageUri || !fn.Configuration?.Environment?.Variables) {
      throw new Error('The live gateway has no image or configuration.');
    }
    const variables = {
      ['account_id']: spec.aws.accountId,
      ['deployment_env']: spec.environment,
      ['gateway_image']: fn.Code.ResolvedImageUri,
      ['gateway_environment']: fn.Configuration.Environment.Variables,
      ['kms_key_arn']: fn.Configuration.KMSKeyArn ?? '',
      ['gateway_memory_mb']: fn.Configuration.MemorySize,
      ['gateway_timeout_seconds']: fn.Configuration.Timeout,
      ['gateway_concurrency']: concurrency.ReservedConcurrentExecutions ?? -1,
    };
    const root = mkdtempSync(path.join(tmpdir(), 'oxide-adopt-environment-'));
    const source = path.join(REPO_ROOT, 'infra/environment');
    for (const file of readdirSync(source)) {
      if ((file.endsWith('.tf') || file === '.terraform.lock.hcl') && (!planOnly || file !== 'backend.s3.tf')) {
        copyFileSync(path.join(source, file), path.join(root, file));
      }
    }
    writeFileSync(path.join(root, 'inputs.tfvars.json'), JSON.stringify(variables), { mode: 0o600 });
    const run = terraformRunner(oxideTerraformTarget(context), root);
    const key = `oxide-infra/${spec.environment}/environment/terraform.tfstate`;
    await run([
      'init',
      '-input=false',
      '-lockfile=readonly',
      ...(planOnly
        ? []
        : [
            `-backend-config=bucket=oxide-infra-tfstate-${spec.aws.accountId}`,
            `-backend-config=key=${key}`,
            `-backend-config=region=${spec.aws.region}`,
          ]),
    ]);
    const owned = planOnly ? {} : (await terraformState(oxideTerraformTarget(context), key)).ids;
    const imports = [
      ['aws_instance.services', host],
      ['aws_eip_association.services', address.AssociationId],
      ['aws_lambda_function.gateway', name],
      ['aws_lambda_alias.gateway_live', `${name}/live`],
      ['aws_lambda_permission.gateway_api', `${name}:live/apigateway-invoke-live`],
    ];
    for (const [resource, id] of imports) {
      if (owned[resource] && owned[resource] !== id) {
        throw new Error(`${resource} already owns another resource.`);
      }
      if (!owned[resource]) {
        console.log(`Import ${resource} <- ${id}`);
        await run(['import', '-input=false', '-var-file=inputs.tfvars.json', resource, id]);
      }
    }
    console.log(await run(['plan', '-input=false', '-lock=false', '-var-file=inputs.tfvars.json', '-no-color']));
    console.log(
      `${planOnly ? 'Scratch adoption; remote state was not written.' : 'Adoption wrote state only.'} Review files: ${root}`,
    );
  } finally {
    ec2.destroy();
    lambda.destroy();
  }
}
