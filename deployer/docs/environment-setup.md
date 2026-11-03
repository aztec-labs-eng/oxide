# Environment setup

An environment is one AWS account and region, one L1 chain and one domain. You
set it up once. Every deployment in it reuses what you create here.

## Before you start

```text
Tools
  aws              AWS CLI, signed in to the target account
  terraform
  jq
  cast             Foundry; the seeder generates keys with it
  gh               GitHub CLI, with admin rights on the repository
  node, corepack

Already in the AWS account
  a public Route 53 hosted zone for the domain
  the GitHub Actions OIDC provider (token.actions.githubusercontent.com)
```

Build the deployer CLI from the repository root:

```sh
corepack yarn install --immutable
corepack yarn deploy:build
```

## 1. Write the profile

Create `environments/profiles/<environment>.json`. Every tool reads the
environment's facts from this file.

```jsonc
{
  "accountId": "<account-id>",                    // 12-digit AWS account
  "region": "<region>",
  "profile": "<aws-cli-profile>",                 // used by local Terraform runs
  "rootStateBucket": "<state-bucket>",            // created in step 3
  "rootStateKey": "oxide/root/<environment>/terraform.tfstate",
  "rootResourcePrefix": "oxide",                  // optional: preserve existing root resource names
  "hostedZoneId": "<hosted-zone-id>",             // the existing public zone
  "domain": "<domain>",                           // manifests and fleets are served under it
  "ssmRoot": "/oxide",                            // settings live under <ssmRoot>/<environment>/
  "catalogPrefix": "oxide-poc/<environment>/",    // records live under this prefix
  "globalOtelEndpoint": "<url>",                  // optional: the global collector behind Grafana
  "chain": {                                      // the L1 every unit deploys to
    "chainId": 0,
    "genesisHash": "0x…",
    "registryAddress": "0x…",                     // the Aztec Registry on that L1
    "registryCodeHash": "0x…"
  },
  "ciAllowedRefs": ["refs/heads/main"],           // optional: refs CI may deploy from
  "allowUnprofitableRelayer": false,              // optional: test environments only
  "allowAccountsAdoption": false,                 // optional: an accounts seed may adopt existing contracts
  "sharedSeeds": false,                           // optional: an ID <seed name>-<label> reads <seed name>.json (see Nightly deployment)
  "nightly": { "branch": "main", "features": [] }, // optional: the nightly app, its branch and features (see Nightly deployment)
  "teeFleet": {                                   // optional: the fleets' host shape
    "instanceType": "m6i.xlarge",                 // default m6i.xlarge
    "hosts": 1,                                   // default 1
    "maxHosts": 2,                                // default hosts + 1
    "enclaveCpuCount": 2,                         // default 2
    "enclaveMemoryMiB": 12288                     // default 12288
  },
  "resolverGateway": {                            // required to run a resolver operator
    "reservedConcurrency": 60,                    // required: resolves that the gateway runs at the same time
    "provisionedConcurrency": 0,                  // default 0: warm gateway executions
    "apiRateLimit": 5,                            // default 25: API requests per second
    "apiBurstLimit": 10                           // default 50: API requests in one burst
  },
  "slackAlerts": {                                // optional: the Slack channel that gets the alerts (see step 10)
    "workspaceId": "T…",
    "channelId": "C…"
  }
}
```

`rootResourcePrefix` defaults to `oxide`. It controls the names of the root's state and release buckets, Etherplan table, state/Etherplan/release KMS aliases, CI role, TEE registrar and router repositories, TEE image-builder resources and alerts topic. Set it to `oxidepoc` for an existing environment that uses those names, such as `dev`. Keep the value after deployment: changing it can replace resources that hold deployment data or state. Relayer and resolver repositories, the build-cache repository and deployment secrets use their existing naming conventions. `ssmRoot`, `catalogPrefix` and the root-state backend remain separate settings.

With `globalOtelEndpoint`, create the global collector token before step 4 ([modules/otel-collector](../../infra/modules/otel-collector/README.md)).

Read the chain values from the L1:

```sh
cast chain-id --rpc-url "$L1_RPC_URL"                         # chainId
cast block 0 --field hash --rpc-url "$L1_RPC_URL"             # genesisHash
cast codehash <registry-address> --rpc-url "$L1_RPC_URL"      # registryCodeHash
```

## 2. Pick the network

Add the environment to `infra/root/network_config.tf`:

```hcl
<environment> = {
  vpc_cidr = "10.<n>.0.0/16"        # a /16 no other entry uses
  availability_zones = [
    "<region>a",                    # two AZs in the profile's region
    "<region>b",
  ]
}
```

## 3. Create the state bucket

The root Terraform state lives in a bucket you create by hand:

```sh
bucket=<state-bucket>
region=<region>

aws s3api create-bucket --bucket "$bucket" --region "$region" \
  --create-bucket-configuration LocationConstraint="$region"
aws s3api put-bucket-versioning --bucket "$bucket" \
  --versioning-configuration Status=Enabled
aws s3api put-bucket-encryption --bucket "$bucket" \
  --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
aws s3api put-bucket-ownership-controls --bucket "$bucket" \
  --ownership-controls '{"Rules":[{"ObjectOwnership":"BucketOwnerEnforced"}]}'
aws s3api put-public-access-block --bucket "$bucket" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-policy --bucket "$bucket" --policy "$(jq -nc --arg b "$bucket" '{
  Version: "2012-10-17",
  Statement: [{
    Sid: "DenyInsecureTransport", Effect: "Deny", Principal: "*", Action: "s3:*",
    Resource: ["arn:aws:s3:::\($b)", "arn:aws:s3:::\($b)/*"],
    Condition: { Bool: { "aws:SecureTransport": "false" } }
  }]
}')"
```

## 4. Apply the root Terraform

```sh
infra/root/scripts/root_terraform.sh <environment> init
infra/root/scripts/root_terraform.sh <environment> plan -out=/tmp/<environment>-root.tfplan
# review the plan, then:
infra/root/scripts/root_terraform.sh <environment> apply /tmp/<environment>-root.tfplan
```

What the root creates:

```text
VPC, subnets, NAT, endpoints        one network per environment
state buckets                       relayer, resolver and TEE Terraform state
Etherplan bucket, table, KMS key    contract deployment state
releases bucket and KMS key         the catalog and the manifests
ECR repositories                    relayer, resolver, registrar, router, build cache
CloudFront, certificate, DNS        serves the manifests at https://<domain>/
TEE wildcard certificate            for fleet hostnames <fleet-id>.<domain>
TEE host AMI                        baked by Image Builder on the first apply
SNS alerts topic
Amazon Q Slack configuration        with slackAlerts in the profile (step 10)
CI deployment role                  assumed by GitHub Actions for this environment
SSM settings, secret containers     filled in step 5
```

The first apply bakes the TEE host AMI; Terraform allows up to 90 minutes for
it. `tee_host_parent_ami_ids` holds one reviewed Amazon Linux 2023 x86_64
parent AMI for each region. For a new region, add an AMI from the same release.
When you change a parent AMI, also increase `tee_host_bake_revision`.

Check the AMI handoff:

```sh
TARGET_ENVIRONMENT=<environment> corepack yarn deploy resolve_tee_host_ami
```

## 5. Seed settings and secrets

The seeder writes settings to SSM and secrets to Secrets Manager. It keeps
existing values, so it is safe to rerun. Any input can also come from a file:
set `<NAME>_FILE=<path>` instead of `<NAME>`.

First the secrets. Supply the four inputs; the seeder generates the rest and
prints their addresses:

```sh
export AWS_PROFILE=<aws-cli-profile>

export L1_RPC_URL=<url>                 # L1 RPC for deployments and services
export L1_VERIFICATION_RPC_URL=<url>    # a second RPC on the same chain, to verify deployments
export L1_METRICS_RPC_URL=<url>         # L1 RPC for the L1 observer
export AZTEC_NODE_API_KEY=<key>         # sent to the Aztec node as x-api-key

corepack yarn deploy seed_aws_params <environment> --secrets-only

# Generated:
#   L1_DEPLOYER_PRIVATE_KEY         prints the L1 deployer address
#   PORTAL_OWNER_KEYSTORE           prints the Portal owner address; it owns every PortalFactory
#   OPERATIONS_FUNDER_PRIVATE_KEY   prints the operations funder address
#   L2_DEPLOYER_SECRET              prints the L2 deployer address
#   BRIDGE_CLAIM_FPC_PASSWORD
# Skipped:
#   NAME_OWNER_KEYSTORE             uses the Portal owner keystore unless supplied
#   DOMAIN_OWNER_KEYSTORE           uses the names owner keystore unless supplied
#   RESOLVER_OPERATOR_KEYSTORE      uses the names owner keystore unless supplied
```

Then the settings, using the addresses printed above:

```sh
export AZTEC_NODE_URL=<url>                    # the default Aztec node
export L1_DEPLOYERS=<l1-deployer-address>
export PORTAL_OWNER=<portal-owner-address>     # the PortalFactory owner of every bridge factory
export BRIDGE_MAX_SPEND_WEI=<wei>              # spend cap for one bridge deployment
export NAME_MAX_SPEND_WEI=<wei>                # spend cap for one name deployment
export RESOLVER_SDN_URL=<url>                  # sanctions list the resolver checks

corepack yarn deploy seed_aws_params <environment> --vars-only
```

Optional settings:

```sh
# A separate names owner (defaults to the Portal owner):
corepack yarn deploy seed_aws_params <environment> --secrets-only --rotate NAME_OWNER_KEYSTORE
NAME_OWNER=<printed-address> corepack yarn deploy seed_aws_params <environment> --vars-only

# A separate domain owner, which signs name claims and registration terms (defaults to the names owner):
corepack yarn deploy seed_aws_params <environment> --secrets-only --rotate DOMAIN_OWNER_KEYSTORE
DOMAIN_OWNER=<printed-address> corepack yarn deploy seed_aws_params <environment> --vars-only

# A separate resolver operator, which writes the entry that users' records name (defaults to the names owner):
corepack yarn deploy seed_aws_params <environment> --secrets-only --rotate RESOLVER_OPERATOR_KEYSTORE
RESOLVER_OPERATOR=<printed-address> corepack yarn deploy seed_aws_params <environment> --vars-only

# A different Aztec node for one L2 (defaults to AZTEC_NODE_URL):
aws ssm put-parameter --type String \
  --name <ssmRoot>/<environment>/deploy/l2/<rollup-version>/L2_AZTEC_NODE_URL \
  --value <url>
```

## 6. Fund the environment keys

```text
Key                  Needs                    Used for
L1 deployer          ETH                      every contract deployment
Portal owner         ETH                      Portal deployments and bridge owner calls
Name owner           ETH and underlying       app smoke tests; the Portal owner unless set separately
Resolver operator    ETH                      the operator entry; the name owner unless set separately
Operations funder    ETH and L1 fee asset     tops up unit keys during runs
L2 deployer          fee juice on each L2     L2 token and broadcaster deployments
```

Fund the L2 deployer by hand on each L2 it deploys to. The operations funder
bridges AMOUNT of the fee asset to it when it holds less than MINIMUM fee
juice, then claims it on L2. Both values are in base units:

```sh
export TARGET_ENVIRONMENT=<environment>
source deployer/bash/shared/load_deploy_env.sh \
  L1_RPC_URL AZTEC_NODE_URL AZTEC_NODE_API_KEY RELEASE_BUCKET OPERATIONS_FUNDER_PRIVATE_KEY
node deployer/dist/cli.js fund_l2_account oxide/<environment>/shared/l2-deployer-secret \
  l2-deployer <minimum> <amount> --check
```

`--check` sends nothing. It prints the L2 deployer address, its fee juice, the
funder's balances and the action that a run takes. Run the same command without
`--check` to fund.

The operations funder tops these up during runs, so keep it funded:

```text
Fleet registrar L1 key          up to 0.5 ETH; pays enclave registrations on the TeeRegistry
Relayer L1 key                  up to 0.1 ETH
Resolver watcher L2 account     up to 100 fee asset, bridged
```

## 7. Add the Etherplan backend

```sh
infra/root/scripts/root_terraform.sh <environment> output -json etherplan_backend \
  > etherplan/.backend/<environment>.json
```

Then edit `confirmations` in that file. Terraform leaves it as a placeholder
because it depends on the chain.

## 8. Merge to main

Open one pull request with the files from steps 1, 2 and 7:

```text
environments/profiles/<environment>.json
infra/root/network_config.tf
etherplan/.backend/<environment>.json
```

Deployments only run from the refs in `ciAllowedRefs`, which default to `main`.

## 9. Create the GitHub environment

```sh
gh api -X PUT "repos/{owner}/{repo}/environments/<environment>"
gh variable set AWS_DEPLOYMENT_ROLE_ARN --env <environment> \
  --body "$(infra/root/scripts/root_terraform.sh <environment> output -raw ci_role_arn)"
gh variable set AWS_REGION --env <environment> --body <region>
```

Every deployment also waits on the shared `operator-review` environment. It already exists. Check it has required reviewers and the gate is on:

```sh
gh variable list --env operator-review    # expect OXIDE_OPERATOR_REVIEW_GATE=enabled
```

## 10. Send alerts to Slack and Grafana OnCall

Every alarm sends to the SNS topic `oxide-<environment>-alerts`. The topic has no subscriber until the profile names a Slack channel or you give the root the URL of a Grafana OnCall integration. Use one, or both.

### Slack

The root subscribes one Slack channel to the topic through Amazon Q Developer in chat applications. Before the apply, authorize the Slack workspace in Amazon Q Developer for the environment's account, and invite `@Amazon Q` to the channel. Then add `slackAlerts` to the profile:

```jsonc
"slackAlerts": {
  "workspaceId": "T…",                  // the authorized Slack workspace
  "channelId": "C…",                    // the channel that gets the alerts
  "existingConfiguration": "<name>",    // optional: the Amazon Q configuration that the root imports
  "otherTopicArns": ["arn:aws:sns:…"]   // optional: other topics of the account that the channel gets
}
```

Without `existingConfiguration`, the root creates the Amazon Q configuration `<rootResourcePrefix>-alerts-<environment>`. When an Amazon Q configuration of the account already uses the channel, set `existingConfiguration` to its name, and the root imports it.

Before you apply an imported configuration, put each topic that it gets in `otherTopicArns`. The apply removes every other topic from the configuration. Read the topics with:

```sh
aws chatbot describe-slack-channel-configurations --region us-east-2 \
  --query "SlackChannelConfigurations[?ConfigurationName=='<name>'].SnsTopicArns"
```

Apply the root again.

### Grafana OnCall

Give the topic the URL of a Grafana OnCall "Amazon SNS" integration. Seed the URL, then apply the root again:

```sh
ALERTS_ONCALL_SNS_URL=<oncall-integration-url> \
  corepack yarn deploy seed_aws_params <environment> --secrets-only
infra/root/scripts/root_terraform.sh <environment> plan -out=/tmp/<environment>-root.tfplan
infra/root/scripts/root_terraform.sh <environment> apply /tmp/<environment>-root.tfplan
```

The seeder writes only into a secret container that the root created. If the environment existed before `ALERTS_ONCALL_SNS_URL` was added, apply the root once before you seed the URL.

To change the URL, add `--rotate ALERTS_ONCALL_SNS_URL` to the seed command. Keep the URL secret: anyone who has it can open alerts. Do not put it in git or in the profile.

Check that alerts arrive and resolve:

```sh
topic=$(infra/root/scripts/root_terraform.sh <environment> output -raw alerts_topic_arn)
aws sns list-subscriptions-by-topic --topic-arn "$topic"   # SubscriptionArn is not PendingConfirmation
aws cloudwatch set-alarm-state --alarm-name <alarm> --state-value ALARM --state-reason test
aws cloudwatch set-alarm-state --alarm-name <alarm> --state-value OK --state-reason test
```

The `ALARM` command posts the alarm in Slack and opens an alert group in OnCall. The `OK` command posts the recovery in Slack and resolves the alert group.

## 11. Send logs to the global collector

When the profile sets `globalOtelEndpoint`, apply [the log forwarder](../../infra/log-forwarder/README.md).

## Optional: public TEE registry

The public registry publishes enclave builds so anyone can check them. There is
one per AWS account, shared by every environment that publishes to it. Apply
it once:

```sh
terraform -chdir=infra/public_registry init \
  -backend-config="bucket=<state-bucket>" -backend-config="region=<region>"
terraform -chdir=infra/public_registry apply \
  -var="account_id=<account-id>" -var="aws_region=<region>" \
  -var='source_environments=["<environment>"]'
```

Then give each publishing environment the registry's outputs:

```sh
gh variable set TEE_PUBLIC_REGISTRY_ROLE_ARN   --env <environment> --body <publishing-role-arn>
gh variable set TEE_PUBLIC_REGISTRY_ACCOUNT_ID --env <environment> --body <account-id>
gh variable set TEE_PUBLIC_REGISTRY_BUCKET     --env <environment> --body <bucket>
gh variable set TEE_PUBLIC_REGISTRY_REGION     --env <environment> --body <region>
gh variable set TEE_PUBLIC_REGISTRY_BASE_URL   --env <environment> --body <cloudfront-url>   # optional
```

Publish a host release with the **Publish public TEE artifacts** workflow. It takes the host release and the bridge factory whose TeeRegistry accepts its PCR0. It checks the TeeRegistry on L1 before it publishes. It publishes the EIF, the host bundles and a manifest under `tee/v1/`, each at the address of its SHA256, and gives the manifest reference as its output.

## Next

- [Deployment setup](deployment-setup.md): prepare the first deployment in this
  environment.

## Related

- [Parameters and secrets](reference/parameters-and-secrets.md): every setting
  and secret, and who sets it.
- [Deployment model](deployment-model.md): how the units fit together.
