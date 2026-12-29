import { deliveryOutcomeCommandSchema, deliveryOutcomeReceiptSchema, deliveryOutcomeViewSchema,
  deliveryOutcomeWriteResultSchema } from '../../../contracts/delivery-outcome.ts';

export const feature = {
  id: 'delivery-outcome',
  routes: [
    { id: 'view', method: 'GET', path: '/api/tasks/:taskId/delivery-outcomes',
      status: 200, requestSchema: null, responseSchema: deliveryOutcomeViewSchema },
    { id: 'receipt', method: 'GET', path: '/api/tasks/:taskId/delivery-outcomes/requests/:requestId',
      status: 200, requestSchema: null, responseSchema: deliveryOutcomeReceiptSchema },
    { id: 'submit', method: 'POST', path: '/api/tasks/:taskId/delivery-outcomes',
      status: 201, requestSchema: deliveryOutcomeCommandSchema, responseSchema: deliveryOutcomeWriteResultSchema },
  ],
};
