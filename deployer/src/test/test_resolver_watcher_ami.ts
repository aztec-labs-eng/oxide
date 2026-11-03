import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { root } from '../lib/commands.js';

test('the resolver watcher runs a pinned Amazon Linux 2023 release, not the latest one', () => {
  const watcher = readFileSync(path.join(root, 'infra/resolver/runtime/watcher.tf'), 'utf8');
  assert.doesNotMatch(watcher, /ami-amazon-linux-latest/);
  assert.match(watcher, /ami\s*=\s*data\.aws_ami\.watcher\.id/);
  const lookup = /data "aws_ami" "watcher" \{([\s\S]*?)\n\}/.exec(watcher)?.[1] ?? '';
  assert.doesNotMatch(lookup, /most_recent/);
  assert.match(lookup, /values\s*=\s*\["al2023-ami-2023\.[0-9]+\.[0-9]{8}\.[0-9]+-kernel-[0-9.]+-x86_64"\]/);
});
