import type { ReactNode } from 'react';
import { cx } from './cx';
import { Icon } from './icon';

export interface NumberedStep {
  title: ReactNode;
  body?: ReactNode;
}

/** An ordered list of things to do or things that happen, each with a numbered marker. */
export function NumberedSteps({ steps, className }: { steps: NumberedStep[]; className?: string }) {
  return (
    <ol className={cx('space-y-4', className)}>
      {steps.map((step, index) => (
        <li key={index} className="flex gap-3">
          <span aria-hidden="true" className="num flex size-7 flex-none items-center justify-center rounded-full bg-wash text-sm font-medium text-violet">
            {index + 1}
          </span>
          <div className="min-w-0 pt-0.5">
            <p className="font-semibold leading-6 text-ink">{step.title}</p>
            {step.body ? <div className="mt-0.5 text-[0.9375rem] leading-6 text-slate">{step.body}</div> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

export type StepState = 'done' | 'current' | 'todo' | 'held' | 'failed';

export interface PipelineStep {
  label: string;
  state: StepState;
  /** A short line under the label: what happened, or why it stopped. */
  detail?: ReactNode;
}

const STATE_WORD: Record<StepState, string> = {
  done: 'Done',
  current: 'In progress',
  todo: 'Not started',
  held: 'On hold',
  failed: 'Failed',
};

const MARKER: Record<StepState, string> = {
  done: 'border-done bg-done text-white',
  current: 'border-violet bg-white text-violet',
  todo: 'border-line bg-white text-slate',
  held: 'border-held bg-held-tint text-held',
  failed: 'border-held bg-held text-white',
};

/**
 * Progress through a fixed pipeline (source → offer → script → render → export). A vertical
 * list on a phone, a row from 768 px. Each step's state is also written out for screen readers.
 */
export function Stepper({ steps, label = 'Progress', className }: { steps: PipelineStep[]; label?: string; className?: string }) {
  return (
    <ol aria-label={label} className={cx('flex flex-col gap-3 md:flex-row md:gap-0', className)}>
      {steps.map((step, index) => (
        <li
          key={step.label}
          aria-current={step.state === 'current' ? 'step' : undefined}
          data-state={step.state}
          className="relative flex min-w-0 flex-1 gap-3 md:flex-col md:gap-2 md:pr-4"
        >
          {index < steps.length - 1 ? (
            <span aria-hidden="true" className={cx('absolute left-7 right-0 top-3.5 hidden h-px md:block', step.state === 'done' ? 'bg-done' : 'bg-line')} />
          ) : null}
          <span className={cx('relative z-10 flex size-7 flex-none items-center justify-center rounded-full border-2', MARKER[step.state])}>
            {step.state === 'done' ? (
              <Icon name="check" size={14} />
            ) : step.state === 'held' ? (
              <Icon name="pause" size={14} />
            ) : step.state === 'failed' ? (
              <Icon name="close" size={14} />
            ) : (
              <span aria-hidden="true" className="num text-xs font-medium">
                {index + 1}
              </span>
            )}
          </span>
          <div className="min-w-0 pt-0.5 md:pt-0">
            <p className={cx('text-sm font-semibold leading-5', step.state === 'todo' ? 'text-slate' : 'text-ink')}>
              {step.label}
              <span className="sr-only"> ({STATE_WORD[step.state]})</span>
            </p>
            {step.detail ? <div className="text-sm leading-5 text-slate">{step.detail}</div> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}
