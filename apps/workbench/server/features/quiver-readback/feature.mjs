import { quiverReadbackCommandSchema, quiverReadbackReceiptSchema, quiverReadbackViewSchema,
  quiverReadbackWriteResultSchema } from '../../../contracts/quiver-readback.ts';

export const feature = {
  id: 'quiver-readback',
  routes: [
    { id: 'view', method: 'GET', path: '/api/tasks/:taskId/quiver-readback',
      status: 200, requestSchema: null, responseSchema: quiverReadbackViewSchema },
    { id: 'receipt', method: 'GET', path: '/api/tasks/:taskId/quiver-readback/requests/:requestId',
      status: 200, requestSchema: null, responseSchema: quiverReadbackReceiptSchema },
    { id: 'submit', method: 'POST', path: '/api/tasks/:taskId/quiver-readback',
      status: 201, requestSchema: quiverReadbackCommandSchema, responseSchema: quiverReadbackWriteResultSchema },
  ],
};
