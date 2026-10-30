# Deployer

The deployer deploys Oxide: its contracts, enclaves and services, one
environment at a time. Start with the deployment model, then follow the guide
for what you need to do.

## Understand

- [Deployment model](docs/deployment-model.md): the units, their records and
  links, the deployment manifests, and what one run does.

## Set up

- [Environment setup](docs/environment-setup.md): once per environment. AWS
  account, root Terraform, shared settings and secrets, GitHub environment.
- [Deployment setup](docs/deployment-setup.md): once per deployment. Unit tag, bridge factory, seed files, checks before the first run.

## Deploy

- [Runbook: deploy Oxide](docs/runbook-deploy-oxide.md): run the deployment, approve the PCR0 of a new bridge factory and the deployment, check the manifests, deploy a relayer.
- [Nightly deployment](docs/nightly-deployment.md): deploy an environment from main every night, with new unit IDs only when a fixed value changes.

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
