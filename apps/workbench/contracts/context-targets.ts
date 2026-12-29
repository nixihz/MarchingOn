import { integer, s, type Infer } from './codec.ts';

const targetSchema = s.object({
  id: s.string, name: s.string, scope: s.array(s.string), available: s.boolean, error: s.nullable(s.string),
});

export const contextTargetOptionsSchema = s.object({
  taskId: s.string, taskVersion: integer(1), targets: s.array(targetSchema),
  readiness: s.union(
    s.object({ kind: s.literal('inherited'), targetId: s.string }),
    s.object({ kind: s.literal('select'), code: s.literal('context_target_required'), message: s.string }),
    s.object({ kind: s.literal('blocked'), code: s.string, message: s.string }),
  ),
});

export type ContextTargetOptions = Infer<typeof contextTargetOptionsSchema>;
