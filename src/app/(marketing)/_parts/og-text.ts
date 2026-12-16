/**
 * The words on the landing page's social card (../opengraph-image.tsx). Kept apart so a test can
 * check that the bundled fonts draw every character: a missing glyph would make the image
 * renderer fetch a fallback font from another host.
 */
export const OG_TEXT = {
  alt: 'AI Influencer Studio: Product in. Campaign out. Every sale traced.',
  brand: 'AI Influencer Studio',
  kicker: 'Short videos with an AI presenter for TikTok, Instagram and YouTube',
  lines: ['Product in.', 'Campaign out.', 'Every sale'],
  highlight: 'traced.',
  steps: ['Claim checked', 'Click', 'Checkout', 'Paid'],
  footer: 'Claims checked against your source · AI presenters labeled on every frame · Clicks followed through checkout',
} as const;

/** Which bundled TTF (assets/fonts) draws which strings. */
export const OG_FONT_TEXT = {
  'SpaceGrotesk-Bold.ttf': [OG_TEXT.brand, ...OG_TEXT.lines, OG_TEXT.highlight],
  'DMSans-Medium.ttf': [...OG_TEXT.steps, OG_TEXT.footer],
  'DMMono-Medium.ttf': [OG_TEXT.kicker.toUpperCase(), '1234'],
} as const;
