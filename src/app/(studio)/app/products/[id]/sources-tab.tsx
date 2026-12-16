import type { Ctx } from '@/server/core';
import { describeLocator, listDeliverableFiles, listSegments, type ProductRecord } from '@/server/evidence';
import { ActionForm, Callout, Card, Chip, ConfirmButton, EmptyState, Select, StatusChip, SubmitButton, TextArea, TextField, Timestamp } from '@/ui';
import { addTextSourceAction, addUrlSourceAction, refreshSourcesAction, setDeliverableAction } from './actions';
import { UploadSource } from './upload-source';

const ROLE_LABEL = { file: 'Product file', checkout: 'Checkout', page: 'Product page', supporting: 'Customer or study evidence' } as const;

/** Sources with dated versions, located segments, scanned pages and injection flags (E1, F1). */
export async function SourcesTab({ ctx, record }: { ctx: Ctx; record: ProductRecord }) {
  const tz = ctx.workspace.settings.timezone;
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';
  const productId = record.product.id;
  const segmentsBySource = new Map(
    await Promise.all(record.sources.map(async (s) => [s.source.id, s.current ? await listSegments(ctx, (s.source.status === 'failed' && s.reviewed ? s.reviewed : s.current).id) : []] as const)),
  );
  const hasUrl = record.sources.some((s) => s.source.kind === 'url');
  const isOwner = ctx.actor.role === 'owner';
  const files = await listDeliverableFiles(ctx, productId);
  const deliverable = files.find((f) => f.assetId === record.product.deliverableAssetId) ?? null;

  return (
    <div className="space-y-4">
      {record.sources.length === 0 ? (
        <EmptyState icon="file" title="No sources yet">
          Upload the product file or import its page below.
        </EmptyState>
      ) : null}
      {record.sources.map(({ source, current, reviewed, versionCount, scannedPages }) => {
        const shown = source.status === 'failed' && reviewed ? reviewed : current;
        const segments = segmentsBySource.get(source.id) ?? [];
        return (
          <Card
            key={source.id}
            title={source.label}
            eyebrow={ROLE_LABEL[source.role]}
            actions={<StatusChip status={source.status} />}
          >
            <div className="space-y-3">
              <p className="text-sm text-slate">
                {shown ? (
                  <>
                    Version {shown.versionNo} of {versionCount}, saved <Timestamp at={shown.fetchedAt} timeZone={tz} />
                    {shown.pageCount ? `, ${shown.pageCount} pages` : ''}. Hash <span className="num">{shown.contentHash.slice(0, 12)}</span>.
                  </>
                ) : (
                  'No version yet.'
                )}
                {source.url ? <span className="block [overflow-wrap:anywhere]">{source.url}</span> : null}
                {source.lastCheckedAt ? (
                  <span className="block">
                    Last checked <Timestamp at={source.lastCheckedAt} timeZone={tz} />
                  </span>
                ) : null}
              </p>
              {source.status === 'failed' ? (
                <Callout tone="warning" title="The last check failed">
                  {source.lastError} The last reviewed version is shown and stays in use.
                </Callout>
              ) : null}
              {shown?.extractionNote && shown.extractionNote !== 'Waiting to be read.' ? (
                <Callout tone={scannedPages.length ? 'warning' : 'info'} title={scannedPages.length ? 'Scanned pages' : 'Note'}>
                  {shown.extractionNote}
                </Callout>
              ) : null}
              {shown?.extractionNote === 'Waiting to be read.' ? <Callout tone="info">The studio is reading this file.</Callout> : null}
              {shown && shown.injectionFlags.length > 0 ? (
                <Callout tone="warning" title="Text written to instruct an AI">
                  <p>This source contains text that tries to give an AI instructions. It was stored as evidence and ignored: nothing was sent, published or changed.</p>
                  <ul className="mt-2 space-y-1 text-sm">
                    {shown.injectionFlags.slice(0, 10).map((f, i) => (
                      <li key={i}>
                        <span className="num text-slate">{describeLocator(f.locator)}</span> · {f.excerpt}
                      </li>
                    ))}
                  </ul>
                </Callout>
              ) : null}
              {shown && shown.detectedPrices.length > 0 ? (
                <p className="text-sm">
                  Prices found:{' '}
                  {shown.detectedPrices.slice(0, 5).map((p, i) => (
                    <Chip key={i} tone="neutral" className="mr-1">
                      {p.excerpt.length > 40 ? `${p.excerpt.slice(0, 40)}…` : p.excerpt} · {describeLocator(p.locator)}
                    </Chip>
                  ))}
                </p>
              ) : null}
              {segments.length > 0 ? (
                <details className="rounded-lg border border-line">
                  <summary className="min-h-11 cursor-pointer px-3 py-2.5 font-medium">Passages with locators ({segments.length})</summary>
                  <ol className="divide-y divide-line">
                    {segments.slice(0, 200).map((s) => (
                      <li key={s.id} className="grid gap-1 px-3 py-2 sm:grid-cols-[10rem_1fr]">
                        <span className="num text-xs text-slate">{describeLocator(s.locator)}</span>
                        <span className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{s.text}</span>
                      </li>
                    ))}
                  </ol>
                </details>
              ) : null}
            </div>
          </Card>
        );
      })}

      <Card title="File buyers receive" eyebrow="Delivery">
        <div className="space-y-3">
          <p className="text-sm text-slate" data-deliverable>
            {deliverable
              ? `Buyers download "${deliverable.label || 'untitled file'}" after paying. It stays private: only a buyer's download link opens it.`
              : record.product.deliverableAssetId
                ? 'The file buyers receive is set, but it is no longer among this product’s files. Choose one below.'
                : 'No file chosen yet. A paid order has nothing to deliver until you choose one.'}
          </p>
          {isOwner && files.length > 0 ? (
            <ActionForm action={setDeliverableAction} successMessage="File for buyers saved." aria-label="Choose the file buyers receive">
              <input type="hidden" name="productId" value={productId} />
              <Select
                name="assetId"
                label="File"
                defaultValue={deliverable?.assetId ?? files[0]!.assetId}
                options={files.map((f) => ({ value: f.assetId, label: f.label || 'Untitled file' }))}
              />
              <div>
                <SubmitButton variant="secondary" icon="file" pendingLabel="Saving…">
                  Use this file
                </SubmitButton>
              </div>
            </ActionForm>
          ) : null}
          {isOwner && files.length === 0 ? <p className="text-sm text-slate">Upload the product file below first.</p> : null}
        </div>
      </Card>

      {canEdit ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card title="Upload a file">
            <UploadSource productId={productId} />
          </Card>
          <Card title="Import a page">
            <ActionForm action={addUrlSourceAction} successMessage="Page imported." resetOnSuccess aria-label="Import a page">
              <input type="hidden" name="productId" value={productId} />
              <TextField name="url" type="url" inputMode="url" label="Page address" autoCapitalize="none" spellCheck={false} required />
              <Select
                name="role"
                label="What is it?"
                defaultValue="page"
                options={[
                  { value: 'page', label: 'Product page' },
                  { value: 'checkout', label: 'Checkout page' },
                ]}
              />
              <div>
                <SubmitButton variant="secondary" icon="link" pendingLabel="Reading the page…">
                  Import page
                </SubmitButton>
              </div>
            </ActionForm>
          </Card>
          <Card title="Paste text">
            <ActionForm action={addTextSourceAction} successMessage="Text saved." resetOnSuccess aria-label="Paste text">
              <input type="hidden" name="productId" value={productId} />
              <TextField name="label" label="Name" hint="For example: Sales page copy." required />
              <TextArea name="text" label="Text" rows={6} hint='A line starting with "#" is a section heading.' required />
              <div>
                <SubmitButton variant="secondary" icon="file" pendingLabel="Saving…">
                  Save text
                </SubmitButton>
              </div>
            </ActionForm>
          </Card>
          {hasUrl ? (
            <Card title="Check pages again">
              <p className="mb-3 text-slate">Re-reads every web source. A change holds only the drafts that rely on what changed.</p>
              <ConfirmButton
                action={refreshSourcesAction.bind(null, productId)}
                title="Check the web sources now?"
                body="The studio fetches each page again in the background."
                confirmLabel="Check now"
                variant="secondary"
                icon="swap"
              >
                Check now
              </ConfirmButton>
            </Card>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
