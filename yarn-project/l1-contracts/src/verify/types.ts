/**
 * Shapes describing an L1 contract deployment so it can be source-verified on a block explorer
 * (Etherscan, Sepolia for dev) after the fact. `deploy_bridge` records one of these per contract it
 * deploys and emits the collected list; the post-deploy `verify-contracts` step consumes it.
 */

/**
 * How the contract's source/artifact is produced, which determines how it is verified.
 *
 * Today every Oxide L1 contract — including the forked `CertManager` / `NitroValidator` under
 * `src/oxide/lib/` and the auto-generated Honk verifiers under `src/oxide/generated/` — is compiled
 * by the `l1-contracts/` foundry project, so all deployments are `foundry` and verify with a single
 * `forge verify-contract` invocation against that project. The union is kept open so a future
 * prebuilt/external artifact can declare a different verification path rather than silently
 * mis-verifying.
 */
export type ContractSourceKind = 'foundry';

/** A single deployed contract, with everything needed to reproduce its verification. */
export interface ContractDeployment {
  /** Human-readable label, e.g. `TEEPortal`. */
  name: string;
  /**
   * Foundry fully-qualified name passed to `forge verify-contract`, e.g.
   * `src/oxide/TEEPortal.sol:TEEPortal`. For the two escape-door verifiers the contract name is
   * `HonkVerifier` (one per circuit file), e.g.
   * `src/oxide/generated/FrozenNotesEscapeDoorVerifier.sol:HonkVerifier`.
   */
  fqn: string;
  /** Deployed address (checksummed or lowercase 0x-hex). */
  address: string;
  /**
   * ABI-encoded constructor arguments as hex. `0x` when the constructor takes no arguments. This is
   * the encoding of the constructor inputs only — not prefixed with the contract's creation
   * bytecode.
   */
  constructorArgs: `0x${string}`;
  sourceKind: ContractSourceKind;
}

/** Sink that accumulates {@link ContractDeployment}s as contracts are deployed. */
export type DeploymentRecorder = (deployment: ContractDeployment) => void;
