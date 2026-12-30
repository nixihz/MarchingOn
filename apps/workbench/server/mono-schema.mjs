import * as z from 'zod';

const id = z.string().regex(/^[\w-]{1,128}$/);
const text = z.string().trim().min(1).max(2000);
const texts = z.array(text).max(64);
export const entry = z.union([
  z.strictObject({ id, summary: text, scope: text, sourceId: id }),
  z.strictObject({ id, summary: text, scope: text, content: z.string().trim().min(1).max(65536) }),
]);
const step = z.strictObject({
  id, instruction: text, entries: z.array(id).default([]), dependsOn: z.array(id).default([]),
  capabilities: texts.default([]), decisions: texts.default([]), outputs: texts.min(1),
  branches: z.array(z.strictObject({ when: text, next: id })).default([]),
});
export const workflow = z.strictObject({
  id, title: text, appliesTo: text, keywords: texts.min(1), inputs: texts, templateId: z.uuid().optional(),
  instructions: text.optional(), outputFormat: text.optional(), notes: text.optional(),
  steps: z.array(step).min(1).max(100), completion: text,
});
