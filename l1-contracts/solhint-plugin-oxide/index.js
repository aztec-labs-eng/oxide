const { parse } = require("@solidity-parser/parser");

// Comments a tool reads: forge and solhint. The license header before `pragma` is always allowed.
const ALLOWED = /^(forge-lint:|forge-config:|solhint-)/;

class NoComments {
  constructor(reporter, config, inputSrc) {
    this.ruleId = "no-comments";
    this.reporter = reporter;
    this.inputSrc = inputSrc;
  }

  SourceUnit() {
    const ast = parse(this.inputSrc, { comments: true, loc: true });
    const pragma = ast.children.find((child) => child.type === "PragmaDirective");
    const headerEnd = pragma ? pragma.loc.start.line : 0;
    for (const comment of ast.comments) {
      if (comment.loc.end.line < headerEnd) continue;
      const text = comment.value.replace(/^[/*\s]+/, "");
      if (!ALLOWED.test(text)) {
        this.reporter.error(comment, this.ruleId, "Comments are not allowed");
      }
    }
  }
}

const path = require("node:path");

// The l1-contracts package root: this plugin lives in l1-contracts/solhint-plugin-oxide/. File names
// arrive relative to solhint's working directory or absolute, and a fixture may use Windows separators.
const PACKAGE_ROOT = path.resolve(__dirname, "..");

function packageRelative(fileName) {
  const normalized = (fileName || "").replace(/\\/g, "/");
  return path.relative(PACKAGE_ROOT, path.resolve(normalized)).replace(/\\/g, "/");
}

// The name of the method a call expression invokes on some receiver, or null for a plain call.
// The check is syntactic: it does not resolve the receiver's type, so `cheats.setEnv(...)` and
// `Vm(addr).setEnv(...)` are caught, and so would be an unrelated method that reuses one of the
// reserved cheatcode names.
function calledMethod(node) {
  const callee = node.expression;
  if (!callee || callee.type !== "MemberAccess") return null;
  return callee.memberName;
}

// Forge runs test contracts and their test functions in parallel, and `vm.setEnv` writes the one
// process environment they all share. A test that needs script inputs drives a FakeEnv harness.
class NoSetEnv {
  constructor(reporter) {
    this.ruleId = "no-set-env";
    this.reporter = reporter;
  }

  FunctionCall(node) {
    if (calledMethod(node) === "setEnv") {
      this.reporter.error(
        node,
        this.ruleId,
        "setEnv writes the process environment shared by parallel forge tests; use a FakeEnv harness",
      );
    }
  }
}

// Every environment read in a deploy script goes through the overridable helpers of OxideScript, so
// a test harness can substitute values without touching the process environment. Tests read the
// ambient environment freely (they never write it, see NoSetEnv).
const ENV_READ = /^env[A-Z]/;
const ENV_BASE = "script/OxideScript.sol";

class EnvReadsInOxideScript {
  constructor(reporter, config, inputSrc, fileName) {
    this.ruleId = "env-reads-in-oxide-script";
    this.reporter = reporter;
    const relative = packageRelative(fileName);
    this.exempt = relative === ENV_BASE || relative.startsWith("test/");
  }

  FunctionCall(node) {
    if (this.exempt) return;
    const member = calledMethod(node);
    if (member && ENV_READ.test(member)) {
      this.reporter.error(
        node,
        this.ruleId,
        `${member} outside OxideScript.sol; read the environment through the OxideScript _env helpers`,
      );
    }
  }
}

module.exports = [NoComments, NoSetEnv, EnvReadsInOxideScript];
