/**
 * Create the demo workspace (the "Monday Map" sample campaign) if it does not exist yet.
 * The app does this on first start unless SEED_DEMO=false.
 *
 *   npm run db:seed
 */
import { closeEngine } from '../src/db/client';
import { errorMessage } from '../src/lib/errors';
import { boot } from '../src/server/boot';

async function main(): Promise<void> {
  const report = await boot({ worker: false, demo: true });
  if (report.database !== 'ready') throw new Error('The database is not reachable.');
  if (report.demo === 'failed') throw new Error('The demo workspace could not be prepared. See the log above.');
  console.log(report.demo === 'created' ? 'Demo workspace created.' : 'Demo workspace already present.');
  await closeEngine();
}

main().catch((error) => {
  console.error(`Seeding failed: ${errorMessage(error)}`);
  process.exit(1);
});
