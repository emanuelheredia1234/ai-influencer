import { setAppSecret } from '@/lib/crypto';

// Deterministic root key for tests; never used outside the test runner.
setAppSecret('test-secret-test-secret-test-secret-0001', 'test');
process.env.AUTO_MIGRATE = 'true';
process.env.RUN_WORKER = 'false';
process.env.SEED_DEMO = 'false';
// Stored files stay in memory: no disk writes, nothing left behind between runs.
process.env.STORAGE_DRIVER = 'memory';
// Never let a developer's real credentials leak into a test run.
for (const key of [
  'UPLOAD_POST_API_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'RESEND_API_KEY',
  'LLM_PROVIDER',
  'XAI_API_KEY',
  'HIGGSFIELD_API_KEY',
  'HIGGSFIELD_WEBHOOK_SECRET',
]) {
  delete process.env[key];
}
