#!/usr/bin/env node
// TODO: delete this file + txe_json_loader.mjs and launch the stock @aztec/txe bin from
// noir-projects/bootstrap.sh once https://github.com/AztecProtocol/aztec-packages/pull/24574
// is in the pinned nightly.
// TXE launcher for noir-projects tests (see noir-projects/bootstrap.sh `test`). The stock
// `aztec start --txe` registers no protocol-contract instances, so any public call to a protocol
// contract — OxideToken's constructor calls ContractInstanceRegistry.set_update_delay — dies in
// the AVM with "Derived address should be found if the instance was retrieved". This wrapper
// pushes the registry into TXE's protocol-contract list before the shared contract store is
// built. It deep-imports the unbundled dest/ files because the packaged `@aztec/txe/server`
// bundle bakes the (empty) list in as a literal; the loader hook supplies the json import
// attributes those unbundled files rely on esbuild for.
import { register } from 'node:module';

register(new URL('./txe_json_loader.mjs', import.meta.url));

const { createLogger } = await import('@aztec/aztec.js/log');
const { startHttpRpcServer } = await import('@aztec/foundation/json-rpc/server');
const { TXE_REQUIRED_PROTOCOL_CONTRACTS } = await import('./node_modules/@aztec/txe/dest/index.js');
const { createTXERpcServer } = await import('./node_modules/@aztec/txe/dest/rpc_server.js');

// Same world-state thread cap as @aztec/txe's own bin (workers inherit process.env).
process.env.HARDWARE_CONCURRENCY ??= '2';

TXE_REQUIRED_PROTOCOL_CONTRACTS.push('ContractInstanceRegistry');

const { TXE_PORT = 8080 } = process.env;
const logger = createLogger('txe:rpc');
const txeServer = await createTXERpcServer(logger);
const { port } = await startHttpRpcServer(txeServer, { host: '127.0.0.1', port: TXE_PORT, timeoutMs: 1e3 * 60 * 5 });
logger.info(`TXE listening on port ${port}`);
