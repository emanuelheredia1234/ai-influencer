import type { Ctx } from '@/server/core';
import { listProductSamples, type ProductRecord } from '@/server/evidence';
import { ActionForm, Callout, Card, Checkbox, ConfirmButton, DataTable, Select, StatusChip, SubmitButton, TextField, Timestamp, type Column } from '@/ui';
import { grantOtherRightsAction, grantSamplePagesAction, revokeRightsAction } from './actions';

const KIND_LABEL: Record<string, string> = {
  sample_pages: 'Sample pages',
  voice: 'Voice',
  likeness: 'Likeness',
  music: 'Music',
  testimonial: 'Testimonial',
  asset: 'Asset',
  source: 'Source',
};

/** Rights grants (P3, E6, I2): sample pages, voice, likeness, music, testimonials. */
export async function RightsTab({ ctx, record }: { ctx: Ctx; record: ProductRecord }) {
  const tz = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const productId = record.product.id;
  const samples = await listProductSamples(ctx, productId);
  const pdf = record.sources.find((s) => s.source.role === 'file' && s.source.kind === 'pdf');
  const pageCount = pdf?.current?.pageCount ?? 0;
  type Grant = ProductRecord['rights'][number];

  const columns: Column<Grant>[] = [
    { key: 'kind', header: 'Right', primary: true, cell: (g) => KIND_LABEL[g.subjectType] ?? g.subjectType },
    { key: 'what', header: 'Covers', cell: (g) => (Array.isArray(g.detail.pages) ? `Pages ${(g.detail.pages as number[]).join(', ')}` : null) },
    { key: 'use', header: 'Allowed use', long: true, cell: (g) => g.allowedUse },
    { key: 'from', header: 'From', cell: (g) => `${g.grantor} (${g.source})` },
    { key: 'status', header: 'Status', cell: (g) => <StatusChip status={g.status} /> },
    { key: 'expires', header: 'Expires', cell: (g) => (g.expiresAt ? <Timestamp at={g.expiresAt} timeZone={tz} mode="date" /> : null) },
    {
      key: 'actions',
      header: 'Actions',
      actions: true,
      align: 'right',
      cell: (g) =>
        isOwner && g.status === 'active' ? (
          <ConfirmButton
            action={revokeRightsAction.bind(null, productId, g.id)}
            title="Revoke this right?"
            body="Public samples it covers become private, and every draft, page or campaign that depends on it is paused."
            confirmLabel="Revoke"
            confirmVariant="danger"
            variant="secondary"
            size="sm"
          >
            Revoke
          </ConfirmButton>
        ) : null,
    },
  ];

  return (
    <div className="space-y-4">
      <Card title="Rights on file" padded={false}>
        <DataTable caption="Rights grants for this product" columns={columns} rows={record.rights} rowKey={(g) => g.id} empty="No rights recorded. Nothing from the product file may appear in public." />
      </Card>
      <Card title="Sample images">
        {samples.length ? (
          <ul className="space-y-1">
            {samples.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-2">
                <StatusChip status={a.publicOk ? 'approved' : 'blocked'} label={a.publicOk ? 'Public' : 'Private'} /> {a.label}
                {a.width && a.height ? <span className="num text-sm text-slate">{a.width}×{a.height}</span> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-slate">None yet. Permitting sample pages renders them here.</p>
        )}
      </Card>
      {isOwner ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card title="Permit sample pages">
            {pageCount > 0 ? (
              <ActionForm action={grantSamplePagesAction} successMessage="Sample pages permitted and rendered." aria-label="Permit sample pages">
                <input type="hidden" name="productId" value={productId} />
                <fieldset>
                  <legend className="mb-2 font-medium">Pages that may be shown publicly</legend>
                  <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
                    {Array.from({ length: Math.min(pageCount, 60) }, (_, i) => i + 1).map((page) => (
                      <Checkbox key={page} name="pages[]" value={String(page)} label={`Page ${page}`} />
                    ))}
                  </div>
                </fieldset>
                <TextField name="grantor" label="Who holds the right" defaultValue={record.owner} required />
                <TextField name="source" label="How it was obtained" defaultValue="Owner confirmation" required />
                <TextField name="allowedUse" label="Allowed use" defaultValue="Public previews in videos and on the landing page" required />
                <div>
                  <SubmitButton icon="check" pendingLabel="Rendering…">
                    Permit pages
                  </SubmitButton>
                </div>
              </ActionForm>
            ) : (
              <Callout tone="info">Upload the product PDF first; sample pages come from it.</Callout>
            )}
          </Card>
          <Card title="Record another right">
            <ActionForm action={grantOtherRightsAction} successMessage="Right recorded." resetOnSuccess aria-label="Record another right">
              <input type="hidden" name="productId" value={productId} />
              <Select
                name="kind"
                label="Right"
                defaultValue="voice"
                options={[
                  { value: 'voice', label: 'Licensed voice' },
                  { value: 'likeness', label: 'Likeness release' },
                  { value: 'music', label: 'Cleared music' },
                  { value: 'testimonial', label: 'Verified testimonial with permission' },
                ]}
              />
              <TextField name="grantor" label="Who holds the right" required />
              <TextField name="source" label="How it was obtained" hint="License number, signed release, written permission." required />
              <TextField name="allowedUse" label="Allowed use" required />
              <TextField name="expiresOn" type="date" label="Expires" optional />
              <div>
                <SubmitButton variant="secondary" pendingLabel="Saving…">
                  Record right
                </SubmitButton>
              </div>
            </ActionForm>
          </Card>
        </div>
      ) : null}
    </div>
  );
}
