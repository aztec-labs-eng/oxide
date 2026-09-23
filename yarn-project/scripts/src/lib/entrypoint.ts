import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * True when `metaUrl` (a module's `import.meta.url`) is the process entry point — i.e. the module was
 * run directly (`node foo.js`), not imported by another module. Lets a script stay runnable
 * standalone (the `yarn deploy:*` / `yarn ops:*` local flows) while also exporting its run function
 * for another module to call in-process without triggering a second execution on import.
 *
 * `process.argv[1]` is the path as invoked, while `import.meta.url` is realpath-resolved by Node, so a
 * direct string compare returns false when the script is reached through a symlink (e.g. a worktree
 * symlinked into another directory). That would silently skip `main()` and exit 0. Fall back to a
 * realpath compare so both sides resolve to the same file and the entry point is still detected.
 */
export function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  const modulePath = fileURLToPath(metaUrl);
  if (entry === modulePath) {
    return true;
  }
  try {
    return realpathSync(entry) === realpathSync(modulePath);
  } catch {
    return false;
  }
}

/** Run `fn` only when `metaUrl`'s module is the process entry point, with the standard error tail. */
export function runAsScript(metaUrl: string, fn: () => Promise<unknown>): void {
  if (!isMainModule(metaUrl)) {
    return;
  }
  // Fail hard on a detached rejection too. Some deps (the aztec.js wallet) surface a tx-submission
  // failure on a background promise rather than the awaited one; without this the deploy would log
  // the error, drain the event loop, and exit 0 — a failed deploy masquerading as success.
  process.on('unhandledRejection', (reason: unknown) => {
    console.error('Unhandled rejection:', reason);
    process.exit(1);
  });
  fn().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
