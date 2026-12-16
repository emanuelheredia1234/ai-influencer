import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { appUrl } from '@/lib/env';
import { ideasOverview, REQUEST_KIND_LABEL } from '@/server/creation';
import {
  ActionForm,
  Callout,
  Card,
  Checkbox,
  ConfirmButton,
  EmptyState,
  FileField,
  LinkButton,
  PageHeader,
  Select,
  StatTiles,
  StatusChip,
  SubmitButton,
  TextArea,
  TextField,
} from '@/ui';
import { dismissThemeAction, groupRequestsAction, importRequestsAction, proposeConceptAction } from './actions';
import { ConceptCard } from './_parts/concept-card';
import { ImportResult } from './_parts/import-result';

export const metadata: Metadata = { title: 'Ideas' };

const KIND_OPTIONS = [
  { value: 'comment', label: 'Comments' },
  { value: 'support', label: 'Support questions' },
  { value: 'survey', label: 'Survey responses' },
  { value: 'interview', label: 'Interview notes' },
];

const ROUTE_OPTIONS = [
  { value: 'worksheet', label: 'Worksheet or template' },
  { value: 'software', label: 'Software (demo project)' },
];

/** Product creation: requests → themes → concept → private sample → demand → offer (REQUIREMENTS N1–N7). */
export default async function IdeasPage() {
  const ctx = await getPageCtx();
  const role = ctx.actor.role;
  const canEdit = role === 'owner' || role === 'editor';
  const isOwner = role === 'owner';
  const overview = await ideasOverview(ctx);
  const baseUrl = appUrl().replace(/\/$/, '');

  return (
    <>
      <PageHeader
        eyebrow="Product creation"
        title="Ideas"
        description="For when there is no product yet: group what people ask for, test one concept with a private sample, and release it as an offer only after demand shows."
      />
      <div className="space-y-4">
        <StatTiles
          tiles={[
            { label: 'Permitted requests', value: <span className="num">{overview.requests.permitted}</span>, evidence: 'observed' },
            { label: 'Themes', value: <span className="num">{overview.themes.length}</span> },
            { label: 'Concepts', value: <span className="num">{overview.concepts.length}</span> },
          ]}
        />

        {canEdit ? (
          <Card title="Collect requests" eyebrow="Step 1">
            <ActionForm action={importRequestsAction} resetOnSuccess aria-label="Import requests">
              <p className="text-sm text-slate">
                Paste comments, support questions or survey answers, one per line (or separated by blank lines), or upload a CSV with a “text” column. Names, emails and
                phone numbers are removed before anything is stored.
              </p>
              <TextArea name="pasted" label="Requests" rows={5} optional />
              <FileField name="csv" label="CSV file" accept=".csv,text/csv" hint="Columns: text, and optionally kind, source, permitted, name." optional />
              <div className="grid gap-4 sm:grid-cols-2">
                <Select name="kind" label="Kind" options={KIND_OPTIONS} defaultValue="comment" />
                <TextField name="sourceLabel" label="Source" hint="Where they came from, e.g. “November survey”." optional />
              </div>
              <Checkbox name="permitted" label="People gave permission for these requests to be used" hint="Requests without permission are stored without their text and never analysed." />
              {isOwner ? (
                <Checkbox name="keepOriginals" label="Also keep the original text (private file)" hint="Off by default. Only the cleaned text is used for analysis." />
              ) : null}
              <ImportResult />
              <div>
                <SubmitButton icon="upload" pendingLabel="Importing…">
                  Import and group
                </SubmitButton>
              </div>
            </ActionForm>
          </Card>
        ) : null}

        <Card title="Request themes" eyebrow="Step 2">
          <div className="space-y-4">
            <p className="text-sm text-slate">Grouped by the task people are trying to finish. Each theme lists the requests behind it.</p>
            {overview.requests.ungrouped > 0 ? (
              <Callout
                tone="info"
                title={`${overview.requests.ungrouped} request${overview.requests.ungrouped === 1 ? ' is' : 's are'} not in a theme yet`}
                action={
                  canEdit ? (
                    <ConfirmButton action={groupRequestsAction} title="Group the remaining requests?" body="The model groups them by task; nothing else changes." confirmLabel="Group" size="sm" variant="secondary">
                      Group now
                    </ConfirmButton>
                  ) : undefined
                }
              />
            ) : null}
            {overview.requests.notPermitted > 0 ? (
              <p className="text-sm text-slate">
                {overview.requests.notPermitted} request{overview.requests.notPermitted === 1 ? '' : 's'} without permission {overview.requests.notPermitted === 1 ? 'is' : 'are'} counted but not
                analysed.
              </p>
            ) : null}
            {overview.themes.length === 0 ? (
              <EmptyState variant="plain" icon="bulb" title="No themes yet">
                Import a few requests to see what people are trying to get done.
              </EmptyState>
            ) : (
              <ul className="space-y-3">
                {overview.themes.map(({ theme, evidence, requestCount, conceptId }) => (
                  <li key={theme.id} className="space-y-2 rounded-xl border border-line p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <h3 className="min-w-0 font-display text-base font-semibold text-ink [overflow-wrap:anywhere]">{theme.task}</h3>
                      <StatusChip status={theme.status} />
                    </div>
                    {theme.summary ? <p className="text-sm text-slate">{theme.summary}</p> : null}
                    <details>
                      <summary className="min-h-11 cursor-pointer py-2 text-sm font-medium text-violet">
                        {requestCount} request{requestCount === 1 ? '' : 's'}
                      </summary>
                      <ul className="space-y-2">
                        {evidence.map((e) => (
                          <li key={e.id} className="rounded-lg bg-mist px-3 py-2 text-sm">
                            <p className="text-xs text-slate">
                              {REQUEST_KIND_LABEL[e.kind]}
                              {e.sourceLabel ? ` · ${e.sourceLabel}` : ''}
                            </p>
                            <p className="text-ink [overflow-wrap:anywhere]">{e.text}</p>
                          </li>
                        ))}
                      </ul>
                    </details>
                    {conceptId ? (
                      <LinkButton href={`#concept-${conceptId}`} variant="quiet" size="sm">
                        See the concept card
                      </LinkButton>
                    ) : canEdit && theme.status === 'open' ? (
                      <div className="flex flex-wrap items-end gap-3">
                        <ActionForm action={proposeConceptAction.bind(null, theme.id)} aria-label={`Propose a concept for ${theme.task}`} className="flex flex-wrap items-end gap-3">
                          <Select name="route" label="Route" options={ROUTE_OPTIONS} defaultValue="worksheet" />
                          <SubmitButton size="sm" pendingLabel="Proposing…">
                            Propose a concept
                          </SubmitButton>
                        </ActionForm>
                        <ConfirmButton
                          action={dismissThemeAction.bind(null, theme.id)}
                          title="Set this theme aside?"
                          body="Its requests stay linked to it. You can still see it in the activity log."
                          confirmLabel="Set aside"
                          variant="quiet"
                          size="sm"
                        >
                          Set aside
                        </ConfirmButton>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>

        {overview.concepts.length === 0 ? (
          <Card title="Concepts" eyebrow="Step 3">
            <EmptyState variant="plain" icon="bulb" title="No concept yet">
              Propose a concept from a theme. It stays unvalidated until a private sample shows demand.
            </EmptyState>
          </Card>
        ) : (
          overview.concepts.map((card) => <ConceptCard key={card.concept.id} card={card} ctx={ctx} baseUrl={baseUrl} />)
        )}
      </div>
    </>
  );
}
