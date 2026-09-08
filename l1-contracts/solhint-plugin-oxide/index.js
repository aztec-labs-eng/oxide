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

module.exports = [NoComments];
