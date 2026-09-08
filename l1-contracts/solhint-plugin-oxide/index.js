const { parse } = require("@solidity-parser/parser");

// Comments a tool reads: the compiler (SPDX), forge, and solhint itself.
const ALLOWED = /^(SPDX-License-Identifier:|forge-lint:|forge-config:|solhint-)/;

class NoComments {
  constructor(reporter, config, inputSrc) {
    this.ruleId = "no-comments";
    this.reporter = reporter;
    this.inputSrc = inputSrc;
  }

  SourceUnit() {
    const { comments } = parse(this.inputSrc, { comments: true, loc: true });
    for (const comment of comments) {
      const text = comment.value.replace(/^[/*\s]+/, "");
      if (!ALLOWED.test(text)) {
        this.reporter.error(comment, this.ruleId, "Comments are not allowed");
      }
    }
  }
}

module.exports = [NoComments];
