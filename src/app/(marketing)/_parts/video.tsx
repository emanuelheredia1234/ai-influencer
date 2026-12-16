import { cx } from '@/ui';

/*
 * Drawings of the sample worked-example video, as the studio renders it
 * (src/server/creative/simulators.ts, worked_example; src/server/media/workers/draw.ts). They
 * are decorative: every line they show is repeated in real text next to them.
 */

/** The four caption lines of the 20-second storyboard, one per scene. */
export const STORYBOARD = [
  { time: '0–3 s', line: 'What needs to happen before Thursday dinner?' },
  { time: '3–8 s', line: 'Put dinner on the calendar first.' },
  { time: '8–14 s', line: 'Then put the grocery run one day earlier.' },
  { time: '14–20 s', line: 'Preview Monday Map and see the full $12 planner.' },
] as const;

export const DISCLOSURE = 'Ad for Monday Map • AI presenter';

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
const RULE = 'border-[#9aa1b2]';
/** The two writing lines of a grid cell (the `lp-ruled` utility in globals.css). */
const LINES = 'lp-ruled';

/**
 * Monday Map, page 4 (the weekly grid), drawn to the PDF's own geometry
 * (src/server/media/sample-pdf.ts): US Letter, table at x 54 / y 128 pt, columns 96 / 204 / 204 pt,
 * header 30 pt, rows 82 pt. Highlights and handwriting use the simulator's page fractions (GRID).
 *
 * `animated` plays the hero's storyboard; its still state is scene 2.
 */
export function PageDrawing({
  thursday = false,
  wednesday = false,
  tacos = false,
  tortillas = false,
  animated = false,
}: {
  thursday?: boolean;
  wednesday?: boolean;
  tacos?: boolean;
  tortillas?: boolean;
  animated?: boolean;
}) {
  return (
    <span className="@container relative block aspect-[612/792] overflow-hidden bg-white font-sans text-ink">
      <span className="absolute left-[8.82%] top-[5.4%] whitespace-nowrap font-display text-[length:3.6cqi] font-bold leading-none">Weekly grid</span>
      <span className="absolute inset-x-[8.82%] top-[10.35%] h-[max(1px,0.25cqi)] bg-violet" />
      <span className="absolute left-[8.82%] top-[12%] whitespace-nowrap text-[length:1.8cqi] leading-none text-slate">
        Week of: <span className="inline-block w-[30cqi] border-b border-(--lp-line-strong)" />
      </span>
      <span
        className={cx(
          'absolute left-[8.82%] top-[16.16%] grid h-[76.26%] w-[82.35%] grid-cols-[19.05%_40.475%_40.475%] grid-rows-[4.97%_repeat(7,minmax(0,1fr))] border',
          RULE,
        )}
      >
        {['Day', 'Dinner', 'Errands'].map((label) => (
          <span key={label} className="flex items-center bg-ink pl-[1.63cqi] text-[length:2.1cqi] font-bold leading-none text-white">
            {label}
          </span>
        ))}
        {DAYS.flatMap((day, index) => {
          const alt = index % 2 === 1 ? 'bg-mist' : '';
          return [
            <span key={day} className={cx('whitespace-nowrap border-t px-[1.63cqi] py-[1.6cqi] text-[length:2.1cqi] font-bold leading-none', RULE, alt)}>
              {day}
            </span>,
            <span key={`${day}-dinner`} className={cx('border-l border-t', RULE, LINES, alt)} />,
            <span key={`${day}-errands`} className={cx('border-l border-t', RULE, LINES, alt)} />,
          ];
        })}
      </span>
      <span className="absolute inset-x-0 top-[94.2%] whitespace-nowrap text-center text-[length:1.3cqi] leading-none text-slate">
        Monday Map · Edition 2 · Page 4 of 6
      </span>
      {thursday || animated ? (
        <Highlight className="left-[24.5%] top-[51%]" label="Thursday" shown={thursday} animation="motion-safe:animate-[lp-hl-thu_20s_linear_infinite]" animated={animated} />
      ) : null}
      {wednesday || animated ? (
        <Highlight className="left-[57.8%] top-[40.7%]" label="Wednesday" shown={wednesday} animation="motion-safe:animate-[lp-hl-wed_20s_linear_infinite]" animated={animated} />
      ) : null}
      {tacos || animated ? (
        <Hand className="left-[27%] top-[56.5%] text-[length:6.2cqi]" shown={tacos} animation="motion-safe:animate-[lp-hand-tacos_20s_linear_infinite]" animated={animated}>
          Tacos
        </Hand>
      ) : null}
      {tortillas || animated ? (
        <Hand className="left-[59.8%] top-[46.2%] text-[length:4.3cqi]" shown={tortillas} animation="motion-safe:animate-[lp-hand-tortillas_20s_linear_infinite]" animated={animated}>
          Pick up tortillas
        </Hand>
      ) : null}
    </span>
  );
}

function Highlight({ className, label, shown, animation, animated }: { className: string; label: string; shown: boolean; animation: string; animated: boolean }) {
  return (
    <span
      className={cx(
        'absolute z-[1] h-[10.4%] w-[33.3%] rounded-[0.8cqi] border-[length:0.5cqi] border-violet bg-violet/15',
        shown ? 'opacity-100' : 'opacity-0',
        animated && animation,
        className,
      )}
    >
      <span className="absolute -left-[0.5cqi] top-0 -translate-y-full whitespace-nowrap rounded-[1cqi_1cqi_1cqi_0] bg-violet px-[1.4cqi] py-[0.5cqi] text-[length:2.4cqi] font-bold leading-[1.2] text-white">
        {label}
      </span>
    </span>
  );
}

function Hand({ className, shown, animation, animated, children }: { className: string; shown: boolean; animation: string; animated: boolean; children: string }) {
  return (
    <span
      className={cx(
        'absolute z-[2] origin-[0_100%] -translate-y-[82%] -rotate-3 whitespace-nowrap font-normal italic leading-none text-(--lp-pen)',
        shown ? 'opacity-100' : 'opacity-0',
        animated && animation,
        className,
      )}
    >
      {children}
    </span>
  );
}

/**
 * Captions switch on their cue times with a hard cut, as the renderer burns them in
 * (src/server/media/workers/draw.ts): one caption at a time, never two half-faded ones.
 */
const CAPTION_ANIMATION = [
  'motion-safe:animate-[lp-cap-1_20s_step-end_infinite]',
  'motion-safe:animate-[lp-cap-2_20s_step-end_infinite]',
  'motion-safe:animate-[lp-cap-3_20s_step-end_infinite]',
  'motion-safe:animate-[lp-cap-4_20s_step-end_infinite]',
] as const;

/**
 * The phone in the hero, playing the worked example (B01) as rendered: the disclosure label and
 * Nora's name plate on every frame, the sample page, captions and the offer scene. Everything
 * inside is sized in em from the phone's font size, which is a 22nd of the phone's width.
 */
export function HeroPhone({ className }: { className?: string }) {
  return (
    <div
      className={cx(
        'relative z-[2] rounded-[2.7em] bg-[linear-gradient(150deg,#34306a_0%,var(--lp-ink-deep)_38%,#0d0b25_100%)] p-[0.55em] forced-colors:border-2 forced-colors:border-[CanvasText]',
        'shadow-[inset_0_0_0_1px_rgba(255,255,255,.09),inset_0_1px_0_rgba(255,255,255,.16),0_50px_90px_-30px_rgba(27,23,64,.55),0_18px_36px_-18px_rgba(27,23,64,.45)]',
        'before:absolute before:left-1/2 before:top-[1.05em] before:z-[5] before:h-[0.62em] before:w-[3.4em] before:-translate-x-1/2 before:rounded-[1em] before:bg-[#0d0b25]',
        className,
      )}
    >
      <div className="relative aspect-[9/18.4] overflow-hidden rounded-[2.2em] bg-white">
        <div className="absolute inset-0 bg-linear-to-b from-white to-wash font-sans">
          <div className="absolute inset-x-[0.95em] top-[6.4em] z-[1]">
            {/* Scenes 2 and 3 (and the still frame) push in on the page and centre it between the name plate and the caption, as the render fits it to that space. */}
            <div className="origin-[50%_0%] translate-y-[2.1em] scale-[1.08] overflow-hidden rounded-[0.7em] bg-white p-[0.2em] shadow-[0_0.35em_1.3em_rgba(27,23,64,.18),0_0_0_1px_rgba(27,23,64,.05)] motion-safe:animate-[lp-page-zoom_20s_cubic-bezier(.2,.8,.2,1)_infinite]">
              <PageDrawing thursday tacos animated />
            </div>
          </div>

          <div className="absolute inset-0 z-[3] flex flex-col items-center justify-center gap-[0.55em] bg-[radial-gradient(120%_70%_at_50%_40%,var(--color-ink-soft),var(--color-ink)_70%)] px-[1.4em] pb-[3em] text-center text-white opacity-0 motion-safe:animate-[lp-offer_20s_linear_infinite]">
            <span className="font-display text-[1.55em] font-bold leading-[1.1] tracking-[-0.02em]">Monday Map</span>
            <span className="text-[0.62em] text-lavender">Link in the post</span>
            <span className="mt-[0.3em] rounded-[2em] bg-violet px-[0.9em] py-[0.3em] text-[1.05em] font-bold leading-[1.2]">$12</span>
            <span className="mt-[0.4em] rounded-[0.7em] bg-mint px-[1.1em] py-[0.55em] text-[0.7em] font-bold leading-[1.2] text-ink">Preview Monday Map</span>
          </div>

          <div className="absolute inset-x-[0.95em] top-[2.35em] z-[4] flex flex-col items-start gap-[0.45em]">
            <span className="inline-block max-w-full whitespace-nowrap rounded-[2em] border border-white/55 bg-ink/90 px-[0.95em] py-[0.5em] text-[0.68em] font-bold leading-[1.25] text-white shadow-[0_0.15em_0.6em_rgba(0,0,0,.28)]">
              {DISCLOSURE}
            </span>
            <span className="relative inline-flex items-baseline gap-[0.55em] overflow-hidden rounded-[0.6em] bg-white/95 py-[0.42em] pl-[1em] pr-[0.75em] shadow-[0_0.12em_0.5em_rgba(0,0,0,.18)] before:absolute before:inset-y-0 before:left-0 before:w-[0.3em] before:bg-violet">
              <span className="text-[0.8em] font-bold leading-[1.2] text-ink">Nora</span>
              <span className="font-mono text-[0.5em] font-medium uppercase leading-[1.2] tracking-[0.06em] text-slate">Fictional AI host</span>
            </span>
          </div>

          <div className="absolute inset-x-[0.95em] bottom-[2.6em] z-[4] h-[4.2em]">
            {STORYBOARD.map((scene, index) => (
              <span
                key={scene.time}
                className={cx(
                  'absolute inset-x-0 bottom-0 rounded-[0.9em] bg-ink/88 px-[0.85em] py-[0.7em] text-center text-[0.74em] font-bold leading-[1.3] text-white',
                  index === 1 ? 'opacity-100' : 'opacity-0',
                  CAPTION_ANIMATION[index],
                )}
              >
                {scene.line}
              </span>
            ))}
          </div>

          <div className="absolute inset-x-[0.95em] bottom-[1.25em] z-[4] h-[0.24em] overflow-hidden rounded-[1em] bg-ink/14">
            <span className="block h-full w-full origin-left scale-x-[0.3] rounded-[inherit] bg-violet motion-safe:animate-[lp-grow-x_20s_linear_infinite]" />
          </div>
        </div>
      </div>
    </div>
  );
}

/** One storyboard frame (9:16), as the renderer draws it: disclosure, name plate, content, caption. */
export function StoryboardFrame({ scene }: { scene: 0 | 1 | 2 | 3 }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        '@container relative block aspect-[9/16] overflow-hidden rounded-xl shadow-[0_0_0_1px_rgba(255,255,255,.08),0_14px_26px_-14px_rgba(0,0,0,.6)]',
        scene === 3 ? 'bg-[radial-gradient(120%_70%_at_50%_40%,var(--color-ink-soft),var(--color-ink)_70%)]' : 'bg-linear-to-b from-white to-wash',
      )}
    >
      <span className="absolute left-[5cqi] top-[5cqi] z-[3] whitespace-nowrap rounded-[9cqi] bg-ink/90 px-[3.6cqi] py-[1.8cqi] font-sans text-[length:4.35cqi] font-bold leading-[1.2] text-white">
        {DISCLOSURE}
      </span>
      <span className="absolute left-[5cqi] top-[15.5cqi] z-[3] overflow-hidden rounded-[2.4cqi] bg-white py-[1.5cqi] pl-[4.6cqi] pr-[3.5cqi] font-sans text-[length:5cqi] font-bold leading-[1.2] text-ink shadow-[0_0.6cqi_2cqi_rgba(0,0,0,.15)] before:absolute before:inset-y-0 before:left-0 before:w-[1.4cqi] before:bg-violet">
        Nora
      </span>
      {scene === 3 ? (
        <span className="absolute inset-x-[6cqi] top-[30cqi] z-[2] flex flex-col items-center gap-[3cqi] text-center text-white">
          <span className="font-display text-[length:9cqi] font-bold leading-[1.1] tracking-[-0.02em]">Monday Map</span>
          <span className="rounded-[9cqi] bg-violet px-[5cqi] py-[2cqi] font-sans text-[length:6.5cqi] font-bold leading-none">$12</span>
          <span className="rounded-[3cqi] bg-mint px-[4cqi] py-[2.6cqi] font-sans text-[length:4.6cqi] font-bold leading-[1.2] text-ink">Preview Monday Map</span>
        </span>
      ) : (
        <span className="absolute inset-x-[6cqi] top-[30cqi] z-[1] overflow-hidden rounded-[3cqi] bg-white p-[1cqi] shadow-[0_2cqi_6cqi_rgba(27,23,64,.16)]">
          {scene === 0 ? (
            // Scene 1 shows a crop of the page: x .06–.94, y .10–.72 (GRID.crop).
            <span className="block aspect-[538.56/491.04] overflow-hidden">
              <span className="-mt-[14.706%] -ml-[6.818%] block w-[113.636%]">
                <PageDrawing />
              </span>
            </span>
          ) : scene === 1 ? (
            <PageDrawing thursday tacos />
          ) : (
            <PageDrawing wednesday tacos tortillas />
          )}
        </span>
      )}
      <span className="absolute inset-x-[6cqi] bottom-[9cqi] z-[3] rounded-[4cqi] bg-ink/88 px-[3.5cqi] py-[3cqi] text-center font-sans text-[length:5.4cqi] font-bold leading-[1.3] text-white">
        {STORYBOARD[scene].line}
      </span>
    </span>
  );
}
