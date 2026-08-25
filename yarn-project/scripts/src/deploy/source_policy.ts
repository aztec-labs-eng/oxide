import { computeBuildDigest } from '@oxide/deploy-lib/build_digest.js';

export const DEPLOY_SOURCE_COMMIT_ENV = 'OXIDE_DEPLOY_SOURCE_COMMIT';

export function requireCleanDeploymentStart(repoRoot: string): { commit: string; digest: string; dirty: false } {
  const current = computeBuildDigest(repoRoot);
  if (current.dirty) {
    throw new Error(
      `deployment must start from a clean tree (${current.digest}); commit or stash tracked and unignored changes first.`,
    );
  }
  return { ...current, dirty: false };
}

export function requirePinnedDeploymentSource(
  repoRoot: string,
  pinnedCommit: string,
): { commit: string; digest: string; dirty: false } {
  const current = computeBuildDigest(repoRoot);
  if (current.dirty) {
    throw new Error(
      `the tree changed after deployment started at ${pinnedCommit} (${current.digest}); ` +
        'deployment nodes must preserve the pinned source tree.',
    );
  }
  if (current.commit !== pinnedCommit) {
    throw new Error(
      `deployment started at ${pinnedCommit}, but the checkout is now ${current.commit}; ` +
        'restart the deployment from the new commit.',
    );
  }
  return { ...current, dirty: false };
}

export function requireRemoteBuildSource(
  repoRoot: string,
  pinnedCommit?: string,
): { commit: string; digest: string; dirty: false } {
  if (pinnedCommit) {
    return requirePinnedDeploymentSource(repoRoot, pinnedCommit);
  }
  const current = computeBuildDigest(repoRoot);
  if (current.dirty) {
    throw new Error(
      `the tree is dirty (${current.digest}); a remote build checks out a pushed commit, so commit and push first.`,
    );
  }
  return { ...current, dirty: false };
}
