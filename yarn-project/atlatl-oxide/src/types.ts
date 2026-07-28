// Shared types the atlatl-oxide integration exposes — PriceOracle, PortalContext, withdrawal job/cursor shapes,
// and the `portalId` helper. Re-exported so consumers get them from this package without depending on atlatl-js.
// TODO: Only export unique types from atlatl-js's sub-packages and re-export them here.
export * from '@atlatl/atlatl-js/withdrawal_processor/types.js';
export type { EarlySubmitPolicy } from '@atlatl/atlatl-js/profitable_partial_epoch_policy/types.js';
