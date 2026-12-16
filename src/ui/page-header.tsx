import Link from 'next/link';
import type { ReactNode } from 'react';
import { cx } from './cx';
import { Icon } from './icon';

/** Small uppercase label in the mono face, above a title or over a group of things. */
export function Eyebrow({
  children,
  tone = 'slate',
  className,
  as: Tag = 'p',
}: {
  children: ReactNode;
  /** `slate` on light surfaces, `lavender` or `mint` on dark ones. */
  tone?: 'slate' | 'violet' | 'lavender' | 'mint';
  className?: string;
  as?: 'p' | 'span' | 'div' | 'h2' | 'h3';
}) {
  const color = { slate: 'text-slate', violet: 'text-violet', lavender: 'text-lavender', mint: 'text-mint' }[tone];
  return <Tag className={cx('eyebrow', color, className)}>{children}</Tag>;
}

export interface PageHeaderProps {
  /** The page's one `<h1>`. */
  title: ReactNode;
  /** Section name above the title, e.g. "Products". */
  eyebrow?: ReactNode;
  /** One or two plain sentences: what this page is for. */
  description?: ReactNode;
  /** Buttons for the page's main actions. They wrap under the title on a phone. */
  actions?: ReactNode;
  /** Link back to the parent list, shown above the title. */
  back?: { href: string; label: string };
  /** A status chip shown next to the title. */
  chip?: ReactNode;
  className?: string;
}

/** The top of every console page: where you are, what it is, and what you can do. */
export function PageHeader({ title, eyebrow, description, actions, back, chip, className }: PageHeaderProps) {
  return (
    <header className={cx('mb-6', className)}>
      {back ? (
        <Link
          href={back.href}
          className="-ml-1 mb-2 inline-flex min-h-11 items-center gap-1 rounded-md pr-2 text-sm font-medium text-violet hover:underline pointer-fine:min-h-8"
        >
          <Icon name="chevronLeft" size={16} />
          {back.label}
        </Link>
      ) : null}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          {eyebrow ? <Eyebrow className="mb-1">{eyebrow}</Eyebrow> : null}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <h1 className="text-2xl font-semibold leading-8 text-ink [overflow-wrap:anywhere] sm:text-[1.75rem] sm:leading-9">{title}</h1>
            {chip}
          </div>
          {description ? <p className="mt-2 max-w-2xl text-[0.9375rem] leading-6 text-slate">{description}</p> : null}
        </div>
        {actions ? <div className="flex flex-none flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
    </header>
  );
}
