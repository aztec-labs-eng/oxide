/** Whether a graph node's child command accepts the coordinator's approval bypass. */
export type ChildApproval = 'yes' | 'none';

/** Convert the command printed by `env plan` into dispatcher arguments, adding only supported control flags. */
export function childArgs(command: string, approval: ChildApproval): string[] {
  return [...command.split(' ').slice(1), ...(approval === 'yes' ? ['--yes'] : [])];
}
