// Sandbox-only smoke test: creates a test Item without the Link UI (/sandbox/public_token/create)
// and pushes it through the app's real exchange + sync endpoints. Prints counts, never tokens.
// Usage (inside the container): node --env-file-if-exists=.env scripts/sandbox-smoke.mjs [username]
import { Configuration, PlaidApi, PlaidEnvironments, Products } from 'plaid/legacy';
if (process.env.PLAID_ENV !== 'sandbox') { console.error('Refusing: PLAID_ENV is not sandbox'); process.exit(1); }
const plaid = new PlaidApi(new Configuration({ basePath: PlaidEnvironments.sandbox, baseOptions: { headers: {
  'PLAID-CLIENT-ID': process.env.PLAID_CLIENT_ID, 'PLAID-SECRET': process.env.PLAID_SECRET } } }));
const user = process.argv[2] || 'user_good';
const base = `http://localhost:${process.env.PORT || 9012}`;
try {
  const r = await plaid.sandboxPublicTokenCreate({
    institution_id: 'ins_109508',
    initial_products: [Products.Transactions],
    options: { override_username: user, override_password: 'pass_good', transactions: { days_requested: 730 } },
  });
  const res = await fetch(`${base}/api/link/exchange`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ public_token: r.data.public_token, metadata: { link_session_id: 'sandbox-smoke',
      institution: { institution_id: 'ins_109508', name: 'First Platypus Bank' }, accounts: [] } }) });
  console.log('exchange', res.status, JSON.stringify(await res.json()));
} catch (e) {
  const d = e?.response?.data; console.error('error', d ? `${d.error_type}/${d.error_code} request_id=${d.request_id}` : e.message);
}
