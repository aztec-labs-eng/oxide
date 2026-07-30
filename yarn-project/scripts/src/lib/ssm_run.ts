import {
  DescribeInstanceInformationCommand,
  GetCommandInvocationCommand,
  SSMClient,
  SendCommandCommand,
  waitUntilCommandExecuted,
} from '@aws-sdk/client-ssm';
import path from 'node:path';

/**
 * Running shell on a deploy host over SSM Run Command. The host-side half of a step is a checked-in
 * script rather than inline shell, so a bundle (the script plus whatever files it reads) is shipped
 * into a temp dir on the host and executed there.
 */

const SHELL_DOCUMENT = 'AWS-RunShellScript';

/** A bundle materialised into one temp dir on the host, then executed. */
export interface HostScript {
  /** Files to write, keyed by path relative to the work dir. Contents are shipped verbatim. */
  files: Readonly<Record<string, string>>;
  /** Which of `files` to run with bash. */
  entrypoint: string;
  /** Literal env values the entrypoint sees. */
  env?: Readonly<Record<string, string>>;
  /** Env values that name a path inside the bundle; resolved against the host's work dir. */
  workDirPaths?: Readonly<Record<string, string>>;
}

export interface RunHostScriptOpts {
  /** Shown in the SSM console's command history. */
  comment?: string;
  /** Caps both SSM-side execution and the local wait. */
  timeoutSeconds?: number;
}

/** Reject what would break out of the single-quoted assignments `buildWrapper` emits. */
function assertShellSafe(kind: string, name: string, value: string): void {
  if (value.includes("'")) {
    throw new Error(`${kind} '${name}' contains a single quote, which the SSM wrapper cannot quote: ${value}`);
  }
}

function assertRelativePath(name: string): void {
  const normalized = path.posix.normalize(name);
  if (path.posix.isAbsolute(name) || normalized.startsWith('..') || normalized !== name) {
    throw new Error(`bundle path must be a normalized relative path, got '${name}'.`);
  }
  assertShellSafe('bundle path', name, name);
}

/**
 * The shell SSM runs. base64 keeps every payload a single shell-safe token, so the host decodes back
 * to the exact source bytes regardless of what the files contain.
 */
export function buildWrapper(script: HostScript): string {
  if (!(script.entrypoint in script.files)) {
    throw new Error(`entrypoint '${script.entrypoint}' is not one of the bundle's files.`);
  }
  for (const name of Object.keys(script.files)) {
    assertRelativePath(name);
  }

  const dirs = [
    ...new Set(
      Object.keys(script.files)
        .map(p => path.posix.dirname(p))
        .filter(d => d !== '.'),
    ),
  ].sort();

  const lines = ['set -euo pipefail', 'WORK="$(mktemp -d)"', `trap 'rm -rf "$WORK"' EXIT`];
  for (const dir of dirs) {
    lines.push(`mkdir -p "$WORK/${dir}"`);
  }
  for (const [name, contents] of Object.entries(script.files)) {
    const b64 = Buffer.from(contents, 'utf8').toString('base64');
    lines.push(`printf '%s' '${b64}' | base64 -d > "$WORK/${name}"`);
  }
  lines.push(`chmod +x "$WORK/${script.entrypoint}"`);

  const assignments: string[] = [];
  for (const [name, value] of Object.entries(script.env ?? {})) {
    assertShellSafe('env value', name, value);
    assignments.push(`${name}='${value}'`);
  }
  for (const [name, relative] of Object.entries(script.workDirPaths ?? {})) {
    assertRelativePath(relative);
    assignments.push(`${name}="$WORK/${relative}"`);
  }
  lines.push([...assignments, 'bash', `"$WORK/${script.entrypoint}"`].join(' '));

  return `${lines.join('\n')}\n`;
}

/** Ship a bundle to a host, run it, and return its stdout. Throws with the host's stderr on failure. */
export async function runHostScript(
  ssm: SSMClient,
  instanceId: string,
  script: HostScript,
  opts: RunHostScriptOpts = {},
): Promise<string> {
  const timeoutSeconds = opts.timeoutSeconds ?? 1800;
  const sent = await ssm.send(
    new SendCommandCommand({
      DocumentName: SHELL_DOCUMENT,
      InstanceIds: [instanceId],
      Comment: opts.comment,
      TimeoutSeconds: timeoutSeconds,
      CloudWatchOutputConfig: { CloudWatchOutputEnabled: true },
      Parameters: { commands: [buildWrapper(script)] },
    }),
  );
  const commandId = sent.Command?.CommandId;
  if (!commandId) {
    throw new Error(`SSM send-command to ${instanceId} returned no command id.`);
  }
  console.log(`  SSM command-id: ${commandId}`);

  const target = { CommandId: commandId, InstanceId: instanceId };
  let failure: unknown;
  try {
    await waitUntilCommandExecuted({ client: ssm, maxWaitTime: timeoutSeconds, minDelay: 10 }, target);
  } catch (err) {
    failure = err;
  }
  const invocation = await ssm.send(new GetCommandInvocationCommand(target));
  if (failure || invocation.Status !== 'Success') {
    console.error(invocation.StandardErrorContent ?? '(no stderr captured)');
    throw new Error(`SSM command ${commandId} on ${instanceId} ended as ${invocation.Status ?? 'unknown'}.`);
  }
  return invocation.StandardOutputContent ?? '';
}

/**
 * The payload a host script hands back, tagged so it survives the operational chatter SSM captures
 * alongside it. SSM truncates StandardOutputContent to the first 24 KB, so host scripts route
 * diagnostics to stderr and write only this line to stdout.
 */
export function readSentinel(stdout: string, marker: string): string {
  const line = stdout.split('\n').find(l => l.startsWith(marker));
  if (!line) {
    throw new Error(`no ${marker} line in host output.`);
  }
  return line.slice(marker.length);
}

/** True once the SSM agent on an instance is reachable. */
export async function isSsmOnline(ssm: SSMClient, instanceId: string): Promise<boolean> {
  const res = await ssm.send(
    new DescribeInstanceInformationCommand({ Filters: [{ Key: 'InstanceIds', Values: [instanceId] }] }),
  );
  return res.InstanceInformationList?.[0]?.PingStatus === 'Online';
}
