// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IERC4626} from "@oz/interfaces/IERC4626.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {FixedRateSwapper} from "@periphery/experiments/stake/FixedRateSwapper.sol";
import {StakeEscrow} from "@periphery/experiments/stake/StakeEscrow.sol";
import {StakeEscrowFactory} from "@periphery/experiments/stake/StakeEscrowFactory.sol";
import {StakeRoute} from "@periphery/experiments/stake/StakeTypes.sol";
import {IStakePriceOracle} from "@periphery/experiments/stake/interfaces/IStakePriceOracle.sol";
import {IStakeSwapper} from "@periphery/experiments/stake/interfaces/IStakeSwapper.sol";
import {MockDaiPortal} from "@test/periphery/experiments/stake/mocks/MockDaiPortal.sol";
import {MockStakeVault} from "@test/periphery/experiments/stake/mocks/MockStakeVault.sol";

contract StakeEscrowVectorTest is Test {
  function test_EscrowAddressMatchesTheTypeScriptVector() external {
    TestERC20 dai = new TestERC20("DAI", "DAI", address(this));
    TestERC20 aztec = new TestERC20("AZTEC", "AZTEC", address(this));
    MockStakeVault vault = new MockStakeVault(IERC20(address(aztec)));
    FixedRateSwapper buy = new FixedRateSwapper(IERC20(address(dai)), IERC20(address(aztec)), 1e18, address(this));
    FixedRateSwapper sell = new FixedRateSwapper(IERC20(address(aztec)), IERC20(address(dai)), 1e18, address(this));
    MockDaiPortal portal = new MockDaiPortal(IERC20(address(dai)));
    StakeEscrowFactory factory = new StakeEscrowFactory(
      StakeRoute({
        dai: IERC20(address(dai)),
        vault: IERC4626(address(vault)),
        buySwapper: IStakeSwapper(address(buy)),
        sellSwapper: IStakeSwapper(address(sell)),
        daiPortal: IOxidePortal(address(portal)),
        priceOracle: IStakePriceOracle(address(0xdead)),
        finishGas: 500_000,
        finishTipMarginBps: 2000,
        finishMaxSlippageBps: 200
      })
    );
    StakeEscrow.Args memory args = StakeEscrow.Args({
      route: 0,
      receiver: address(0x1111111111111111111111111111111111111111),
      recipientCommitment: bytes32(0),
      minOut: 123,
      recoveryCommitment: bytes32(uint256(0xabc)),
      relayerTip: 7,
      nonce: bytes32(uint256(0x42))
    });
    assertEq(address(factory), 0x1d1499e622D69689cdf9004d05Ec547d650Ff211);
    assertEq(factory.IMPLEMENTATION(), 0x45C92C2Cd0dF7B2d705EF12CfF77Cb0Bc557Ed22);
    assertEq(factory.predictEscrowAddress(args), 0x22B498e3bcc84fA5206311fF18e3A7D35D0B08d4);
  }
}
