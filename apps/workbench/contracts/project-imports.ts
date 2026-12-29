import { integer, requestIdSchema, s, text, type Infer } from './codec.ts';
import { permittedContextFile } from './context-file-policy.ts';

export const importLimits = { files: 128, fileBytes: 256 * 1024, totalBytes: 1024 * 1024, bodyBytes: 3 * 1024 * 1024, activeProjects: 32, records: 256 };
export const projectImportId = /^import-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export function importableProjectPath(path: string) {
  return path.length > 0 && path.length < 512 && !/[\\:\p{Cc}]/u.test(path)
    && !path.split('/').some(part => !part || part === '.' || part === '..' || part.trim() !== part
      || /^(?:secrets?|credentials?|private[-_]?keys?)$/i.test(part))
    && permittedContextFile(path);
}

const importPath = s.refine(s.string, importableProjectPath, '只接受允许的相对文本文件路径');
const label = (max: number) => s.refine(text(max), value => !/\p{Cc}/u.test(value), '不接受控制字符');
const project = s.object({
  id: s.refine(s.string, value => projectImportId.test(value), '应为只读项目标识'),
  name: label(100), source: label(250), digest: s.refine(s.string, value => /^[a-f0-9]{64}$/.test(value), '应为资料指纹'),
  paths: s.array(importPath, 1, importLimits.files), bytes: integer(1), createdAt: s.string,
  disabledAt: s.nullable(s.string), canDisable: s.boolean,
}, true);
export const projectImportsSchema = s.object({ projects: s.array(project, 0, importLimits.records) }, true);
export const createProjectImportSchema = s.object({
  requestId: requestIdSchema, name: label(100), source: label(250), shared: s.literal(true),
  files: s.array(s.object({ path: importPath, content: s.string }, true), 1, importLimits.files),
}, true);
export const projectImportResultSchema = s.object({ project, reused: s.boolean }, true);
export const projectImportReceiptSchema = s.object({ project: s.nullable(project) }, true);
export const disableProjectImportSchema = s.object({}, true);
export const disabledProjectImportSchema = s.object({ project }, true);
export type ProjectImport = Infer<typeof project>;
export type CreateProjectImport = Infer<typeof createProjectImportSchema>;
