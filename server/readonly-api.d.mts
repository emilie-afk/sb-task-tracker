// Types for readonly-api.mjs (the read-only reporting API core, contract v1).
export declare const SCHEMA_VERSION: string;
export declare const BASE_PATH: string;
export declare class ApiError extends Error {
  constructor(status: number, code: string, message: string, extra?: Record<string, unknown> | null);
  status: number; code: string; extra: Record<string, unknown> | null;
}
export declare function invalid(msg: string): ApiError;
export declare function notFound(msg?: string): ApiError;
export declare function unavailable(msg?: string): ApiError;
export declare function checkAborted(signal?: AbortSignal): void;
export declare function enabledDatasets(datasets: Record<string, Dataset>, env: any): Set<string>;
export declare function safeEqual(a: string, b: string): Promise<boolean>;
export declare function keyId(token: string): Promise<string>;
export declare function encodeCursor(obj: Record<string, unknown>): string;
export declare function decodeCursor(s: string | null): Record<string, any> | null;
export type Query = { filters: Record<string, string>; from?: string | null; to?: string | null; limit?: number; cursor?: Record<string, any> | null };
export type Pagination = { limit: number; next_cursor: string | null; has_more: boolean; total?: number };
export declare function paginate<T>(items: T[], q: Query): { page: T[]; pagination: Pagination };
export declare function parseQuery(url: URL, spec: QuerySpec): Query;
export declare function pick(obj: any, fields: string[]): Record<string, unknown>;
export type QuerySpec = {
  params?: Record<string, { re?: RegExp; values?: string[] }>;
  dates?: { maxDays: number; required?: boolean };
  page?: { default: number; max: number };
};
export type Result = {
  data: unknown; status?: "ok" | "empty" | "partial" | "stale"; status_reasons?: string[];
  data_updated_at?: string | null; data_updated_at_basis?: string; period?: unknown; pagination?: Pagination | null;
  links?: Record<string, string>; timezone?: string | null; currency?: string | null; units?: unknown; filters?: Record<string, unknown>; completeness?: Record<string, unknown> | null;
};
export type Ctx = { req: Request; url: URL; env: Record<string, string | undefined>; query: Query; now: Date; signal: AbortSignal };
export type Dataset = {
  description: string; query?: QuerySpec; detailQuery?: QuerySpec; idRe?: RegExp; cacheMs?: number; timeoutMs?: number;
  timezone?: string | null; currency?: string | null; units?: unknown; pollMinutes?: number; optIn?: boolean;
  list: (ctx: Ctx) => Promise<Result>; detail?: (ctx: Ctx, id: string) => Promise<Result>;
};
export declare function createReadonlyApi(opts: {
  app: { id: string; name: string; url: string; savedRecords?: string; notes?: string[] };
  datasets: Record<string, Dataset>; otherSecrets?: string[]; timeoutMs?: number;
  rate?: { limit: number; windowMs: number }; maxConcurrent?: number; log?: (o: Record<string, unknown>) => void;
}): (req: Request, env?: Record<string, string | undefined>) => Promise<Response>;
