import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid/legacy';
import { config } from './config.ts';

// Base path and keys come from the same env vars, so a sandbox token can never be
// sent to production (or vice versa).
export const plaid = new PlaidApi(
  new Configuration({
    basePath: PlaidEnvironments[config.plaidEnv],
    baseOptions: {
      headers: {
        'PLAID-CLIENT-ID': config.plaidClientId,
        'PLAID-SECRET': config.plaidSecret,
      },
      timeout: 120_000, // first sync after a big history backfill can be slow
    },
  }),
);

export type PlaidErr = {
  error_type: string;
  error_code: string;
  error_message: string;
  display_message: string | null;
  request_id?: string;
  http_status?: number;
};

// Pull the Plaid error body out of an axios error. Never return or log the axios
// config: its headers carry the API secret.
export function plaidError(e: unknown): PlaidErr | null {
  const r = (e as { response?: { status?: number; data?: Record<string, unknown> } })?.response;
  const d = r?.data;
  if (d && typeof d.error_code === 'string') {
    return {
      error_type: String(d.error_type ?? ''),
      error_code: d.error_code,
      error_message: String(d.error_message ?? ''),
      display_message: (d.display_message as string | null) ?? null,
      request_id: d.request_id as string | undefined,
      http_status: r?.status,
    };
  }
  return null;
}

// Safe one-line description for logs: codes and request_id only, never tokens.
export function describeError(e: unknown): string {
  const p = plaidError(e);
  if (p) return `${p.error_type}/${p.error_code} request_id=${p.request_id ?? '-'}`;
  return (e as Error)?.message ?? String(e);
}

const RETRYABLE_CODES = new Set(['INSTITUTION_DOWN', 'INSTITUTION_NOT_RESPONDING', 'PRODUCT_NOT_READY']);

// Capped exponential backoff with jitter for transient errors only. Errors that need
// the user (ITEM_LOGIN_REQUIRED, INVALID_CREDENTIALS, ITEM_LOCKED...) are thrown at once.
export async function withRetry<T>(label: string, fn: () => Promise<T>, attempts = 4): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const p = plaidError(e);
      const retryable = p && (p.error_type === 'RATE_LIMIT_EXCEEDED' || RETRYABLE_CODES.has(p.error_code));
      if (!retryable || i >= attempts - 1) throw e;
      const delay = Math.min(30_000, 1000 * 2 ** i) * (0.5 + Math.random());
      console.warn(`[plaid] ${label}: ${describeError(e)}; retry ${i + 1} in ${Math.round(delay)}ms`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}
