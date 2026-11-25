# Deployer

The deployer deploys the Oxide bridges: their contracts, their L2 tokens and
the TEE fleet that serves them, one environment at a time. Start with the deployment model, then follow the guide
for what you need to do.

## Understand

- [Deployment model](docs/deployment-model.md): the units, their records and
  links, the deployment manifests, and what one run does.

## Set up

- [Environment setup](docs/environment-setup.md): once per environment. AWS
  account, root Terraform, shared settings and secrets, GitHub environment.
- [Deployment setup](docs/deployment-setup.md): once per deployment. Unit tag, bridge factory, seed files, checks before the first run.

## Deploy

- [Runbook: deploy Oxide](docs/runbook-deploy-oxide.md): run the deployment and check the manifests.
- [Nightly deployment](docs/nightly-deployment.md): deploy an environment from main every night, with new unit IDs only when a fixed value changes.
- [Local bridges](docs/local-bridges.md): deploy the bridges on a local Aztec network, for example for the wallet sandbox.

## Change and fix

- [Changing a deployment](docs/changing-a-deployment.md): a new bridge, a new bridge factory, new fees or new images. Which units get a new revision and which need a new ID.

## Reference

- [Parameters and secrets](docs/reference/parameters-and-secrets.md): every
  setting and secret, its scope and who sets it.
- [Catalog](docs/reference/catalog.md): where deployment records live.

## Build the CLI

From the repository root:

```sh
corepack yarn install --immutable
corepack yarn deploy:build
corepack yarn deploy help
corepack yarn deploy:test
```
