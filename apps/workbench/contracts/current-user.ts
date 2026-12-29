import { s, type Infer } from './codec.ts';

export const currentUserSchema = s.object({ displayName: s.string, avatarUrl: s.nullable(s.string) }, true);
export type CurrentUser = Infer<typeof currentUserSchema>;
