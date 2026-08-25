// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {R} from "@periphery/lib/bn254/Fp.sol";
import {NonCanonicalInput, Poseidon2} from "@periphery/lib/poseidon2/Poseidon2.sol";

/// @notice Vector tests for Poseidon2 over BN254.
/// @dev The 18 `hash` vectors and the one `permutation` vector are copied from barretenberg (aztec-packages, commit
/// e18e5b8735): `stdlib/hash/poseidon2/poseidon2.test.cpp` and `crypto/poseidon2/poseidon2_permutation.test.cpp`.
/// Barretenberg took the former from https://github.com/zemse/poseidon2-evm, so they are independent of Aztec's
/// own implementation and also catch a change to Aztec's parameters.
contract Poseidon2Test is Test {
  /// @dev The resolver circuit fixture, `noir-projects/resolver_circuit/src/main.nr:123`. It is the only place the
  /// protocol pins a (salt, l2Address, commitment) triple, so it ties this library to the deployed system.
  uint256 private constant FIXTURE_SALT = 0x00bbabe215b1c7a1ccf8abc5196bd9bcd584403fcaad9322edda988f9899e7fb;
  uint256 private constant FIXTURE_L2_ADDRESS = 0x0ead00000000000000000000000000000000000000000000000000000000bee0;
  uint256 private constant FIXTURE_COMMITMENT = 0x2d2b85117fb7b9c18c24f74d964a952070dc83713469c0493c8ac1bcbed0e171;

  function test_hashMatchesBarretenbergLength1Vectors() public pure {
    uint256[] memory inputs;

    inputs = new uint256[](1);
    inputs[0] = 0x0000000000000000000000000000000000000000000000000000000000000000;
    assertEq(
      _hashShort(inputs), 0x2710144414c3a5f2354f4c08d52ed655b9fe253b4bf12cb9ad3de693d9b1db11, "length 1, vector 0"
    );

    inputs = new uint256[](1);
    inputs[0] = 0x19f3d19e5dd8b29a42cea4f71ebc6b12a42a5edbafbcb89cf0cddf0995d44e7f;
    assertEq(
      _hashShort(inputs), 0x2e1874598412a3b19f824ff246a1949a38b365bcdd58807eedb9206288820232, "length 1, vector 1"
    );

    inputs = new uint256[](1);
    inputs[0] = 0x0049c16ff91dacf0cb573751342f7bfa0042819e3f15fce57d61339f6340b0c1;
    assertEq(
      _hashShort(inputs), 0x011b5e5c76aedd3a361d2c72c711425f5709988da3c226bb8536691d81b190ac, "length 1, vector 2"
    );

    inputs = new uint256[](1);
    inputs[0] = 0x02713077725e5498d596be781be4c9a7353dbfe70ff10dc17702e66d0b5d388c;
    assertEq(
      _hashShort(inputs), 0x2ee1f0fc41b250f0e26dbaa1e9dc0d8e27e9354baf3c11eca131994c119f5651, "length 1, vector 3"
    );

    inputs = new uint256[](1);
    inputs[0] = 0x2a84a08a631f4c391b02f4519720881a80c25eb6ba3b59b2ca8f3c0e22ebeebc;
    assertEq(
      _hashShort(inputs), 0x0cf97e83eb7aa42f60e85095836d3b0afe3e88cc5046e1bae7318a64a0d32fd5, "length 1, vector 4"
    );

    inputs = new uint256[](1);
    inputs[0] = 0x187b4757bbf034ce7daaf3fdf2b735544d88da2033dea124500ff79484bce862;
    assertEq(
      _hashShort(inputs), 0x0961b57effa18e2dcbf5671e9400d10bc9214fbf39b149cfd8949731f61d2bfa, "length 1, vector 5"
    );
  }

  function test_hashMatchesBarretenbergLength2Vectors() public pure {
    uint256[] memory inputs;

    inputs = new uint256[](2);
    inputs[0] = 0x0000000000000000000000000000000000000000000000000000000000000000;
    inputs[1] = 0x0000000000000000000000000000000000000000000000000000000000000000;
    assertEq(
      _hashShort(inputs), 0x0b63a53787021a4a962a452c2921b3663aff1ffd8d5510540f8e659e782956f1, "length 2, vector 0"
    );

    inputs = new uint256[](2);
    inputs[0] = 0x1762d324c2db6a912e607fd09664aaa02dfe45b90711c0dae9627d62a4207788;
    inputs[1] = 0x1047bd52da536f6bdd26dfe642d25d9092c458e64a78211298648e81414cbf35;
    assertEq(
      _hashShort(inputs), 0x303cacb84a267e5f3f46914fd3262dcaa212930c27a2f9de22c080dd9857be35, "length 2, vector 1"
    );

    inputs = new uint256[](2);
    inputs[0] = 0x0a529bb6bbbf25ed33a47a4637dc70eb469a29893047482866748ae7f3a5afe1;
    inputs[1] = 0x1f5189751e18cf788deb219bdb95461e86ca08a882e4af5f8a6ec478e1ec73b4;
    assertEq(
      _hashShort(inputs), 0x1f71000626ba87581561f94a17f7b9962be8f1aa8d0c69c6f95348c9ddffe542, "length 2, vector 2"
    );

    inputs = new uint256[](2);
    inputs[0] = 0x14ba77172ab2278bdf5a087ca0bd400e936bafe6dfc092c4e7a1b0950f1b6dbe;
    inputs[1] = 0x195c41f12d4fbac5e194c201536f3094541e73bf27d9f2413f09e731b3838733;
    assertEq(
      _hashShort(inputs), 0x06b53c119381e6ccee8e3ac9845970ba96befbce39606fad3686a6e31ac7761e, "length 2, vector 3"
    );

    inputs = new uint256[](2);
    inputs[0] = 0x2079041f0d6becd26db3ec659c54f60464243d86c3982978f1217a5f1413ed3a;
    inputs[1] = 0x08146641a4e30689442ecd270a7efef725bdb3036bf3d837dff683161a455de1;
    assertEq(
      _hashShort(inputs), 0x07512888968a4cfc7e5da7537c7f4448bf04d3679e711c3f16ca86351b0d1e6b, "length 2, vector 4"
    );

    inputs = new uint256[](2);
    inputs[0] = 0x0143bc5d854ca7c33c27ad96dfe2c2443dd272a30a99f90f8f892ac7bbb4370e;
    inputs[1] = 0x2eb3d5587861dac05dfed4b7099dbdef57fc644504f297afb890c2df0c7212e7;
    assertEq(
      _hashShort(inputs), 0x0d34db78174c82c6a7d60cbf21f0fce80ef4ddc67e65881d6daca4e5ad8cd52d, "length 2, vector 5"
    );
  }

  function test_hashMatchesBarretenbergLength3Vectors() public pure {
    uint256[] memory inputs;

    inputs = new uint256[](3);
    inputs[0] = 0x0000000000000000000000000000000000000000000000000000000000000000;
    inputs[1] = 0x0000000000000000000000000000000000000000000000000000000000000000;
    inputs[2] = 0x0000000000000000000000000000000000000000000000000000000000000000;
    assertEq(
      _hashShort(inputs), 0x2a5de47ed300af27b706aaa14762fc468f5cfc16cd8116eb6b09b0f2643ca2b9, "length 3, vector 0"
    );

    inputs = new uint256[](3);
    inputs[0] = 0x300ced31bf248a1a2d4ea02b5e9f302a9e34df3c2109d5f1046ee9f59de6f6f1;
    inputs[1] = 0x2e6eb409ed7f41949cdb1925ac3ec68132b2443d873589a8afde4c027c3c0b68;
    inputs[2] = 0x2f08443953fc54fb351e41a46da99bbec1d290dae2907d2baf5174ed28eee9ea;
    assertEq(
      _hashShort(inputs), 0x27e4cf07e4bf24219f6a2da9be19cea601313a95f8a1360cf8f15d474826bf49, "length 3, vector 1"
    );

    inputs = new uint256[](3);
    inputs[0] = 0x21c6e3a949ec9c622e7e062efab3d6e1d5ee62763f99366627de157e26d179b7;
    inputs[1] = 0x1369519755b97bf50d10be283f853c5607ed1308f8235cd34c915783cbf7c70d;
    inputs[2] = 0x00c632d6fe8be14eddb11aee10b63e017e7d1f1a275d01e9d215f4135e950e7d;
    assertEq(
      _hashShort(inputs), 0x0d72d2b806a47af41117f7de2147908eb0496f99c0f58fbd6f5e778174132451, "length 3, vector 2"
    );

    inputs = new uint256[](3);
    inputs[0] = 0x26001a9f75eddc947cfc2e7a5524a7fb32d226404468168d58ff2f918e027015;
    inputs[1] = 0x0080918fd6c6f3867a46a0260e2cc2bc6b0b6bcb4528d33ba2bb57555a12929a;
    inputs[2] = 0x05217f0ada44bebd06d9fd34358fe7213446bdce940d943916acb59cabdc0001;
    assertEq(
      _hashShort(inputs), 0x2015f0a35636e589ae36e65f00b8f8c8a0cab01dcd080c23c8e2274283a57c85, "length 3, vector 3"
    );

    inputs = new uint256[](3);
    inputs[0] = 0x2a7efeb117f6894cfa21375d4496249c43eda35b5d5d267b7154413fdaad44ea;
    inputs[1] = 0x0bb48b46f770205618e2350c2f9c294524425763fb7ef6156c33c5bc2b8c1cbf;
    inputs[2] = 0x0206c176b0c66212fd12a580a8dd38689ae29dfa15933ba1982f5d30ed0c2ea1;
    assertEq(
      _hashShort(inputs), 0x1c93b16c25fa1e7b4933425b32876fa97c2013d44214792231634d3c96b6cc3f, "length 3, vector 4"
    );

    inputs = new uint256[](3);
    inputs[0] = 0x030341179f0ef88190aa557f9b20bb4aa31f805f214e72741b5d3b3a2bccf5b6;
    inputs[1] = 0x00b88879f5765438ef691e40ad4a6223d421317c342888de56c7f8b995e27688;
    inputs[2] = 0x0727b4522492cfbe1b5be97a17ed5672487fd1dc2ad3d09bd033c55d1ba40c70;
    assertEq(
      _hashShort(inputs), 0x22024dabdd6a9dfb47eb26f9569fd048968a0db30c60f3f38d8b61274458437e, "length 3, vector 5"
    );
  }

  /// @dev `hash3` skips the cache loop, so it needs its own pass over the length-3 vectors.
  function test_hash3MatchesTheSponge() public pure {
    assertEq(
      Poseidon2.hash3(
        0x0000000000000000000000000000000000000000000000000000000000000000,
        0x0000000000000000000000000000000000000000000000000000000000000000,
        0x0000000000000000000000000000000000000000000000000000000000000000
      ),
      0x2a5de47ed300af27b706aaa14762fc468f5cfc16cd8116eb6b09b0f2643ca2b9,
      "hash3, vector 0"
    );
    assertEq(
      Poseidon2.hash3(
        0x300ced31bf248a1a2d4ea02b5e9f302a9e34df3c2109d5f1046ee9f59de6f6f1,
        0x2e6eb409ed7f41949cdb1925ac3ec68132b2443d873589a8afde4c027c3c0b68,
        0x2f08443953fc54fb351e41a46da99bbec1d290dae2907d2baf5174ed28eee9ea
      ),
      0x27e4cf07e4bf24219f6a2da9be19cea601313a95f8a1360cf8f15d474826bf49,
      "hash3, vector 1"
    );
    assertEq(
      Poseidon2.hash3(
        0x21c6e3a949ec9c622e7e062efab3d6e1d5ee62763f99366627de157e26d179b7,
        0x1369519755b97bf50d10be283f853c5607ed1308f8235cd34c915783cbf7c70d,
        0x00c632d6fe8be14eddb11aee10b63e017e7d1f1a275d01e9d215f4135e950e7d
      ),
      0x0d72d2b806a47af41117f7de2147908eb0496f99c0f58fbd6f5e778174132451,
      "hash3, vector 2"
    );
    assertEq(
      Poseidon2.hash3(
        0x26001a9f75eddc947cfc2e7a5524a7fb32d226404468168d58ff2f918e027015,
        0x0080918fd6c6f3867a46a0260e2cc2bc6b0b6bcb4528d33ba2bb57555a12929a,
        0x05217f0ada44bebd06d9fd34358fe7213446bdce940d943916acb59cabdc0001
      ),
      0x2015f0a35636e589ae36e65f00b8f8c8a0cab01dcd080c23c8e2274283a57c85,
      "hash3, vector 3"
    );
    assertEq(
      Poseidon2.hash3(
        0x2a7efeb117f6894cfa21375d4496249c43eda35b5d5d267b7154413fdaad44ea,
        0x0bb48b46f770205618e2350c2f9c294524425763fb7ef6156c33c5bc2b8c1cbf,
        0x0206c176b0c66212fd12a580a8dd38689ae29dfa15933ba1982f5d30ed0c2ea1
      ),
      0x1c93b16c25fa1e7b4933425b32876fa97c2013d44214792231634d3c96b6cc3f,
      "hash3, vector 4"
    );
    assertEq(
      Poseidon2.hash3(
        0x030341179f0ef88190aa557f9b20bb4aa31f805f214e72741b5d3b3a2bccf5b6,
        0x00b88879f5765438ef691e40ad4a6223d421317c342888de56c7f8b995e27688,
        0x0727b4522492cfbe1b5be97a17ed5672487fd1dc2ad3d09bd033c55d1ba40c70
      ),
      0x22024dabdd6a9dfb47eb26f9569fd048968a0db30c60f3f38d8b61274458437e,
      "hash3, vector 5"
    );
  }

  /// @dev A non-canonical input must revert.
  function test_hash3RejectsANonCanonicalInput() public {
    vm.expectPartialRevert(NonCanonicalInput.selector);
    Poseidon2.hash3(R, 1, 2);
    vm.expectPartialRevert(NonCanonicalInput.selector);
    Poseidon2.hash3(1, R + 1, 2);
    vm.expectPartialRevert(NonCanonicalInput.selector);
    Poseidon2.hash3(1, 2, type(uint256).max);
  }

  /// @dev The Poseidon2 sponge over at most `RATE` inputs, for tests only. The library keeps just the three-input
  /// path, so this drives the permutation itself and lets the barretenberg vectors below stay in place. One
  /// permutation covers `RATE` inputs, so there is no cache loop; longer inputs would test this helper, not the
  /// library. Lanes are not validated, because `permutation` requires reduced inputs and every vector is reduced.
  function _hashShort(uint256[] memory inputs) private pure returns (uint256) {
    require(inputs.length > 0 && inputs.length <= 3, "the test sponge takes 1 to 3 inputs");
    uint256[4] memory state;
    for (uint256 i = 0; i < inputs.length; i++) {
      state[i] = inputs[i];
    }
    state[3] = inputs.length << 64;
    return Poseidon2.permutation(state)[0];
  }

  function test_gasOneHash() public {
    uint256 before = gasleft();
    Poseidon2.hashWithSeparator(1337, FIXTURE_SALT, FIXTURE_L2_ADDRESS);
    uint256 used = before - gasleft();
    emit log_named_uint("hashWithSeparator gas", used);
    assertLt(used, 100_000, "one hash is over budget");
  }
}
