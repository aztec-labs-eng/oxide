import {
  DeleteNetworkInterfaceCommand,
  DescribeNetworkInterfacesCommand,
  type EC2Client,
  type NetworkInterface,
} from '@aws-sdk/client-ec2';

export interface ReclaimOptions {
  securityGroupId: string;
  functionName: string;
  timeoutMs?: number;
  pollMs?: number;
  log?: (message: string) => void;
}

const DEFAULT_TIMEOUT_MS = 20 * 60_000;
const DEFAULT_POLL_MS = 15_000;

/**
 * Wait for Lambda to release the VPC interfaces of a deleted function, then delete whatever it detached but did not
 * remove. Lambda deletes those interfaces asynchronously, so the function's security group can stay in use for minutes
 * after Terraform has removed the function, and the security group's own destroy fails until they are gone.
 *
 * Only an interface that Lambda created for this function, on this security group, and that is now attached to nothing
 * is deleted. Anything else that holds the group is reported and left alone.
 */
export async function reclaimLambdaEnis(ec2: EC2Client, opts: ReclaimOptions): Promise<string[]> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const log = opts.log ?? ((message: string) => console.error(message));
  const deadline = Date.now() + timeoutMs;
  const deleted: string[] = [];
  let reported = '';

  for (;;) {
    const held = await describeGroupInterfaces(ec2, opts.securityGroupId);
    if (held.length === 0) {
      log(`Security group ${opts.securityGroupId} holds no network interfaces.`);
      return deleted;
    }

    const mine = held.filter(eni => belongsToFunction(eni, opts.functionName));
    const foreign = held.filter(eni => !belongsToFunction(eni, opts.functionName));
    if (mine.length === 0) {
      throw new Error(
        `security group ${opts.securityGroupId} is still held by ${describeForeign(foreign)}, which ` +
          `'${opts.functionName}' does not own. Nothing was deleted — identify the owner before destroying the ` +
          'resolver network.',
      );
    }

    const summary = summarise(mine, foreign);
    if (summary !== reported) {
      log(`Waiting for Lambda to release '${opts.functionName}' interfaces on ${opts.securityGroupId}: ${summary}`);
      reported = summary;
    }

    let progressed = false;
    for (const eni of mine.filter(e => e.Status === 'available')) {
      const id = eni.NetworkInterfaceId!;
      const outcome = await deleteInterface(ec2, id);
      if (outcome === 'deleted') {
        deleted.push(id);
        log(`Deleted released interface ${id}.`);
      }
      progressed ||= outcome !== 'in-use';
    }
    if (progressed) {
      continue;
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Lambda did not release ${mine.length} interface(s) of '${opts.functionName}' within ` +
          `${Math.round(timeoutMs / 60_000)}m: ${mine.map(e => e.NetworkInterfaceId).join(', ')}. They still hold ` +
          `${opts.securityGroupId}, so the resolver network destroy would fail.`,
      );
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
}

async function describeGroupInterfaces(ec2: EC2Client, securityGroupId: string): Promise<NetworkInterface[]> {
  const found: NetworkInterface[] = [];
  let token: string | undefined;
  do {
    const page = await ec2.send(
      new DescribeNetworkInterfacesCommand({
        Filters: [{ Name: 'group-id', Values: [securityGroupId] }],
        NextToken: token,
      }),
    );
    for (const eni of page.NetworkInterfaces ?? []) {
      if (eni.NetworkInterfaceId) {
        found.push(eni);
      }
    }
    token = page.NextToken;
  } while (token);
  return found;
}

/**
 * Lambda names each managed interface after its function. Attached Hyperplane ENIs normally report the `lambda`
 * interface type, but AWS can reclassify one as a generic `interface` while asynchronously releasing it after function
 * deletion. Accept both representations only when the canonical Lambda description names this exact function. The
 * caller has already scoped the query to the dedicated gateway security group, and deletion remains limited to an
 * interface whose status is `available`.
 */
function belongsToFunction(eni: NetworkInterface, functionName: string): boolean {
  const description = eni.Description ?? '';
  const expected = `AWS Lambda VPC ENI-${functionName}`;
  const namesFunction = description === expected || description.startsWith(`${expected}-`);
  return (eni.InterfaceType === 'lambda' || eni.InterfaceType === 'interface') && namesFunction;
}

async function deleteInterface(ec2: EC2Client, id: string): Promise<'deleted' | 'gone' | 'in-use'> {
  try {
    await ec2.send(new DeleteNetworkInterfaceCommand({ NetworkInterfaceId: id }));
    return 'deleted';
  } catch (err: unknown) {
    const name = (err as { name?: string }).name ?? '';
    if (name === 'InvalidNetworkInterfaceID.NotFound') {
      return 'gone';
    }
    // AWS reports a still-attached interface as available for a short window after detaching it.
    if (name === 'InvalidParameterValue' || name === 'InvalidNetworkInterface.InUse') {
      return 'in-use';
    }
    throw err;
  }
}

function summarise(mine: readonly NetworkInterface[], foreign: readonly NetworkInterface[]): string {
  const counts = new Map<string, number>();
  for (const eni of mine) {
    const status = eni.Status ?? 'unknown';
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const parts = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([status, n]) => `${n} ${status}`);
  return parts.join(', ') + (foreign.length > 0 ? `, ${foreign.length} owned by something else` : '');
}

function describeForeign(foreign: readonly NetworkInterface[]): string {
  return foreign.map(eni => `${eni.NetworkInterfaceId} (${eni.Description || 'no description'})`).join(', ');
}
