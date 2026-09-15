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

// `vm.<member>(...)` calls: the cheatcode member name, or null for any other call expression.
function vmCheatcode(node) {
  const callee = node.expression;
  if (!callee || callee.type !== "MemberAccess") return null;
  if (!callee.expression || callee.expression.type !== "Identifier" || callee.expression.name !== "vm") return null;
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
    if (vmCheatcode(node) === "setEnv") {
      this.reporter.error(
        node,
        this.ruleId,
        "vm.setEnv writes the process environment shared by parallel forge tests; use a FakeEnv harness",
      );
    }
  }
}

// Every environment read in a deploy script goes through the overridable helpers of OxideScript, so
// a test harness can substitute values without touching the process environment. Tests read the
// ambient environment freely (they never write it, see NoSetEnv).
const ENV_READ = /^env[A-Z]/;
const ENV_BASE = /(^|\/)script\/OxideScript\.sol$/;
const TEST_DIR = /(^|\/)test\//;

class EnvReadsInOxideScript {
  constructor(reporter, config, inputSrc, fileName) {
    this.ruleId = "env-reads-in-oxide-script";
    this.reporter = reporter;
    const normalized = (fileName || "").replace(/\\/g, "/");
    this.exempt = ENV_BASE.test(normalized) || TEST_DIR.test(normalized);
  }

  FunctionCall(node) {
    if (this.exempt) return;
    const member = vmCheatcode(node);
    if (member && ENV_READ.test(member)) {
      this.reporter.error(
        node,
        this.ruleId,
        `vm.${member} outside OxideScript.sol; read the environment through the OxideScript _env helpers`,
      );
    }
  }
}

module.exports = [NoComments, NoSetEnv, EnvReadsInOxideScript];
