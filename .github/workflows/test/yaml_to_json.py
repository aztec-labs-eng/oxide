#!/usr/bin/env python3
"""Workflow-YAML → JSON converter for bats tests.

GitHub Actions uses `on:` as the trigger key. Under YAML 1.1 (what PyYAML's
SafeLoader implements) the bareword `on` resolves to True, so the parsed
document has the literal Python boolean True as a key — unreachable from jq.

This helper quotes the leading `on:` so PyYAML treats it as a string, then
dumps JSON to stdout for downstream jq assertions.
"""
import json
import re
import sys

import yaml


def main() -> None:
    if len(sys.argv) != 2:
        sys.stderr.write("usage: yaml_to_json.py <workflow.yml>\n")
        sys.exit(64)
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        content = fh.read()
    content = re.sub(r"^on:", "'on':", content, count=1, flags=re.MULTILINE)
    print(json.dumps(yaml.safe_load(content)))


if __name__ == "__main__":
    main()
