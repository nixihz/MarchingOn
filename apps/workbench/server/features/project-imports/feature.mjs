import {
  createProjectImportSchema, projectImportsSchema, projectImportResultSchema, projectImportReceiptSchema,
  disableProjectImportSchema, disabledProjectImportSchema,
} from '../../../contracts/project-imports.ts';

export const feature = { id: 'project-imports', routes: [
  { id: 'list', method: 'GET', path: '/api/project-imports', status: 200, requestSchema: null, responseSchema: projectImportsSchema },
  { id: 'create', method: 'POST', path: '/api/project-imports', status: 201, requestSchema: createProjectImportSchema, responseSchema: projectImportResultSchema },
  { id: 'receipt', method: 'GET', path: '/api/project-imports/requests/:id', status: 200, requestSchema: null, responseSchema: projectImportReceiptSchema },
  { id: 'disable', method: 'POST', path: '/api/project-imports/:id/disable', status: 200, requestSchema: disableProjectImportSchema, responseSchema: disabledProjectImportSchema },
] };
