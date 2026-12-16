import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImageResponse } from 'next/og';
import { OG_TEXT } from './_parts/og-text';
import { DERIVED } from './_parts/tokens';

/*
 * The social card of the landing page (Open Graph, and Twitter through it), drawn at build time.
 * Fonts are the bundled TTFs in assets/fonts. Every character below is in those fonts and there
 * is no emoji, so the renderer never has to fetch a fallback font from another host
 * (tests/ui/landing-page.test.tsx checks the coverage, from ./_parts/og-text.ts).
 */

export const alt = OG_TEXT.alt;
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

const fonts = join(process.cwd(), 'assets', 'fonts');
const [displayBold, sansMedium, monoMedium] = await Promise.all([
  readFile(join(fonts, 'SpaceGrotesk-Bold.ttf')),
  readFile(join(fonts, 'DMSans-Medium.ttf')),
  readFile(join(fonts, 'DMMono-Medium.ttf')),
]);

const INK = '#1b1740';
const VIOLET = '#4f3db8';
const LAVENDER = '#b8acf6';
const MINT = '#a6f0cf';
const WASH = '#efedfb';
const MIST = '#f4f5f8';
const SLATE = '#4b5565';
const DONE = '#0b5d3f';
const DONE_TINT = '#ddf8ec';

export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: '56px 72px 52px',
          backgroundColor: MIST,
          backgroundImage: `radial-gradient(circle at 92% 8%, rgba(184,172,246,.75), rgba(184,172,246,0) 46%), radial-gradient(circle at 86% 92%, rgba(166,240,207,.7), rgba(166,240,207,0) 42%)`,
          color: INK,
          fontFamily: 'DM Sans',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
          <svg width="56" height="56" viewBox="0 0 64 64">
            <rect width="64" height="64" rx="14" fill={INK} />
            <circle cx="32" cy="32" r="19" fill="none" stroke={LAVENDER} strokeWidth="4" />
            <path d="M27 23.5v17a1.5 1.5 0 0 0 2.3 1.27l13.2-8.5a1.5 1.5 0 0 0 0-2.54l-13.2-8.5A1.5 1.5 0 0 0 27 23.5z" fill={MINT} />
          </svg>
          <div style={{ display: 'flex', fontFamily: 'Space Grotesk', fontSize: 34, letterSpacing: '-0.01em' }}>{OG_TEXT.brand}</div>
        </div>

        <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', flexDirection: 'column', width: 700 }}>
            <div style={{ display: 'flex', fontFamily: 'DM Mono', fontSize: 19, letterSpacing: '0.06em', textTransform: 'uppercase', color: '#3f2f9c' }}>
              {OG_TEXT.kicker}
            </div>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                marginTop: 22,
                fontFamily: 'Space Grotesk',
                fontSize: 90,
                lineHeight: 0.98,
                letterSpacing: '-0.045em',
              }}
            >
              <div style={{ display: 'flex' }}>{OG_TEXT.lines[0]}</div>
              <div style={{ display: 'flex' }}>{OG_TEXT.lines[1]}</div>
              <div style={{ display: 'flex' }}>
                {OG_TEXT.lines[2]}
                <div
                  style={{
                    display: 'flex',
                    marginLeft: 22,
                    padding: '0 6px',
                    color: VIOLET,
                    backgroundImage: `linear-gradient(transparent 56%, ${MINT} 56%, ${MINT} 90%, transparent 90%)`,
                  }}
                >
                  {OG_TEXT.highlight}
                </div>
              </div>
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              width: 292,
              flexShrink: 0,
              padding: '24px 26px',
              borderRadius: 22,
              backgroundColor: '#ffffff',
              border: '1px solid #e3e5ec',
              boxShadow: '0 24px 48px -16px rgba(27,23,64,.35)',
              marginBottom: 10,
            }}
          >
            {OG_TEXT.steps.map((step, index) => (
              <div key={step} style={{ display: 'flex', flexDirection: 'column' }}>
                {index > 0 ? <div style={{ display: 'flex', width: 3, height: 16, marginLeft: 16, backgroundColor: LAVENDER, borderRadius: 2 }} /> : null}
                <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                  <div
                    style={{
                      display: 'flex',
                      width: 35,
                      height: 35,
                      borderRadius: 18,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: index === 3 ? MINT : VIOLET,
                      color: index === 3 ? INK : '#ffffff',
                      fontFamily: 'DM Mono',
                      fontSize: 17,
                    }}
                  >
                    {String(index + 1)}
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      padding: '6px 16px',
                      borderRadius: 999,
                      backgroundColor: index === 3 ? DONE_TINT : WASH,
                      color: index === 3 ? DONE : INK,
                      fontSize: 24,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {step}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', fontSize: 19, color: SLATE, borderTop: `2px solid ${DERIVED.lineStrong}`, paddingTop: 18 }}>{OG_TEXT.footer}</div>
      </div>
    ),
    {
      ...size,
      fonts: [
        { name: 'Space Grotesk', data: displayBold, weight: 700, style: 'normal' },
        { name: 'DM Sans', data: sansMedium, weight: 500, style: 'normal' },
        { name: 'DM Mono', data: monoMedium, weight: 500, style: 'normal' },
      ],
    },
  );
}
