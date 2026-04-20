import { DomainSeparator } from "@aztec/constants";
import { Fr } from "@aztec/foundation/curves/bn254";
import { type AbiType, EventSelector, decodeFromAbi } from "@aztec/stdlib/abi";
import type { AztecAddress } from "@aztec/stdlib/aztec-address";
import { computeLogTag } from "@aztec/stdlib/hash";
import type { PublicLog } from "@aztec/stdlib/logs";

import type { OxideBinding } from "../clients.js";

// Mirrors the Noir `#[event] struct OxideBinding { notes_hash, exits_hash }`
// in `oxide_bridge_contract/src/main.nr`. Pinned here so the tee package can
// decode the log without pulling from `packages/l2-contracts/artifacts` (which
// would couple tee to the l2-contracts build output). The selector is stable
// across rebuilds as long as the struct name and field types don't change;
// regenerating the artifact surfaces any drift as a failing e2e.
export const OXIDE_BINDING_EVENT_SELECTOR = EventSelector.fromString("0x4c971d90");

const OXIDE_BINDING_ABI_TYPE: AbiType = {
  kind: "struct",
  fields: [
    { name: "notes_hash", type: { kind: "field" } },
    { name: "exits_hash", type: { kind: "field" } },
  ],
  path: "OxideBridge::OxideBinding",
};

// Tagged public logs encode `fields[0] = computeLogTag(selector, EVENT_LOG_TAG)`
// (see `@aztec/aztec.js/api/events.ts`), not the raw selector. The log's payload
// (the struct fields) is `fields.slice(1)` (via `getEmittedFieldsWithoutTag()`).
// Compute the tag once and cache it - it's a static derivation of our selector.
let cachedLogTag: Fr | undefined;
async function getOxideBindingLogTag(): Promise<Fr> {
  if (!cachedLogTag) {
    cachedLogTag = await computeLogTag(
      OXIDE_BINDING_EVENT_SELECTOR.toField(),
      DomainSeparator.EVENT_LOG_TAG,
    );
  }
  return cachedLogTag;
}

// Filter a tx's public logs down to `OxideBinding` emissions from the bridge
// contract, and decode the payload. Returns at most one per matching log - the
// `_yeet` contract function emits exactly one binding per tx, so the caller
// checks `length === 1` against the attestation.
export async function decodeOxideBindings(
  publicLogs: PublicLog[],
  bridgeAddress: AztecAddress,
): Promise<OxideBinding[]> {
  const logTag = await getOxideBindingLogTag();
  const out: OxideBinding[] = [];
  for (const log of publicLogs) {
    if (!log.contractAddress.equals(bridgeAddress)) continue;
    if (log.fields.length === 0) continue;
    if (!log.fields[0].equals(logTag)) continue;

    // `decodeFromAbi` returns `kind: "field"` entries as bigint (see
    // `@aztec/stdlib/abi/decoder.ts`), so re-wrap into Fr so the binding
    // interoperates with the rest of the TEE's Fr-typed surfaces.
    const decoded = decodeFromAbi(
      [OXIDE_BINDING_ABI_TYPE],
      log.getEmittedFieldsWithoutTag(),
    ) as { notes_hash: bigint; exits_hash: bigint };
    out.push({
      notesHash: new Fr(decoded.notes_hash),
      exitsHash: new Fr(decoded.exits_hash),
    });
  }
  return out;
}
