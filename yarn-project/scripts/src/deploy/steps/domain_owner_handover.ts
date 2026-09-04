export type DomainOwnerHandover = 'noop' | 'update';

export function planDomainOwnerHandover(input: {
  configured: string;
  current: string;
  hotOwnerAddress: string;
  configuredHasCode: boolean;
}): DomainOwnerHandover {
  const { configured, current, hotOwnerAddress, configuredHasCode } = input;
  if (!/^0x[0-9a-fA-F]{40}$/.test(configured)) {
    throw new Error(`domain owner '${configured}' is not a 20-byte 0x address.`);
  }
  if (/^0x0{40}$/.test(configured)) {
    throw new Error(
      'domain owner is the zero address. The registry verifies ECDSA signatures from it, so it must be an EOA.',
    );
  }
  if (configuredHasCode) {
    throw new Error(
      `domain owner ${configured} has code. The registry verifies ECDSA signatures from it (no EIP-1271), so it must be an EOA.`,
    );
  }
  if (configured.toLowerCase() === current.toLowerCase()) {
    return 'noop';
  }
  if (current.toLowerCase() === hotOwnerAddress.toLowerCase()) {
    return 'update';
  }
  throw new Error(
    `NameRegistry.domainOwner is ${current}, neither the hot signing key (${hotOwnerAddress}) nor the configured ` +
      `external owner (${configured}). Refusing to move it: set the configured owner to ${current} to keep it, or move ` +
      'it by hand.',
  );
}
