# Catalog

The catalog is the deployer's record of what is deployed. It lives in the
releases bucket (setting `RELEASE_BUCKET`) under the profile's
`catalogPrefix`.

```text
<catalogPrefix>deployments/
├── <kind>/<unit-id>/
│   ├── <sha256>.json      one record per revision
│   └── current.json       points at the latest revision
├── host/<enc-id>/         enclave host releases
└── service/<name>/        registrar and router images

<catalogPrefix>artifacts/  enclave images, host bundles, L2 token artifacts

<kind>  bridge, fleet, channel, accounts, name-core, resolver-operator, relayer, entry
```

Read a unit's latest record:

```sh
aws s3 cp "s3://$RELEASE_BUCKET/<catalogPrefix>deployments/bridge/brg-dai001/current.json" -
aws s3 cp "s3://$RELEASE_BUCKET/<path-from-current.json>" -
```

## Next

- [Deployer](../../README.md): back to the start page.

## Related

- [Deployment model](../deployment-model.md): what records and links are.
