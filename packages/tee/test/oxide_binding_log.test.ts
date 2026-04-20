import { describe, expect, it } from "vitest";

import { DomainSeparator } from "@aztec/constants";
import { Fr } from "@aztec/foundation/curves/bn254";
import { EventSelector } from "@aztec/stdlib/abi";
import { AztecAddress } from "@aztec/stdlib/aztec-address";
import { computeLogTag } from "@aztec/stdlib/hash";
import { PublicLog } from "@aztec/stdlib/logs";

import {
  OXIDE_BINDING_EVENT_SELECTOR,
  decodeOxideBindings,
} from "../src/adapters/oxide_binding_log.js";

// Real public-event logs put `computeLogTag(selector, EVENT_LOG_TAG)` at
// `fields[0]` and the struct payload at `fields[1..]`. Reproduce that shape
// here so the unit tests exercise the same filter/decode path as the adapter
// runs against `node.getTxEffect(...).publicLogs`.
async function bindingLog(
  emitter: AztecAddress,
  notesHash: Fr,
  exitsHash: Fr,
  selector: EventSelector = OXIDE_BINDING_EVENT_SELECTOR,
): Promise<PublicLog> {
  const tag = await computeLogTag(selector.toField(), DomainSeparator.EVENT_LOG_TAG);
  return new PublicLog(emitter, [tag, notesHash, exitsHash]);
}

describe("decodeOxideBindings", () => {
  it("decodes a single OxideBinding emitted by the bridge", async () => {
    const bridge = await AztecAddress.random();
    const notesHash = Fr.random();
    const exitsHash = Fr.random();
    const log = await bindingLog(bridge, notesHash, exitsHash);

    const decoded = await decodeOxideBindings([log], bridge);
    expect(decoded.length).toBe(1);
    expect(decoded[0].notesHash.equals(notesHash)).toBe(true);
    expect(decoded[0].exitsHash.equals(exitsHash)).toBe(true);
  });

  it("filters out logs emitted by other contracts", async () => {
    const bridge = await AztecAddress.random();
    const other = await AztecAddress.random();
    const logs = [await bindingLog(other, Fr.random(), Fr.random())];

    expect(await decodeOxideBindings(logs, bridge)).toEqual([]);
  });

  it("filters out logs whose first field doesn't match the OxideBinding log tag", async () => {
    const bridge = await AztecAddress.random();
    const wrongSelector = EventSelector.fromField(new Fr(0xdeadbeef));
    const log = await bindingLog(bridge, Fr.random(), Fr.random(), wrongSelector);

    expect(await decodeOxideBindings([log], bridge)).toEqual([]);
  });

  it("returns multiple bindings from the bridge when more than one is emitted", async () => {
    const bridge = await AztecAddress.random();
    const a = { notesHash: Fr.random(), exitsHash: Fr.random() };
    const b = { notesHash: Fr.random(), exitsHash: Fr.random() };

    const decoded = await decodeOxideBindings(
      [
        await bindingLog(bridge, a.notesHash, a.exitsHash),
        await bindingLog(bridge, b.notesHash, b.exitsHash),
      ],
      bridge,
    );
    expect(decoded.length).toBe(2);
    expect(decoded[0].notesHash.equals(a.notesHash)).toBe(true);
    expect(decoded[1].notesHash.equals(b.notesHash)).toBe(true);
  });

  it("ignores logs with an unrelated large-value first field", async () => {
    // Real txs emit non-OxideBinding public logs whose first field is a
    // different log tag. Those must be filtered out; the raw value at
    // `fields[0]` is opaque to us beyond the tag-equality check.
    const bridge = await AztecAddress.random();
    const big = new PublicLog(bridge, [Fr.random(), Fr.random(), Fr.random()]);
    const good = await bindingLog(bridge, Fr.random(), Fr.random());

    const decoded = await decodeOxideBindings([big, good], bridge);
    expect(decoded.length).toBe(1);
  });

  it("ignores an empty-fields public log without throwing", async () => {
    const bridge = await AztecAddress.random();
    const empty = new PublicLog(bridge, []);
    const good = await bindingLog(bridge, Fr.random(), Fr.random());

    const decoded = await decodeOxideBindings([empty, good], bridge);
    expect(decoded.length).toBe(1);
  });

  it("OXIDE_BINDING_EVENT_SELECTOR matches the artifact value", () => {
    // Regenerated artifact at `packages/l2-contracts/artifacts/OxideBridge.ts`
    // pins the selector to `0x4c971d90`. If this ever drifts, either the Noir
    // event shape changed or the selector derivation changed - either way we
    // want a fast-failing signal here rather than silent mis-decodes in e2e.
    expect(OXIDE_BINDING_EVENT_SELECTOR.toString()).toBe("0x4c971d90");
  });
});
