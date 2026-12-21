// All configuration comes from environment variables (.env, loaded by docker compose).
// PLAID_ENV is the single source of truth for which Plaid environment we talk to:
// it picks the API base path AND the database file, so sandbox and production
// tokens can never be mixed up.
import path from 'node:path';

const env = (process.env.PLAID_ENV || 'production').trim().toLowerCase();
if (env !== 'sandbox' && env !== 'production') {
  throw new Error(`PLAID_ENV must be "sandbox" or "production" (got "${env}")`);
}

export const config = {
  port: Number(process.env.PORT || 9012),
  appName: process.env.APP_NAME || 'Projector',
  plaidEnv: env as 'sandbox' | 'production',
  plaidClientId: process.env.PLAID_CLIENT_ID || '',
  plaidSecret: process.env.PLAID_SECRET || '',
  // Optional. Only needed for OAuth banks on mobile browsers; desktop OAuth uses a pop-up.
  // Must be registered exactly in the Plaid Dashboard (https required outside sandbox).
  redirectUri: process.env.PLAID_REDIRECT_URI || '',
  dataDir: process.env.DATA_DIR || path.resolve('data'),
  appPassword: process.env.APP_PASSWORD || '',
  encryptionKey: process.env.ENCRYPTION_KEY || '',
  // Minimum time between Refresh clicks that actually call Plaid.
  manualSyncSeconds: 60,
};

export const plaidConfigured = () => Boolean(config.plaidClientId && config.plaidSecret);
