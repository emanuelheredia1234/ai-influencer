import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { formatMoney } from '@/lib/money';
import {
  BarRow,
  Button,
  Callout,
  Card,
  Chip,
  CopyButton,
  DarkPanel,
  DataTable,
  EmptyState,
  EvidenceLabel,
  ICON_NAMES,
  Icon,
  KeyValueRows,
  LinkButton,
  Meter,
  Money,
  NumberedSteps,
  PageHeader,
  Pagination,
  SampleBanner,
  Skeleton,
  SkeletonText,
  StatTiles,
  StatusChip,
  Stepper,
  Tabs,
  TextField,
  Timestamp,
  type Column,
} from '@/ui';
import { ConfirmDemo, FormDemo } from './form-demo';

export const metadata: Metadata = { title: 'Component gallery', robots: { index: false, follow: false } };

/*
 * Every design-system component on one page, filled with the blueprint's simulated "Monday
 * Map" figures. For development only: in a production build this route answers 404.
 */

interface FunnelRow {
  creative: string;
  views: number | null;
  clicks: number | null;
  sessions: number | null;
  starts: number | null;
  paid: number | null;
  refunds: number | null;
}

const funnel: FunnelRow[] = [
  { creative: 'Product tour', views: 18000, clicks: 300, sessions: 240, starts: 24, paid: 6, refunds: 1 },
  { creative: 'Worked example', views: 6000, clicks: 200, sessions: 160, starts: 26, paid: 10, refunds: 0 },
  { creative: 'Skeptic (not released)', views: null, clicks: null, sessions: null, starts: null, paid: null, refunds: null },
];
const funnelTotal: FunnelRow[] = [{ creative: 'Tracked total', views: 24000, clicks: 500, sessions: 400, starts: 50, paid: 16, refunds: 1 }];

const count = (value: number | null) => (value === null ? null : value.toLocaleString('en-US'));

const funnelColumns: Column<FunnelRow>[] = [
  { key: 'creative', header: 'Creative', primary: true, cell: (row) => row.creative },
  { key: 'views', header: 'Views', numeric: true, cell: (row) => count(row.views) },
  { key: 'clicks', header: 'Clicks', numeric: true, cell: (row) => count(row.clicks) },
  { key: 'sessions', header: 'Sessions', numeric: true, cell: (row) => count(row.sessions) },
  { key: 'starts', header: 'Starts', numeric: true, cell: (row) => count(row.starts) },
  { key: 'paid', header: 'Paid', numeric: true, cell: (row) => count(row.paid) },
  { key: 'refunds', header: 'Refunds', numeric: true, cell: (row) => count(row.refunds) },
];

interface QueueRow {
  id: string;
  status: string;
  title: string;
  body: string;
  action: string;
}

const queue: QueueRow[] = [
  {
    id: 'a',
    status: 'held',
    title: 'Price mismatch',
    body: 'The approved planner is $12. The new checkout preview says $15. Two drafts mention the old price.',
    action: 'Review evidence',
  },
  {
    id: 'b',
    status: 'review',
    title: 'Next video test',
    body: 'Worked examples earned $98.50 after direct costs. Review one new storyboard before paying for a render.',
    action: 'Open storyboard',
  },
  {
    id: 'c',
    status: 'done',
    title: 'Two orders left unassigned',
    body: 'The ledger includes both paid orders. The system found no supported source link for either purchase.',
    action: 'Check attribution',
  },
];

const queueColumns: Column<QueueRow>[] = [
  { key: 'title', header: 'Item', primary: true, cell: (row) => row.title },
  { key: 'status', header: 'Status', cell: (row) => <StatusChip status={row.status} /> },
  { key: 'body', header: 'What happened', long: true, cell: (row) => row.body },
  {
    key: 'action',
    header: 'Action',
    actions: true,
    align: 'right',
    cell: (row) => (
      <LinkButton href="/ui-kit" variant="secondary" size="sm">
        {row.action}
      </LinkButton>
    ),
  },
];

const usd = (minor: number) => formatMoney(minor, 'USD');

const STATUS_SAMPLES = [
  'on_hold',
  'failed',
  'unclear',
  'awaiting_approval',
  'needs_review',
  'stale',
  'approved',
  'paid',
  'verified',
  'draft',
  'queued',
  'exported',
  'cancelled',
];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-8">
      <h2 className="eyebrow mb-3 border-b border-line pb-1 text-slate">{title}</h2>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

export default function UiKitPage() {
  if (process.env.NODE_ENV === 'production') notFound();
  const now = new Date('2026-12-16T16:05:00Z');

  return (
    <div className="min-h-dvh">
      <SampleBanner />
      <main className="mx-auto w-full max-w-6xl px-4 pb-16 pt-5 sm:px-6 md:px-8 md:pt-8">
        <PageHeader
          back={{ href: '/app', label: 'Console' }}
          eyebrow="Design system"
          title="Component gallery"
          chip={<Chip>Development only</Chip>}
          description="Every component from src/ui with the blueprint's simulated Monday Map figures. Resize the window to 360 px to check the phone layout."
          actions={
            <>
              <LinkButton href="/ui-kit" variant="secondary">
                Secondary
              </LinkButton>
              <LinkButton href="/ui-kit" icon="plus">
                Primary action
              </LinkButton>
            </>
          }
        />

        <Tabs
          label="Gallery sections"
          current="/ui-kit"
          items={[
            { href: '/ui-kit', label: 'Overview' },
            { href: '/ui-kit?tab=claims', label: 'Claims', count: 4 },
            { href: '/ui-kit?tab=sources', label: 'Sources', count: 2 },
            { href: '/ui-kit?tab=rights', label: 'Rights' },
          ]}
        />

        <Section title="Stat tiles">
          <StatTiles
            tiles={[
              { label: 'After listed costs', value: <Money minor={13230} />, hint: 'Before taxes and labor', tone: 'dark', evidence: 'observed' },
              { label: 'Paid orders', value: '18', hint: '16 linked to a source', evidence: 'observed' },
              { label: 'Full refunds', value: '1', evidence: 'observed' },
              { label: 'Orders linked', value: '88.9%', hint: '16 of 18', evidence: 'modeled' },
            ]}
          />
          <StatTiles
            tiles={[
              { label: 'Views', value: '24,000', evidence: 'self_reported' },
              { label: 'Visits', value: null, hint: 'No landing page access', evidence: 'unknown' },
              { label: 'Unused budget', value: <Money minor={3900} />, tone: 'wash' },
            ]}
          />
        </Section>

        <Section title="Data table: stacked on a phone">
          <Card title="Owner queue" padded={false}>
            <DataTable caption="Owner queue" columns={queueColumns} rows={queue} rowKey={(row) => row.id} />
            <Pagination shown={3} total={12} noun="items" nextHref="/ui-kit?limit=6" />
          </Card>
          <Card title="Funnel per creative" eyebrow="Stacked" padded={false}>
            <DataTable caption="Funnel per creative" columns={funnelColumns} rows={funnel} footer={funnelTotal} rowKey={(row) => row.creative} />
          </Card>
        </Section>

        <Section title="Data table: sideways scroll inside its card">
          <Card title="Funnel per creative" eyebrow="Scroll" padded={false}>
            <DataTable
              caption="Funnel per creative, scrolling"
              mobile="scroll"
              columns={funnelColumns}
              rows={funnel}
              footer={funnelTotal}
              rowKey={(row) => row.creative}
            />
          </Card>
          <Card title="Empty table" padded={false}>
            <DataTable
              caption="Empty"
              columns={funnelColumns}
              rows={[]}
              rowKey={(row) => row.creative}
              empty={
                <EmptyState variant="plain" icon="chart" title="No tracked creatives yet">
                  Publish a creative with a tracked link and its funnel appears here.
                </EmptyState>
              }
            />
          </Card>
        </Section>

        <Section title="Chips and evidence labels">
          <Card>
            <div className="flex flex-wrap gap-2">
              <Chip tone="held">Held</Chip>
              <Chip tone="review">Review</Chip>
              <Chip tone="done">Done</Chip>
              <Chip>Neutral</Chip>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {STATUS_SAMPLES.map((status) => (
                <StatusChip key={status} status={status} />
              ))}
            </div>
            <div className="mt-4 flex flex-wrap gap-x-5 gap-y-2">
              <EvidenceLabel kind="observed" />
              <EvidenceLabel kind="self_reported" />
              <EvidenceLabel kind="modeled" />
              <EvidenceLabel kind="unknown" />
            </div>
            <div className="mt-3 space-y-1">
              <EvidenceLabel kind="modeled" explain />
            </div>
          </Card>
        </Section>

        <Section title="Buttons">
          <Card>
            <div className="flex flex-wrap items-center gap-2">
              <Button>Primary</Button>
              <Button variant="secondary">Secondary</Button>
              <Button variant="quiet">Quiet</Button>
              <Button variant="danger">Danger</Button>
              <Button pending pendingLabel="Saving…">
                Save
              </Button>
              <Button disabled>Disabled</Button>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button size="sm" icon="upload">
                Small with icon
              </Button>
              <LinkButton href="/ui-kit" variant="secondary" size="sm" external>
                External link
              </LinkButton>
              <CopyButton value="https://example.test/go/mm-b03" label="Copy link" />
              <ConfirmDemo />
            </div>
          </Card>
        </Section>

        <Section title="Callouts">
          <Callout tone="held" title="Price copy is suppressed" action={<LinkButton href="/ui-kit" size="sm">Review evidence</LinkButton>}>
            The file says $12 and the checkout says $15. Drafts that state the price are on hold until you choose one.
          </Callout>
          <Callout tone="warning" title="The order feed has been quiet for 3 days">
            Sales-based recommendations are off until an order arrives or you confirm that no sales happened.
          </Callout>
          <Callout tone="info" title="Preview only">
            Building a preview publishes nothing and changes no price.
          </Callout>
          <Callout tone="success" title="Export approved">
            The package is ready to download. It stays marked exported until someone verifies the post.
          </Callout>
        </Section>

        <Section title="Bars and meters">
          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="Contribution before shared expenses">
              <BarRow label="Worked example" value={9850} max={9850} display={<Money minor={9850} />} note="$120 sales − $6.50 fees − $15 production" />
              <BarRow label="Product tour" value={4110} max={9850} display={<Money minor={4110} />} tone="lavender" note="$72 sales − $12 refunded − $3.90 fees − $15 production" />
              <BarRow label="Skeptic" value={null} max={9850} display={null} note="Not released" />
            </Card>
            <Card title="Budget">
              <Meter
                label="Operating limit, December 2026"
                max={9900}
                format={usd}
                remainderLabel="Uncommitted"
                segments={[
                  { label: 'Fixed tools', value: 3000 },
                  { label: '12 finished clips', value: 3000 },
                ]}
              />
              <Meter
                className="mt-6"
                label="A plan that does not fit"
                max={9900}
                format={usd}
                segments={[
                  { label: 'Fixed tools', value: 3000 },
                  { label: 'Planned work', value: 13500, tone: 'held' },
                ]}
              />
            </Card>
          </div>
        </Section>

        <Section title="Facts, steps and progress">
          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="Offer">
              <KeyValueRows
                rows={[
                  { label: 'Product', value: 'Monday Map', hint: 'Monday Map.pdf, edition 2' },
                  { label: 'Price', value: <Money minor={1200} />, hint: <EvidenceLabel kind="observed" /> },
                  { label: 'Renewal terms', value: null },
                  { label: 'Last checked', value: <Timestamp at={now} timeZone="America/Denver" /> },
                  { label: 'Relative', value: <Timestamp at={new Date('2026-12-16T13:05:00Z')} timeZone="America/Denver" mode="relative" now={now} /> },
                ]}
              />
            </Card>
            <Card title="What happens next">
              <NumberedSteps
                steps={[
                  { title: 'Read the sources', body: 'The studio reads the PDF and the checkout page as data.' },
                  { title: 'Review the claims', body: 'You approve, rewrite or remove each statement.' },
                  { title: 'Approve the script', body: 'An approval belongs to one version.' },
                ]}
              />
            </Card>
          </div>
          <Card title="Campaign preview">
            <Stepper
              label="Preview progress"
              steps={[
                { label: 'Sources', state: 'done', detail: '2 read' },
                { label: 'Offer', state: 'done' },
                { label: 'Script', state: 'current', detail: 'Drafting' },
                { label: 'Render', state: 'held', detail: 'Waiting for budget' },
                { label: 'Export', state: 'todo' },
              ]}
            />
          </Card>
        </Section>

        <Section title="Form">
          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="ActionForm with fields">
              <FormDemo />
            </Card>
            <Card title="A field with an error" tone="wash">
              <TextField name="email" type="email" label="Email" defaultValue="not-an-email" error="Enter a valid email address." hint="We only use it to sign you in." />
            </Card>
          </div>
        </Section>

        <Section title="Panels and empty states">
          <div className="grid gap-4 lg:grid-cols-2">
            <DarkPanel eyebrow="Decision for next week" title="Repeat the worked example">
              <p className="text-[0.9375rem] leading-6 text-white">
                Worked examples converted <span className="text-mint">6.25%</span> of tracked sessions against 2.5% for product tours. The samples are small, so treat the
                gap as a direction.
              </p>
              <p className="mt-2 text-sm leading-5 text-lavender">16 linked orders. Two unlinked orders are not in this comparison.</p>
            </DarkPanel>
            <EmptyState icon="megaphone" title="No campaigns yet" action={<LinkButton href="/ui-kit">New campaign</LinkButton>}>
              A campaign pairs one offer with one presenter. Start from a product.
            </EmptyState>
          </div>
          <Card title="Loading stand-ins">
            <Skeleton className="mb-3 h-8 w-48" />
            <SkeletonText lines={3} />
          </Card>
        </Section>

        <Section title="Money">
          <Card>
            <KeyValueRows
              rows={[
                { label: 'An amount', value: <Money minor={13230} /> },
                { label: 'Zero', value: <Money minor={0} /> },
                { label: 'Missing', value: <Money minor={null} missingLabel="No order feed connected" /> },
                { label: 'A refund', value: <Money minor={-1200} /> },
                { label: 'A difference', value: <Money minor={1245} sign="always" /> },
                { label: 'Yen', value: <Money minor={1800} currency="JPY" /> },
              ]}
            />
          </Card>
        </Section>

        <Section title="Icons">
          <Card>
            <ul className="grid grid-cols-3 gap-3 sm:grid-cols-6 lg:grid-cols-9">
              {ICON_NAMES.map((name) => (
                <li key={name} className="flex flex-col items-center gap-1 text-ink">
                  <Icon name={name} size={24} />
                  <span className="num text-[0.6875rem] text-slate">{name}</span>
                </li>
              ))}
            </ul>
          </Card>
        </Section>
      </main>
    </div>
  );
}
