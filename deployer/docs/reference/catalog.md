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
├── service/<name>/        registrar and router images
└── seeds/
    ├── bridges/<brg-id>/            published bridge seeds, by sha256
    └── bridge-factories/<bfc-id>/   published bridge factory seeds, by sha256

<catalogPrefix>artifacts/  enclave images, host bundles, L2 token artifacts

<kind>  bridge-factory, bridge, fleet, entry
```

The catalog also holds the records of the app units from before the split: channel, accounts, name-core,
forwarding-table, resolver-operator, relayer and feature. They stay as history, and the deployer does not write them.

A bridge factory record names its host release and PCR0, and the addresses and deployment proofs of its TeeRegistry and PortalFactory. A bridge record and a fleet record name their bridge factory.

Read a unit's latest record:

```sh
aws s3 cp "s3://$RELEASE_BUCKET/<catalogPrefix>deployments/bridge/brg-dai001/current.json" -
aws s3 cp "s3://$RELEASE_BUCKET/<path-from-current.json>" -
```

## Next

- [Deployer](../../README.md): back to the start page.

## Related

- [Deployment model](../deployment-model.md): what records and links are.
