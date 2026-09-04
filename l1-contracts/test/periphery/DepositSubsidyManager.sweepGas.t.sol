// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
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

/// @notice Where the sweep-gas ceilings come from, and what keeps them honest.
///
///         The sweep is metered, so what a relayer is paid tracks what the sweep burnt and a ceiling only caps that.
///         Two figures per intent decide whether a ceiling is sized right, both corrected onto the chain by
///         `HARNESS_TO_CHAIN`:
///
///           - CHEAPEST: what the sweep can be made to cost by someone trying. Every slot warmed by an identical
///             earlier sweep, batched so the intrinsic amortizes, and for a registration both optional legs skipped
///             — the 4337 account already deployed and no L2 recipient named. The meter has to bind here rather
///             than the cap, which is what leaves a farmer out of pocket on every sweep.
///           - TYPICAL: what an honest sweep costs, submitted on its own with the contracts it touches cold. For a
///             registration that is an owner's first, so it deploys the account and notifies the name portal. Each
///             ceiling is sized here.
///
///         Both intents are sized the same way, which is what measurement buys: an intent that costs more prices
///         itself, so a ceiling no longer has to choose between paying the typical case and closing a farm.
///
///         A ceiling is compared against a chain-corrected cost and a payout against a harness-local one, never
///         across the two — see `SweepGasFixture` for why the meter carries no correction of its own.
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
    MockV3Aggregator feed = new MockV3Aggregator(8, PRICED_FEED_ANSWER);
    sm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)), sipaFactory);
    underlying.mint(address(sm), 1_000_000 ether);
    vm.prank(OWNER);
    sm.setDepositConfig(PRICED_MIN_PROFIT, type(uint128).max, PRICED_MIN_PROFIT);
    vm.fee(PRICED_BASEFEE);
    vm.txGasPrice(PRICED_BASEFEE);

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

  function test_GivenTheCheapestDepositSweep_ThenTheMeterBindsRatherThanTheCeiling() external {
    _warmInbox(8);
    bytes memory cd = _cd(address(warmSipa), _depositIntent("warm"), "");
    _submit(cd);

    // The Inbox frontier makes consecutive re-sweeps cost a little differently, so payout and cost are compared
    // per sweep: a farmer is paid for the sweep they drove, not for the cheapest one in the run.
    uint256 cheapest = type(uint256).max;
    uint256 dearestPriced = 0;
    for (uint256 i = 0; i < 8; i++) {
      underlying.mint(address(warmSipa), DEPOSIT);
      uint256 priced = _pricedGas(_submit(cd), DEPOSIT_FEE);
      uint256 cost = _lastCallCost(cd);
      assertLt(priced, cost, "a warm re-sweep is paid more than it costs: the deposit farm is open");
      if (cost < cheapest) cheapest = cost;
      if (priced > dearestPriced) dearestPriced = priced;
    }

    console2.log("deposit, cheapest achievable (chain)", cheapest + HARNESS_TO_CHAIN);
    console2.log("deposit, priced at most", dearestPriced, "ceiling", sm.SWEEP_GAS_DEPOSIT_CEILING());
    assertLt(
      dearestPriced,
      sm.SWEEP_GAS_DEPOSIT_CEILING(),
      "a warm re-sweep draws the ceiling payout: the cap prices it, not the meter"
    );
  }

  function test_GivenATypicalDepositSweep_ThenTheCeilingSitsAtOrAboveIt() external {
    _warmInbox(8);
    DepositSIPA fresh = _depositSIPA(_depositIntent("fresh"));
    underlying.mint(address(fresh), DEPOSIT);
    bytes memory cd = _cd(address(fresh), _depositIntent("fresh"), "");
    _coolAll(address(fresh));
    _submit(cd);
    uint256 typicalCost = _lastCallChainCost(cd);

    console2.log("deposit, typical first sweep (chain)", typicalCost);
    console2.log("deposit, ceiling", sm.SWEEP_GAS_DEPOSIT_CEILING());
    assertGe(
      sm.SWEEP_GAS_DEPOSIT_CEILING(),
      typicalCost,
      "SWEEP_GAS_DEPOSIT_CEILING sits under a typical deposit sweep: an honest first sweep is clipped"
    );
    // And not so far over it that the cap stops bounding what padding can spend.
    assertLe(
      sm.SWEEP_GAS_DEPOSIT_CEILING(),
      (typicalCost * 110) / 100,
      "SWEEP_GAS_DEPOSIT_CEILING has drifted well above the typical deposit sweep"
    );
  }

  // ── registrations ──

  function test_GivenTheCheapestRegistration_ThenTheMeterBindsRatherThanTheCeiling() external {
    _warmInbox(8);
    _submit(_cd(address(regWarmupSipa), rdWarmup, _proofsFor(kWarmup, rdWarmup, keccak256("gas.warmup"))));

    bytes memory cd =
      _cd(address(regCheapestSipa), rdCheapest, _proofsFor(kCheapest, rdCheapest, keccak256("gas.cheapest")));
    // Read before the sweep: `_lastCallCost` reports the last call the harness made, and an external read taken
    // after the sweep would be that call.
    uint256 fee = registrationSIPAImplementation.DEPOSIT_FEE();
    uint256 priced = _pricedGas(_submit(cd), fee);
    uint256 cheapest = _lastCallCost(cd);

    console2.log("registration, cheapest achievable (chain)", cheapest + HARNESS_TO_CHAIN);
    console2.log("registration, priced", priced, "ceiling", sm.SWEEP_GAS_REGISTRATION_CEILING());
    // What the meter replaces: the payout no longer has to be argued down to the cheapest registration, because a
    // registration that skips the account deploy and the portal notification simply meters lower and is paid less.
    assertLt(
      priced,
      sm.SWEEP_GAS_REGISTRATION_CEILING(),
      "the cheapest registration draws the ceiling payout: the cap prices it, not the meter"
    );
    assertLt(priced, cheapest, "the cheapest registration is paid more than it costs: driving one turns a profit");
  }

  function test_GivenATypicalRegistration_ThenTheCeilingSitsAtOrAboveIt() external {
    _warmInbox(8);
    _submit(_cd(address(regWarmupSipa), rdWarmup, _proofsFor(kWarmup, rdWarmup, keccak256("gas.warmup"))));

    require(_ownerOf(kTypical).code.length == 0, "the typical owner must not be deployed yet");
    bytes memory cd = _cd(address(regTypicalSipa), rdTypical, _proofsFor(kTypical, rdTypical, keccak256("gas.typical")));
    _coolAll(address(regTypicalSipa));
    _submit(cd);
    uint256 typicalCost = _lastCallChainCost(cd);

    console2.log("registration, typical (chain)", typicalCost);
    console2.log("registration, ceiling", sm.SWEEP_GAS_REGISTRATION_CEILING());
    assertGe(
      sm.SWEEP_GAS_REGISTRATION_CEILING(),
      typicalCost,
      "SWEEP_GAS_REGISTRATION_CEILING sits under a typical registration: relayers would be clipped on every one"
    );
    assertLe(
      sm.SWEEP_GAS_REGISTRATION_CEILING(),
      (typicalCost * 110) / 100,
      "SWEEP_GAS_REGISTRATION_CEILING has drifted well above the typical registration"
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
    return abi.encode(
      recordData, REGISTRATION_FEE, FEE_BENEFICIARY, _field(RECIPIENT_COMMITMENT), _field(_portalRecipient)
    );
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

  function _submit(bytes memory _callData) internal returns (uint256 quote) {
    vm.prank(relayer);
    (bool ok, bytes memory ret) = address(sm).call(_callData);
    require(ok, "sweep reverted");
    quote = abi.decode(ret, (uint256));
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
    address[16] memory a = [
      _sipa,
      address(sipaFactory),
      address(depositSIPAImplementation),
      address(registrationSIPAImplementation),
      address(pool),
      address(portal),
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
