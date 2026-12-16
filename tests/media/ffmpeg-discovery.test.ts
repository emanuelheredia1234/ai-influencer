import { describe, expect, it } from 'vitest';
import { discoverFfmpeg } from '@/server/media/video/ffmpeg';

const HASH_A = 'a'.repeat(32);
const HASH_B = 'b'.repeat(32);

function lookup(opts: { path?: string; executables: string[]; store?: string[] }) {
  return {
    env: { PATH: opts.path ?? '' },
    isExecutable: (candidate: string) => opts.executables.includes(candidate),
    listDir: (dir: string) => (dir === '/nix/store' ? (opts.store ?? []) : []),
  };
}

describe('discoverFfmpeg', () => {
  it('prefers ffmpeg on PATH', () => {
    const found = discoverFfmpeg(
      lookup({
        path: '/usr/local/bin:/usr/bin',
        executables: ['/usr/bin/ffmpeg', `/nix/store/${HASH_A}-ffmpeg-7.1.1-bin/bin/ffmpeg`],
        store: [`${HASH_A}-ffmpeg-7.1.1-bin`],
      }),
    );
    expect(found).toBe('/usr/bin/ffmpeg');
  });

  it('falls back to the newest FFmpeg in the Nix store when PATH has none (Replit deployments)', () => {
    const found = discoverFfmpeg(
      lookup({
        path: '/usr/bin',
        executables: [`/nix/store/${HASH_A}-ffmpeg-6.1.1-bin/bin/ffmpeg`, `/nix/store/${HASH_B}-ffmpeg-7.1.1-bin/bin/ffmpeg`],
        store: [`${HASH_A}-ffmpeg-6.1.1-bin`, `${HASH_B}-ffmpeg-7.1.1-bin`, `${HASH_B}-ffmpeg-7.1.1`, `${HASH_A}-ffmpeg-7.1.1-lib`],
      }),
    );
    expect(found).toBe(`/nix/store/${HASH_B}-ffmpeg-7.1.1-bin/bin/ffmpeg`);
  });

  it('skips store entries without a runnable binary and ignores look-alike names', () => {
    const found = discoverFfmpeg(
      lookup({
        executables: [`/nix/store/${HASH_A}-ffmpeg-6.1.1-bin/bin/ffmpeg`],
        store: [`${HASH_B}-ffmpeg-7.1.1-bin`, `${HASH_A}-ffmpeg-6.1.1-bin`, `${HASH_A}-ffmpegthumbnailer-2.2.2-bin`, 'not-a-hash-ffmpeg-9.0-bin'],
      }),
    );
    expect(found).toBe(`/nix/store/${HASH_A}-ffmpeg-6.1.1-bin/bin/ffmpeg`);
  });

  it('returns null when there is no FFmpeg anywhere', () => {
    expect(discoverFfmpeg(lookup({ path: '/usr/bin', executables: [], store: [] }))).toBeNull();
  });
});
