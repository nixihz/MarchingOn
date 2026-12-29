import { acceptanceDataSchema, acceptanceReceiptResultSchema, acceptanceWriteResultSchema,
  confirmAcceptanceInputSchema, judgeAcceptanceInputSchema } from '../../../contracts/workbench.ts';

export const feature = {
  id: 'acceptance',
  routes: [
    { id: 'view', method: 'GET', path: '/api/tasks/:taskId/acceptance', status: 200,
      requestSchema: null, responseSchema: acceptanceDataSchema },
    { id: 'receipt', method: 'GET', path: '/api/tasks/:taskId/acceptance/requests/:requestId', status: 200,
      requestSchema: null, responseSchema: acceptanceReceiptResultSchema },
    { id: 'confirm', method: 'POST', path: '/api/tasks/:taskId/acceptance/checklists', status: 201,
      requestSchema: confirmAcceptanceInputSchema, responseSchema: acceptanceWriteResultSchema },
    { id: 'judge', method: 'POST', path: '/api/tasks/:taskId/acceptance/judgments', status: 201,
      requestSchema: judgeAcceptanceInputSchema, responseSchema: acceptanceWriteResultSchema },
  ],
};
