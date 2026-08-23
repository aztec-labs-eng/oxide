export type ChildApproval = 'yes' | 'none';

export function childArgs(command: string, approval: ChildApproval): string[] {
  return [...command.split(' ').slice(1), ...(approval === 'yes' ? ['--yes'] : [])];
}
