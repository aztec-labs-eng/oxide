// Mirror of `l1-contracts/src/periphery/interfaces/ISIPAIntent.sol`. The deposit subsidy prices a sweep against the
// intent its SIPA declares, so an off-chain reward quote has to name the same one the Pool will pass, or the relayer
// prices a registration as a bridge and defers it as unprofitable.
export enum SIPAIntent {
  Deposit = 0,
  Registration = 1,
}
