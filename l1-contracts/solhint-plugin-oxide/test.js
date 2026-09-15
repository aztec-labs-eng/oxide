// Self-test for the oxide solhint rules. Each case lints one small source under a file name and
// asserts exactly which rules fire. Run from l1-contracts/: `node solhint-plugin-oxide/test.js`.
const assert = require("node:assert/strict");
const { processStr } = require("solhint");

const path = require("node:path");

const config = require("../.solhint.json");
const ROOT = path.resolve(__dirname, "..");

const HEADER = "// SPDX-License-Identifier: Apache-2.0\npragma solidity >=0.8.27;\n";

function lint(fileName, body) {
  return processStr(HEADER + body, config, fileName)
    .reports.map((report) => report.ruleId)
    .sort();
}

const cases = [
  {
    name: "a test that writes the environment",
    file: "test/script/DeployFoo.t.sol",
    body: `import {Test} from "forge-std/Test.sol";
contract DeployFooTest is Test {
  function setUp() public {
    vm.setEnv("OXIDE_OWNER", vm.toString(address(0xA11CE)));
  }
}`,
    expect: ["oxide/no-set-env"],
  },
  {
    name: "a script that writes the environment",
    file: "script/DeployFoo.s.sol",
    body: `import {OxideScript} from "./OxideScript.sol";
contract DeployFoo is OxideScript {
  function run() external {
    vm.setEnv("OXIDE_OWNER", "");
  }
}`,
    expect: ["oxide/no-set-env"],
  },
  {
    name: "a script that reads the environment directly",
    file: "script/DeployFoo.s.sol",
    body: `import {Script} from "forge-std/Script.sol";
contract DeployFoo is Script {
  function run() external view returns (address owner, address portal) {
    owner = vm.envOr("OXIDE_OWNER", msg.sender);
    portal = vm.envAddress("OXIDE_PORTAL");
  }
}`,
    expect: ["oxide/env-reads-in-oxide-script", "oxide/env-reads-in-oxide-script"],
  },
  {
    name: "a script that reads the environment through the helpers",
    file: "script/DeployFoo.s.sol",
    body: `import {OxideScript} from "./OxideScript.sol";
contract DeployFoo is OxideScript {
  function run() external view returns (address owner, address portal) {
    owner = _envOr("OXIDE_OWNER", msg.sender);
    portal = _envAddress("OXIDE_PORTAL");
  }
}`,
    expect: [],
  },
  {
    name: "the helper base itself",
    file: "script/OxideScript.sol",
    body: `import {Script} from "forge-std/Script.sol";
abstract contract OxideScript is Script {
  function _envAddress(string memory _name) internal view virtual returns (address) {
    return vm.envAddress(_name);
  }
}`,
    expect: [],
  },
  {
    name: "a test that reads the ambient environment",
    file: "test/core/Foo.t.sol",
    body: `import {Test} from "forge-std/Test.sol";
contract FooTest is Test {
  function test_gasGuard() public view {
    if (!vm.envOr("FORGE_COVERAGE", false)) {}
  }
}`,
    expect: [],
  },
  {
    name: "a test that sets script inputs on a FakeEnv harness",
    file: "test/script/DeployFoo.t.sol",
    body: `import {Test} from "forge-std/Test.sol";
import {FakeEnv} from "../helpers/FakeEnv.sol";
contract FooHarness is FakeEnv {}
contract DeployFooTest is Test {
  function test_run() public {
    FooHarness harness = new FooHarness();
    harness.withEnv("OXIDE_OWNER", vm.toString(address(0xA11CE)));
    harness.withoutEnv("OXIDE_OWNER");
  }
}`,
    expect: [],
  },
  {
    name: "setEnv through an aliased cheatcode receiver",
    file: "test/script/DeployFoo.t.sol",
    body: `import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
contract DeployFooTest is Test {
  Vm internal cheats = vm;
  function setUp() public {
    cheats.setEnv("OXIDE_OWNER", "");
    Vm(address(vm)).setEnv("OXIDE_OWNER", "");
  }
}`,
    expect: ["oxide/no-set-env", "oxide/no-set-env"],
  },
  {
    name: "an environment read through an aliased receiver in a script",
    file: "script/DeployFoo.s.sol",
    body: `import {Script} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
contract DeployFoo is Script {
  VmSafe internal vmSafe = vm;
  function run() external view returns (uint256) {
    return vmSafe.envUint("OXIDE_ROLLUP_VERSION");
  }
}`,
    expect: ["oxide/env-reads-in-oxide-script"],
  },
  {
    name: "a script given by absolute path",
    file: path.join(ROOT, "script/DeployFoo.s.sol"),
    body: `import {Script} from "forge-std/Script.sol";
contract DeployFoo is Script {
  function run() external view returns (address) {
    return vm.envAddress("OXIDE_PORTAL");
  }
}`,
    expect: ["oxide/env-reads-in-oxide-script"],
  },
  {
    name: "a script given with Windows separators",
    file: "script\\DeployFoo.s.sol",
    body: `import {Script} from "forge-std/Script.sol";
contract DeployFoo is Script {
  function run() external view returns (address) {
    return vm.envAddress("OXIDE_PORTAL");
  }
}`,
    expect: ["oxide/env-reads-in-oxide-script"],
  },
  {
    name: "a test given by absolute path",
    file: path.join(ROOT, "test/core/Foo.t.sol"),
    body: `import {Test} from "forge-std/Test.sol";
contract FooTest is Test {
  function test_gasGuard() public view {
    if (!vm.envOr("FORGE_COVERAGE", false)) {}
  }
}`,
    expect: [],
  },
  {
    name: "a script outside the package under a directory named test",
    file: "/tmp/test/elsewhere/script/DeployFoo.s.sol",
    body: `import {Script} from "forge-std/Script.sol";
contract DeployFoo is Script {
  function run() external view returns (address) {
    return vm.envAddress("OXIDE_PORTAL");
  }
}`,
    expect: ["oxide/env-reads-in-oxide-script"],
  },
  {
    name: "cheatcodes stored as function references",
    file: "script/DeployFoo.s.sol",
    body: `import {Script} from "forge-std/Script.sol";
contract DeployFoo is Script {
  function run() external returns (uint256) {
    function(string memory, string memory) external setter = vm.setEnv;
    setter("OXIDE_OWNER", "");
    function(string memory) external view returns (uint256) reader = vm.envUint;
    return reader("OXIDE_ROLLUP_VERSION");
  }
}`,
    expect: ["oxide/env-reads-in-oxide-script", "oxide/no-set-env"],
  },
  {
    name: "a comment in the body",
    file: "src/Foo.sol",
    body: `contract Foo {
  // explains the thing
  uint256 public x;
}`,
    expect: ["oxide/no-comments"],
  },
];

let failures = 0;
for (const c of cases) {
  const got = lint(c.file, c.body);
  try {
    assert.deepEqual(got, [...c.expect].sort());
    console.log(`ok   ${c.name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${c.name} (${c.file})\n  expected ${JSON.stringify(c.expect)}\n  got      ${JSON.stringify(got)}`);
  }
}
if (failures > 0) {
  console.error(`${failures} of ${cases.length} solhint-plugin-oxide cases failed`);
  process.exit(1);
}
console.log(`${cases.length} solhint-plugin-oxide cases passed`);
