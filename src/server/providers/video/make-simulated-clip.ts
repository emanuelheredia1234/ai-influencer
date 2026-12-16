/**
 * Writes assets/media/simulated-clip.mp4, the placeholder the simulator returns when FFmpeg is
 * not available. Run it on a machine that has FFmpeg, then commit the file:
 *
 *   npx tsx src/server/providers/video/make-simulated-clip.ts
 *
 * The clip is encoded with the same settings as a real render, so anything that inspects a
 * render (the quality check, the export bundle) sees the same kind of file.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mediaAsset } from '@/server/media/paths';
import { probeVideo, renderVideo, type VideoSpec } from '@/server/media/video';

export const SIMULATED_CLIP_SPEC: VideoSpec = {
  disclosure: { label: 'Simulated render • not for publishing' },
  crossfadeMs: 0,
  scenes: [
    {
      id: 'placeholder',
      durationMs: 3000,
      // A flat color keeps the two keyframes, and so the committed file, small.
      background: { color: '#1B1740' },
      eyebrow: 'Simulated render',
      headline: 'Placeholder clip',
      body: 'FFmpeg is not installed on this server, so this clip stands in for the rendered video. The thumbnail and the captions are real.',
      motion: 'none',
    },
  ],
};

async function main(): Promise<void> {
  const output = await renderVideo(SIMULATED_CLIP_SPEC);
  const file = mediaAsset('simulated-clip.mp4');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, output.mp4);
  const probe = probeVideo(output.mp4);
  console.log(`${file}: ${output.mp4.length} bytes, ${probe.durationMs} ms, ${probe.video?.codec} ${probe.video?.profile} ${probe.video?.width}x${probe.video?.height}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
