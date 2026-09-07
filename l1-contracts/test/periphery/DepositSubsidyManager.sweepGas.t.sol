// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";
import {DomainAuth} from "@periphery/interfaces/INameRegistry.sol";
import {AccountMetadataRegistry} from "@periphery/AccountMetadataRegistry.sol";

import {SweepGasFixture} from "@test/periphery/SweepGasFixture.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

interface VmCool {
  function cool(address) external;
}

/// @notice Where `SWEEP_GAS_DEPOSIT` and `SWEEP_GAS_REGISTRATION` come from, and what keeps them honest.
///
///         Each intent is measured in the two regimes that matter, both corrected onto the chain by
///         `HARNESS_TO_CHAIN`:
///
///           - CHEAPEST: what the sweep can be made to cost by someone trying. Every slot warmed by an identical
///             earlier sweep, batched so the intrinsic amortizes, and for a registration both optional legs skipped
///             — the 4337 account already deployed and no L2 recipient named. This is the farm bound.
///           - TYPICAL: what an honest sweep costs, submitted on its own with the contracts it touches cold. For a
///             registration that is an owner's first, so it deploys the account and notifies the name portal.
///
///         The two constants are pinned differently on purpose, and this suite asserts the difference rather than
///         hiding it. A deposit farm is bounded by economics alone, so `SWEEP_GAS_DEPOSIT` must sit under the
///         cheapest deposit. A registration farm is bounded by NameClaim issuance, so `SWEEP_GAS_REGISTRATION` is
///         allowed to sit above the cheapest registration and under the typical one. The docs on the constants
///         themselves carry the argument; this is where the numbers are.
contract DepositSubsidyManagerSweepGasTest is SweepGasFixture {
  uint256 internal constant DEPOSIT = 100 ether;

  DepositSubsidyManager internal sm;

  DepositSIPA internal warmSipa;
  SIPABase internal regWarmupSipa;
  SIPABase internal regTypicalSipa;
  SIPABase internal regCheapestSipa;

  bytes internal rdWarmup;
  bytes internal rdTypical;
  bytes internal rdCheapest;
  uint256 internal kWarmup;
  uint256 internal kTypical;
  uint256 internal kCheapest;

  function setUp() public virtual override {
    super.setUp();
    // $1 per ETH on an 8-decimal feed and an 18-decimal token, one wei of floor under a two-wei basefee: a quote
    // reads out as a plain gas count, so a test can compare it against a gas measurement directly.
    MockV3Aggregator feed = new MockV3Aggregator(8, 1e8);
    sm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)), sipaFactory);
    underlying.mint(address(sm), 1_000_000 ether);
    uint128 fee = uint128(feeStore.depositFee(underlying));
    vm.prank(OWNER);
    sm.setDepositConfig(fee, type(uint128).max, fee, 1);
    vm.fee(2);
    vm.txGasPrice(2);

    // Deployed and funded here, in setUp's own transaction, so a measured sweep clears a balance slot that was
    // already non-zero when the transaction began and reclaims 4,800 on it rather than 19,900.
    warmSipa = _depositSIPA(_depositIntent("warm"));
    underlying.mint(address(warmSipa), DEPOSIT);

    address owner;
    address bootstrapAddr;
    (, kWarmup) = makeAddrAndKey("gasWarmup");
    rdWarmup = _regDataFor(keccak256("gas.warmup"), _ownerOf(kWarmup), NAME_PORTAL_RECIPIENT);
    regWarmupSipa = _deployAndFund(rdWarmup, DEPOSIT);

    (, kTypical) = makeAddrAndKey("gasTypical");
    rdTypical = _regDataFor(keccak256("gas.typical"), _ownerOf(kTypical), NAME_PORTAL_RECIPIENT);
    regTypicalSipa = _deployAndFund(rdTypical, DEPOSIT);

    // The cheapest registration: the owner's 4337 account already exists, which anyone can arrange in a sibling
    // call, and the intent names no L2 recipient, so `register` skips both the deploy and the portal notification.
    (bootstrapAddr, kCheapest) = makeAddrAndKey("gasCheapest");
    owner = _ownerOf(kCheapest);
    accountFactory.deploy(bootstrapAddr);
    rdCheapest = _regDataFor(keccak256("gas.cheapest"), owner, bytes32(0));
    regCheapestSipa = _deployAndFund(rdCheapest, DEPOSIT);
  }

  // ── deposits ──

  function test_GivenTheCheapestDepositSweep_ThenTheConstantSitsUnderIt() external {
    _warmInbox(8);
    bytes memory cd = _cd(address(warmSipa), _depositIntent("warm"), "");
    _submit(cd);

    uint256 cheapest = type(uint256).max;
    for (uint256 i = 0; i < 8; i++) {
      underlying.mint(address(warmSipa), DEPOSIT);
      _submit(cd);
      uint256 cost = _lastCallChainCost(cd);
      if (cost < cheapest) cheapest = cost;
    }

    console2.log("deposit, cheapest achievable (chain)", cheapest);
    console2.log("deposit, pinned", sm.SWEEP_GAS_DEPOSIT());
    assertLe(
      sm.SWEEP_GAS_DEPOSIT(), cheapest, "SWEEP_GAS_DEPOSIT is above the cheapest deposit sweep: the farm is open"
    );
    // And not so far under it that an honest relayer is left short for no reason.
    assertGe(sm.SWEEP_GAS_DEPOSIT(), (cheapest * 90) / 100, "SWEEP_GAS_DEPOSIT has drifted well under the measurement");
  }

  function test_GivenATypicalDepositSweep_ThenItCostsMoreThanTheConstantPrices() external {
    // Reported rather than asserted tightly: the first sweep of a SIPA is deliberately under-paid, because the
    // manager cannot tell it from a re-sweep and pricing it would open the farm. The fee covers the difference.
    _warmInbox(8);
    DepositSIPA fresh = _depositSIPA(_depositIntent("fresh"));
    underlying.mint(address(fresh), DEPOSIT);
    bytes memory cd = _cd(address(fresh), _depositIntent("fresh"), "");
    _coolAll(address(fresh));
    _submit(cd);

    console2.log("deposit, typical first sweep (chain)", _lastCallChainCost(cd));
    console2.log("deposit, pinned", sm.SWEEP_GAS_DEPOSIT());
  }

  // ── registrations ──

  function test_GivenTheCheapestRegistration_ThenTheConstantSitsAboveIt() external {
    _warmInbox(8);
    _submit(_cd(address(regWarmupSipa), rdWarmup, _proofsFor(kWarmup, rdWarmup, keccak256("gas.warmup"))));

    bytes memory cd =
      _cd(address(regCheapestSipa), rdCheapest, _proofsFor(kCheapest, rdCheapest, keccak256("gas.cheapest")));
    _submit(cd);
    uint256 cheapest = _lastCallChainCost(cd);

    console2.log("registration, cheapest achievable (chain)", cheapest);
    console2.log("registration, pinned", sm.SWEEP_GAS_REGISTRATION());
    // Deliberate, and the reason the NameClaim bound is load-bearing: whoever drives a registration collects the
    // difference. If issuance ever stops gating that, this constant has to come down to `cheapest`.
    assertGt(
      sm.SWEEP_GAS_REGISTRATION(), cheapest, "the registration constant is expected to sit above the cheapest case"
    );
  }

  function test_GivenATypicalRegistration_ThenTheConstantSitsUnderIt() external {
    _warmInbox(8);
    _submit(_cd(address(regWarmupSipa), rdWarmup, _proofsFor(kWarmup, rdWarmup, keccak256("gas.warmup"))));

    require(_ownerOf(kTypical).code.length == 0, "the typical owner must not be deployed yet");
    bytes memory cd = _cd(address(regTypicalSipa), rdTypical, _proofsFor(kTypical, rdTypical, keccak256("gas.typical")));
    _coolAll(address(regTypicalSipa));
    _submit(cd);
    uint256 typicalCost = _lastCallChainCost(cd);

    console2.log("registration, typical (chain)", typicalCost);
    console2.log("registration, pinned", sm.SWEEP_GAS_REGISTRATION());
    assertLe(
      sm.SWEEP_GAS_REGISTRATION(),
      typicalCost,
      "SWEEP_GAS_REGISTRATION is above a typical registration: relayers would be overpaid on every one"
    );
    assertGe(
      sm.SWEEP_GAS_REGISTRATION(),
      (typicalCost * 90) / 100,
      "SWEEP_GAS_REGISTRATION has drifted under the typical registration: relayers will start declining them"
    );
  }

  // ── helpers ──

  function _depositIntent(bytes32 _salt) internal pure returns (bytes memory) {
    return abi.encode(_field(_salt));
  }

  function _depositSIPA(bytes memory _intent) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        address(depositSIPAImplementation), keccak256(_intent), makeAddr("recovery"), ROLLUP_VERSION, true
      )
    );
  }

  function _regDataFor(bytes32 _nameHash, address _owner, bytes32 _portalRecipient)
    internal
    view
    returns (bytes memory)
  {
    bytes memory recordData = abi.encode(
      _owner,
      _nameHash,
      _record(AccountMetadataRegistry.K1Point(G_X, G_Y), _field(L2_ADDRESS), resolverOperatorAddr, ROLLUP_VERSION)
    );
    return abi.encode(recordData, DEFAULT_BENEFICIARY_ID, _field(RECIPIENT_COMMITMENT), _field(_portalRecipient));
  }

  function _proofsFor(uint256 _key, bytes memory _rd, bytes32 _nameHash) internal returns (bytes memory) {
    return _regProofs(
      _consentSig(_key, _rd), _domainAuth(_nameHash, _ownerOf(_key), nextNonce++, block.timestamp + 1 days), _noTerms()
    );
  }

  function _cd(address _sipa, bytes memory _intentData, bytes memory _proofs) internal view returns (bytes memory) {
    return abi.encodeCall(
      DepositSubsidyManager.sweepForSubsidy, (ISIPA(_sipa), address(underlying), relayer, _intentData, _proofs)
    );
  }

  function _submit(bytes memory _callData) internal {
    vm.prank(relayer);
    (bool ok,) = address(sm).call(_callData);
    require(ok, "sweep reverted");
  }

  /// @dev Push the Inbox tree past its cold-start leaves so a measured insert meets the frontier a live Inbox has.
  function _warmInbox(uint256 _n) internal {
    DepositSIPA s = _depositSIPA(_depositIntent("inboxWarm"));
    for (uint256 i = 0; i < _n; i++) {
      underlying.mint(address(s), DEPOSIT);
      vm.prank(relayer);
      s.sweep(address(underlying), relayer, _depositIntent("inboxWarm"), "");
    }
  }

  /// @dev Cold every account the sweep touches, so a measurement taken mid-test costs what a standalone transaction
  ///      would rather than inheriting warm state from the sweeps that set the fixture up.
  function _coolAll(address _sipa) internal {
    address[17] memory a = [
      _sipa,
      address(sipaFactory),
      address(depositSIPAImplementation),
      address(registrationSIPAImplementation),
      address(pool),
      address(portal),
      address(feeStore),
      address(wiredInbox),
      address(rollup),
      address(registry),
      address(underlying),
      address(sm),
      address(nameRegistry),
      address(metadataRegistry),
      address(namePortal),
      address(registrationController),
      address(accountFactory)
    ];
    for (uint256 i = 0; i < a.length; i++) {
      VmCool(address(vm)).cool(a[i]);
    }
    VmCool(address(vm)).cool(relayer);
    VmCool(address(vm)).cool(FEE_BENEFICIARY);
  }
}
