// Local mirror of `@aztec/foundation/testing/files::updateInlineTestData`. Foundation's helper finds the repo root by
// walking a fixed 5 directories up, which lands one level short here because foundation is a hoisted dependency. This
// copy walks up looking for `.git` instead.
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

function findRepoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, '.git'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  throw new Error('could not find repo root (no .git in any ancestor)');
}

function isGenerateTestDataEnabled(): boolean {
  return process.env['OXIDE_GENERATE_TEST_DATA'] === '1';
}

/**
 * Rewrites the value assigned to `itemName` in the target file, for both `let` and `pub global` declarations.
 *
 * @remarks No-op unless `OXIDE_GENERATE_TEST_DATA=1` is set.
 */
export function updateInlineTestData(targetFileFromRepoRoot: string, itemName: string, value: string): void {
  if (!isGenerateTestDataEnabled()) {
    return;
  }
  const targetFile = join(findRepoRoot(), targetFileFromRepoRoot);
  const contents = readFileSync(targetFile, 'utf8');
  const regex = new RegExp(`(let|pub\\s+global)\\s+${itemName}(\\s*:\\s*[^=]+)?\\s*=\\s*([\\s\\S]*?);`, 'g');
  if (!regex.exec(contents)) {
    throw new Error(`Test data marker for ${itemName} not found in ${targetFile}`);
  }
  const updated = contents.replace(regex, (_, decl, ty) => `${decl} ${itemName}${(ty || '').trimEnd()} = ${value};`);
  writeFileSync(targetFile, updated);
}
