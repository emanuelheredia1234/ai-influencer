/**
 * Run the job worker as its own process (set RUN_WORKER=false on the web process when you
 * use this). Stops cleanly on SIGINT / SIGTERM: running jobs finish or are released.
 *
 *   npm run worker
 */
import { closeEngine } from '../src/db/client';
import { errorMessage } from '../src/lib/errors';
import { boot } from '../src/server/boot';
import { stopWorker } from '../src/server/core';

async function main(): Promise<void> {
  const report = await boot({ worker: true, demo: false });
  if (report.database !== 'ready') throw new Error('The database is not reachable.');
  console.log('Worker running. Press Ctrl+C to stop.');

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received; finishing running jobs…`);
    await stopWorker();
    await closeEngine();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}

main().catch((error) => {
  console.error(`Worker failed to start: ${errorMessage(error)}`);
  process.exit(1);
});
