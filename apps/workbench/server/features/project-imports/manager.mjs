import { createHash } from 'node:crypto';
import { importLimits } from '../../../contracts/project-imports.ts';
import { containsContextSecret } from '../../../contracts/context-file-policy.ts';
import { AppError, badRequest } from '../../errors.mjs';

export function createProjectImportManager(records) {
  return {
    list(subject) { return { projects: records.list(subject) }; },
    receipt(subject, requestId) { return { project: records.receipt(subject, requestId) }; },
    disable(subject, id) { return { project: records.disable(subject, id) }; },
    create(subject, input) {
      const paths = new Set();
      let bytes = 0;
      if ([input.name, input.source].some(containsContextSecret)) throw badRequest('项目说明可能含凭据，请去掉敏感信息再提交。');
      const files = [...input.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      for (const file of files) {
        if (paths.has(file.path)) throw badRequest('文件路径重复，请为各仓库保留不同的目录。');
        paths.add(file.path);
        const size = Buffer.byteLength(file.content);
        if (!size || size > importLimits.fileBytes || /\p{Cc}/u.test(file.content.replace(/[\r\n\t]/g, ''))
          || Buffer.from(file.content, 'utf8').toString('utf8') !== file.content)
          throw badRequest('只接受不超过 256 KiB 的非空 UTF-8 文本文件。');
        if (containsContextSecret(file.content)) throw new AppError(422, 'context_sensitive_content', '选取的资料可能含凭据。请移除敏感值后再导入。');
        bytes += size;
        if (bytes > importLimits.totalBytes) throw new AppError(413, 'project_import_too_large', '所选资料超出 1 MiB，请缩小范围。');
      }
      const digest = createHash('sha256').update(JSON.stringify({ name: input.name, source: input.source, files })).digest('hex');
      return records.create(subject, input.requestId, { name: input.name, source: input.source, digest, paths: [...paths], bytes, files });
    },
  };
}
