import { describe, expect, test } from '@jest/globals';

import { versionPlanBlocks } from './cloud_resources.js';

describe('versionPlanBlocks', () => {
  test('allows in-place updates and creates', () => {
    expect(
      versionPlanBlocks([
        { address: 'aws_lambda_function.registrar', actions: ['update'] },
        { address: 'aws_ecs_service.router', actions: ['update'] },
        { address: 'aws_cloudwatch_metric_alarm.fee_juice_low', actions: ['create'] },
      ]),
    ).toBe(false);
  });

  test.each([[['delete', 'create']], [['create', 'delete']]])(
    'allows a replace of the router task definition (%j)',
    actions => {
      expect(versionPlanBlocks([{ address: 'aws_ecs_task_definition.router', actions }])).toBe(false);
    },
  );

  test('blocks a plain delete of the router task definition', () => {
    expect(versionPlanBlocks([{ address: 'aws_ecs_task_definition.router', actions: ['delete'] }])).toBe(true);
  });

  test.each(['aws_autoscaling_group.fleet', 'aws_lb.fleet', 'aws_lambda_function.registrar'])(
    'blocks a replace of %s',
    address => {
      expect(versionPlanBlocks([{ address, actions: ['delete', 'create'] }])).toBe(true);
    },
  );

  test('blocks a plan that mixes the allowed replace with another delete', () => {
    expect(
      versionPlanBlocks([
        { address: 'aws_ecs_task_definition.router', actions: ['delete', 'create'] },
        { address: 'aws_lb_target_group.fleet', actions: ['delete'] },
      ]),
    ).toBe(true);
  });
});
