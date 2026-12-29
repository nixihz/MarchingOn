import { ContractError } from '../contracts/codec.ts';
import { badRequest } from './errors.mjs';

export function parseContractInput(schema, value) {
  try { return schema.parse(value); }
  catch (error) {
    if (error instanceof ContractError) throw badRequest(error.message);
    throw error;
  }
}
