import { manualReleaseCommandSchema, manualReleaseReceiptSchema, manualReleaseViewSchema,
  manualReleaseWriteResultSchema } from '../../../contracts/manual-release.ts';

export const feature = {
  id: 'manual-release',
  routes: [
    { id: 'view', method: 'GET', path: '/api/tasks/:taskId/manual-release',
      status: 200, requestSchema: null, responseSchema: manualReleaseViewSchema },
    { id: 'receipt', method: 'GET', path: '/api/tasks/:taskId/manual-release/requests/:requestId',
      status: 200, requestSchema: null, responseSchema: manualReleaseReceiptSchema },
    { id: 'submit', method: 'POST', path: '/api/tasks/:taskId/manual-release',
      status: 201, requestSchema: manualReleaseCommandSchema, responseSchema: manualReleaseWriteResultSchema },
  ],
};
