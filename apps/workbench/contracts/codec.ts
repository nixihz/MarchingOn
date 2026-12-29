export class ContractError extends Error {
  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'ContractError';
  }
}

export interface Schema<T> {
  parse(value: unknown, path?: string): T;
  optional?: boolean;
}
export type Infer<S extends Schema<unknown>> = ReturnType<S['parse']>;
type Fields = Record<string, Schema<unknown>>;
type ObjectValue<F extends Fields> = {
  [K in keyof F as F[K] extends { optional: true } ? never : K]: Infer<F[K]>
} & { [K in keyof F as F[K] extends { optional: true } ? K : never]?: Infer<F[K]> };

const schema = <T>(parse: (value: unknown, path: string) => T): Schema<T> => ({
  parse(value, path = '$') { return parse(value, path); },
});
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const fail = (path: string, expected: string): never => { throw new ContractError(path, expected); };

export const s = {
  string: schema((value, path) => typeof value === 'string' ? value : fail(path, '应为字符串')),
  boolean: schema((value, path) => typeof value === 'boolean' ? value : fail(path, '应为布尔值')),
  number: schema((value, path) => typeof value === 'number' && Number.isFinite(value) ? value : fail(path, '应为有限数字')),
  unknown: schema((value, path) => value === undefined ? fail(path, '缺少字段') : value),
  literal<const T extends string | number | boolean | null>(literal: T): Schema<T> {
    return schema((value, path) => value === literal ? literal : fail(path, `应为 ${String(literal)}`));
  },
  enum<const T extends readonly string[]>(values: T): Schema<T[number]> {
    return schema((value, path) => {
      for (const choice of values) if (value === choice) return choice;
      return fail(path, `应为 ${values.join(' / ')}`);
    });
  },
  array<T>(item: Schema<T>, min = 0, max = Number.MAX_SAFE_INTEGER): Schema<T[]> {
    return schema((value, path) => {
      if (!Array.isArray(value) || value.length < min || value.length > max) return fail(path, '数组长度无效');
      return value.map((entry, index) => item.parse(entry, `${path}[${index}]`));
    });
  },
  object<const F extends Fields>(fields: F, strict = false): Schema<ObjectValue<F>> {
    return schema((value, path) => {
      if (!isRecord(value)) return fail(path, '应为对象');
      if (strict && Object.keys(value).some(key => !Object.hasOwn(fields, key))) return fail(path, '包含不支持的字段');
      const parsed: Record<string, unknown> = strict ? {} : { ...value };
      for (const [key, field] of Object.entries(fields)) {
        if (!Object.hasOwn(value, key) && !field.optional) return fail(`${path}.${key}`, '缺少字段');
        const result = field.parse(value[key], `${path}.${key}`);
        if (result !== undefined) parsed[key] = result;
      }
      // 每个声明字段已经经过对应 schema 验证，保留响应扩展字段以兼容新增字段。
      return parsed as ObjectValue<F>;
    });
  },
  record<T>(item: Schema<T>): Schema<Record<string, T>> {
    return schema((value, path) => {
      if (!isRecord(value)) return fail(path, '应为对象');
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, item.parse(entry, `${path}.${key}`)]));
    });
  },
  optional<T>(item: Schema<T>): Schema<T | undefined> & { optional: true } {
    return { ...schema((value, path) => value === undefined ? undefined : item.parse(value, path)), optional: true };
  },
  nullable<T>(item: Schema<T>): Schema<T | null> { return schema((value, path) => value === null ? null : item.parse(value, path)); },
  union<const T extends readonly Schema<unknown>[]>(...items: T): Schema<Infer<T[number]>> {
    return schema((value, path) => {
      for (const item of items) {
        try { return item.parse(value, path) as Infer<T[number]>; }
        catch (error) { if (!(error instanceof ContractError)) throw error; }
      }
      return fail(path, '不符合任一有效结构');
    });
  },
  refine<T>(item: Schema<T>, valid: (value: T) => boolean, message: string): Schema<T> {
    return schema((value, path) => { const parsed = item.parse(value, path); return valid(parsed) ? parsed : fail(path, message); });
  },
  map<T, U>(item: Schema<T>, transform: (value: T) => U): Schema<U> {
    return schema((value, path) => transform(item.parse(value, path)));
  },
};

export const integer = (min = 0) => s.refine(s.number, value => Number.isSafeInteger(value) && value >= min, `应为不小于 ${min} 的整数`);
export const text = (max = 256) => s.map(s.refine(s.string, value => Boolean(value.trim()) && value.length <= max && !value.includes('\0'), '文本为空或超出限制'), value => value.trim());
export const requestIdSchema = s.refine(s.string, value => /^[A-Za-z0-9_-]{8,128}$/.test(value), '请求标识应为 8–128 位字母、数字、_ 或 -');
export const receiptRequestIdSchema = text(128);
