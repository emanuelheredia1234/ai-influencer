/**
 * The page's icons and the two presenter avatars, as inline SVG symbols. They are drawn with
 * `<use href="#lp-…">`, so nothing is fetched. Icons sit on a 24 px grid with round 2 px
 * strokes in `currentColor` and are always decorative.
 */
export type IconName =
  | 'arrow'
  | 'check'
  | 'pin'
  | 'file'
  | 'pen'
  | 'globe'
  | 'pause'
  | 'play'
  | 'shield'
  | 'coins'
  | 'users'
  | 'preview'
  | 'send'
  | 'plus'
  | 'flask'
  | 'info'
  | 'calendar'
  | 'chevron'
  | 'circle';

const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

export function Sprite() {
  return (
    <svg aria-hidden="true" focusable="false" className="absolute size-0 overflow-hidden">
      <symbol id="lp-arrow" viewBox="0 0 24 24">
        <path d="M4.5 12h14M13 6.5l5.5 5.5-5.5 5.5" {...stroke} />
      </symbol>
      <symbol id="lp-check" viewBox="0 0 24 24">
        <path d="M5 12.5l4.5 4.5L19 7.5" {...stroke} strokeWidth={2.2} />
      </symbol>
      <symbol id="lp-pin" viewBox="0 0 24 24">
        <path d="M12 21s-6.5-5.6-6.5-10.8a6.5 6.5 0 0 1 13 0C18.5 15.4 12 21 12 21z" {...stroke} />
        <circle cx="12" cy="10.2" r="2.3" fill="currentColor" />
      </symbol>
      <symbol id="lp-file" viewBox="0 0 24 24">
        <path d="M14 3.5H7.5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V8L14 3.5z" {...stroke} />
        <path d="M14 3.5V8h4.5M9 13h6M9 16.5h4" {...stroke} />
      </symbol>
      <symbol id="lp-pen" viewBox="0 0 24 24">
        <path d="M15.5 5.5l3 3L9 18l-4 1 1-4 9.5-9.5z" {...stroke} />
      </symbol>
      <symbol id="lp-globe" viewBox="0 0 24 24">
        <circle cx="12" cy="12" r="8.5" {...stroke} />
        <path d="M3.5 12h17M12 3.5c2.4 2.5 3.6 5.3 3.6 8.5s-1.2 6-3.6 8.5c-2.4-2.5-3.6-5.3-3.6-8.5S9.6 6 12 3.5z" {...stroke} />
      </symbol>
      <symbol id="lp-pause" viewBox="0 0 24 24">
        <rect x="6.5" y="5.5" width="3.6" height="13" rx="1.2" fill="currentColor" />
        <rect x="13.9" y="5.5" width="3.6" height="13" rx="1.2" fill="currentColor" />
      </symbol>
      <symbol id="lp-play" viewBox="0 0 24 24">
        <path d="M8 5.5v13a1 1 0 0 0 1.53.85l10.2-6.5a1 1 0 0 0 0-1.7L9.53 4.65A1 1 0 0 0 8 5.5z" fill="currentColor" />
      </symbol>
      <symbol id="lp-shield" viewBox="0 0 24 24">
        <path d="M12 3.5l7 2.8v5.2c0 4.4-3 7.7-7 9-4-1.3-7-4.6-7-9V6.3l7-2.8z" {...stroke} />
        <path d="M8.8 12.2l2.2 2.2 4.2-4.4" {...stroke} />
      </symbol>
      <symbol id="lp-coins" viewBox="0 0 24 24">
        <ellipse cx="12" cy="6.5" rx="6.5" ry="2.8" {...stroke} />
        <path d="M5.5 6.5v5.5c0 1.5 2.9 2.8 6.5 2.8s6.5-1.3 6.5-2.8V6.5M5.5 12v5.5c0 1.5 2.9 2.8 6.5 2.8s6.5-1.3 6.5-2.8V12" {...stroke} />
      </symbol>
      <symbol id="lp-users" viewBox="0 0 24 24">
        <circle cx="9" cy="8.5" r="3.3" {...stroke} />
        <path d="M3.3 19.5c.6-3.3 2.9-5.2 5.7-5.2s5.1 1.9 5.7 5.2M15.3 5.6a3.2 3.2 0 0 1 0 6M17.6 14.6c1.6.7 2.7 2.4 3.1 4.9" {...stroke} />
      </symbol>
      <symbol id="lp-preview" viewBox="0 0 24 24">
        <rect x="3.5" y="4.5" width="17" height="13" rx="2" {...stroke} />
        <path d="M8.5 20.5h7M10.3 8.6v5.8l4.6-2.9-4.6-2.9z" {...stroke} />
      </symbol>
      <symbol id="lp-send" viewBox="0 0 24 24">
        <path d="M20.5 3.5L10 14M20.5 3.5l-6.5 17-4-6.5-6.5-4 17-6.5z" {...stroke} />
      </symbol>
      <symbol id="lp-plus" viewBox="0 0 24 24">
        <path d="M12 5v14M5 12h14" {...stroke} strokeWidth={2.2} />
      </symbol>
      <symbol id="lp-flask" viewBox="0 0 24 24">
        <path d="M9.5 3.5h5M10.5 3.5v5.2L5 18.2a1.5 1.5 0 0 0 1.3 2.3h11.4a1.5 1.5 0 0 0 1.3-2.3l-5.5-9.5V3.5M7.6 14h8.8" {...stroke} />
      </symbol>
      <symbol id="lp-info" viewBox="0 0 24 24">
        <circle cx="12" cy="12" r="8.5" {...stroke} />
        <path d="M12 11v5" {...stroke} />
        <circle cx="12" cy="7.8" r="1.2" fill="currentColor" />
      </symbol>
      <symbol id="lp-calendar" viewBox="0 0 24 24">
        <rect x="4" y="5" width="16" height="15" rx="2" {...stroke} />
        <path d="M4 10h16M8.5 3v4M15.5 3v4" {...stroke} />
      </symbol>
      <symbol id="lp-chevron" viewBox="0 0 24 24">
        <path d="M9 6l6 6-6 6" {...stroke} />
      </symbol>
      <symbol id="lp-circle" viewBox="0 0 24 24">
        <circle cx="12" cy="12" r="8.5" {...stroke} strokeWidth={1.8} strokeDasharray="3 3" />
      </symbol>
      {/* Nora, the organizer: an illustrated, fictional AI host (dark bob, green sweater), as profiled in src/server/creative/types.ts. */}
      <symbol id="lp-av-nora" viewBox="0 0 48 48">
        <rect width="48" height="48" fill="#efedfb" />
        <circle cx="40" cy="8" r="14" fill="#a6f0cf" opacity=".55" />
        <path d="M9 48c1.2-9 7.3-13.5 15-13.5S37.8 39 39 48z" fill="#0b5d3f" />
        <path d="M19.5 35.4c1.2 2.6 2.7 3.8 4.5 3.8s3.3-1.2 4.5-3.8" fill="none" stroke="#a6f0cf" strokeWidth="1.6" strokeLinecap="round" />
        <rect x="21" y="27" width="6" height="7" rx="2.5" fill="#e8bea6" />
        <path d="M13.5 22.5c0-7.7 4.6-12.5 10.5-12.5s10.5 4.8 10.5 12.5v7.5c0 1-1 1.6-1.9 1.1l-1.6-.9V22H16.9v8.7l-1.6.9c-.9.5-1.8-.1-1.8-1.1z" fill="#1b1740" />
        <ellipse cx="24" cy="22.2" rx="6.6" ry="7.6" fill="#f2cfba" />
        <path d="M16.6 20.6c1.7-4.7 5.2-6.9 9.4-6.6 3.1.2 5.4 2 6.3 5.2-3.6.4-7.6-.6-10.4-2.6-1.6 2-3.3 3.3-5.3 4z" fill="#1b1740" />
        <circle cx="21.5" cy="22.8" r=".9" fill="#1b1740" />
        <circle cx="26.5" cy="22.8" r=".9" fill="#1b1740" />
        <path d="M22.3 26.1c1.1.8 2.3.8 3.4 0" fill="none" stroke="#9b5a48" strokeWidth="1" strokeLinecap="round" />
      </symbol>
      {/* Eli, the explainer: a name plate over a screen recording, no face (src/server/creative/types.ts). */}
      <symbol id="lp-av-eli" viewBox="0 0 48 48">
        <rect width="48" height="48" fill="#1b1740" />
        <rect x="7" y="9" width="34" height="23" rx="3" fill="#2a2559" stroke="#b8acf6" strokeWidth="1.2" />
        <path d="M11 15h14M11 19h10M11 23h12" stroke="#b8acf6" strokeWidth="1.6" strokeLinecap="round" opacity=".8" />
        <path d="M29 17.5l7.5 3.3-3.3 1 1.9 3.6-1.6.8-1.9-3.6-2.6 2.2z" fill="#a6f0cf" />
        <rect x="9" y="35" width="30" height="6" rx="3" fill="#4f3db8" />
        <path d="M13 38h12" stroke="#ffffff" strokeWidth="1.6" strokeLinecap="round" />
      </symbol>
    </svg>
  );
}
