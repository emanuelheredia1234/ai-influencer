/**
 * Review (docs vs repository): docs/DEPLOY-REPLIT.md and replit.md say "branch `main` is the
 * source of truth" and tell the owner to sync with `git pull --ff-only origin main`. The GitHub
 * repository has no `main` branch: its only branch, and its default HEAD, is
 * `claude/nice-pasteur-29obpy` (`git ls-remote --symref origin`). The documented pull fails
 * ("couldn't find remote ref main"), and the import step never says which branch to import.
 *
 * Expected: the Replit docs name the branch the code is on (claude/nice-pasteur-29obpy) for the
 * GitHub import and for the pull before each publish, and do not refer to a `main` branch.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const BRANCH = 'claude/nice-pasteur-29obpy';
const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8');

describe('Replit docs name the real branch', () => {
  for (const file of ['docs/DEPLOY-REPLIT.md', 'replit.md']) {
    it(`${file} points at ${BRANCH}, not main`, () => {
      const text = read(file);
      expect(text).toContain(BRANCH);
      expect(text).not.toMatch(/branch `main`|origin main\b/);
    });
  }
});
