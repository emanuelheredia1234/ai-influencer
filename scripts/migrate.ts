/**
 * Apply pending SQL migrations and the repeatable row-level-security script, then exit.
 * The app also does this on first database use; run this to migrate without starting it.
 *
 *   npm run db:migrate
 */
import { closeEngine, createEngine, setEngine } from '../src/db/client';
import { errorMessage } from '../src/lib/errors';

async function main(): Promise<void> {
  const engine = await createEngine({ migrate: true });
  setEngine(engine);
  console.log(`Database ready: ${engine.kind} at ${engine.location}; row-level security ${engine.rlsMode}.`);
  await closeEngine();
}

main().catch((error) => {
  console.error(`Migration failed: ${errorMessage(error)}`);
  process.exit(1);
});
