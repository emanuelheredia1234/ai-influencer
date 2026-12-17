import type { Metadata } from 'next';
import Link from 'next/link';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import type { Ctx } from '@/server/core';
import {
  characterRevisionLabel,
  FICTIONAL_BADGE,
  listAssignments,
  listPresenters,
  lookDraftOf,
  lookOf,
  presenterRights,
  PRESENTER_TEMPLATES,
  type Assignment,
  type PresenterSummary,
} from '@/server/creative';
import { listProducts } from '@/server/evidence';
import {
  ActionForm,
  Callout,
  Card,
  Checkbox,
  Chip,
  ConfirmButton,
  DataTable,
  EmptyState,
  KeyValueRows,
  LinkButton,
  PageHeader,
  Select,
  StatusChip,
  SubmitButton,
  TextArea,
  TextField,
  Timestamp,
  type Column,
} from '@/ui';
import {
  approveCharacterAction,
  createFromTemplateAction,
  decideAssignmentAction,
  proposePresentersAction,
  retirePresenterAction,
  saveAssignmentAction,
  saveCharacterRevisionAction,
} from './actions';
import { ProposalResult } from './proposal-result';

export const metadata: Metadata = { title: 'Presenters' };

const CHANNEL_LABEL = { tiktok: 'TikTok', instagram: 'Instagram', youtube: 'YouTube Shorts', owned_web: 'Own website', email: 'Email' } as const;

async function PresenterCard({ ctx, presenter, open }: { ctx: Ctx; presenter: PresenterSummary; open: boolean }) {
  const tz = ctx.workspace.settings.timezone;
  const isOwner = ctx.actor.role === 'owner';
  const canEdit = isOwner || ctx.actor.role === 'editor';
  const latest = presenter.latest;
  const rights = latest ? await presenterRights(ctx, presenter, latest) : null;
  const needsApproval = latest && latest.status === 'draft';
  // A realistic look is approved on the presenter's page, with the likeness attestation.
  const realistic = latest ? lookOf(latest) ?? lookDraftOf(latest) : null;
  const approvedLook = presenter.current ? lookOf(presenter.current) : null;
  const { presenterVideo: _look, presenterVideoDraft: _draft, ...otherSettings } = latest?.renderingSettings ?? {};

  return (
    <Card
      eyebrow={`${presenter.code} · ${presenter.tagline || presenter.archetype}`}
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          {presenter.name}
          {presenter.isFictional ? <Chip tone="neutral">{FICTIONAL_BADGE}</Chip> : <Chip tone="review">Licensed likeness</Chip>}
        </span>
      }
      actions={<StatusChip status={presenter.status} />}
    >
      <KeyValueRows
        rows={[
          { label: 'Viewer sees', value: presenter.viewerSees || null },
          { label: 'When to test', value: presenter.whenToTest || null },
          { label: 'Approved revision', value: presenter.current ? characterRevisionLabel(presenter.name, presenter.current.revisionNo) : 'None yet' },
          {
            label: 'Latest revision',
            value: latest ? (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                {characterRevisionLabel(presenter.name, latest.revisionNo)} <StatusChip status={latest.status} />
              </span>
            ) : null,
          },
          {
            label: 'Look',
            value: approvedLook
              ? `Realistic fictional AI person (${approvedLook.provider === 'simulator' ? 'simulated' : approvedLook.provider === 'xai' ? 'Grok (xAI)' : 'Higgsfield'}): the same face in every video.`
              : realistic
                ? 'A realistic look is in progress on the latest revision.'
                : 'Drawn name card: captions over the page, no face.',
          },
          {
            label: 'Rights',
            value: rights
              ? rights.problems.length
                ? rights.problems.join(' ')
                : rights.needsVoiceGrant || rights.needsLikenessGrant
                  ? 'Active grants on record for the voice and likeness.'
                  : 'Fictional host with captions: no voice or likeness grant needed.'
              : null,
          },
        ]}
      />
      <div className="mt-4 flex flex-wrap gap-2">
        {needsApproval && realistic ? (
          <LinkButton href={`/app/presenters/${presenter.id}#review`} variant={isOwner ? 'primary' : 'secondary'}>
            {isOwner ? 'Review and approve the look' : 'See the realistic look'}
          </LinkButton>
        ) : null}
        {isOwner && needsApproval && !realistic ? (
          <ConfirmButton
            action={approveCharacterAction.bind(null, latest.id)}
            title={`Approve ${characterRevisionLabel(presenter.name, latest.revisionNo)}?`}
            body="Campaigns can then render videos with this character. Any later change to the likeness or voice needs a fresh review."
            confirmLabel="Approve character"
            confirmVariant="primary"
            variant="primary"
            disabled={Boolean(rights?.problems.length)}
          >
            Approve character
          </ConfirmButton>
        ) : null}
        <Link
          href={open ? '/app/presenters' : `/app/presenters?presenter=${presenter.id}`}
          className="inline-flex min-h-11 items-center rounded-lg px-3 text-sm text-violet hover:bg-wash"
        >
          {open ? 'Close the editor' : canEdit ? 'Edit character' : 'Show character'}
        </Link>
        {presenter.isFictional ? (
          <Link href={`/app/presenters/${presenter.id}`} className="inline-flex min-h-11 items-center rounded-lg px-3 text-sm text-violet hover:bg-wash">
            Realistic look
          </Link>
        ) : null}
        {isOwner && presenter.status !== 'retired' ? (
          <ConfirmButton
            action={retirePresenterAction.bind(null, presenter.id)}
            title={`Retire ${presenter.name}?`}
            body="No new campaign can choose this presenter. Existing campaigns and their records stay."
            confirmLabel="Retire"
            confirmVariant="danger"
            variant="quiet"
          >
            Retire
          </ConfirmButton>
        ) : null}
      </div>
      {open && latest ? (
        <div className="mt-4 border-t border-line pt-4">
          <p className="mb-3 text-sm text-slate">
            Editing saves {characterRevisionLabel(presenter.name, latest.revisionNo + 1)} as a draft. Written <Timestamp at={latest.createdAt} timeZone={tz} mode="date" />.
          </p>
          <ActionForm action={saveCharacterRevisionAction} successMessage="Saved as a new character revision. It needs the owner's approval." className="flex flex-col gap-4">
            <input type="hidden" name="presenterId" value={presenter.id} />
            {realistic ? (
              <>
                <input type="hidden" name="appearance" value={latest.appearance} />
                <TextArea
                  name="appearanceShown"
                  label="Appearance"
                  defaultValue={latest.appearance}
                  rows={3}
                  readOnly
                  hint="Part of the realistic look: change it with “Start again” on the presenter’s page."
                />
              </>
            ) : (
              <TextArea name="appearance" label="Appearance" defaultValue={latest.appearance} rows={3} maxLength={600} disabled={!canEdit} />
            )}
            <TextArea name="voiceStyle" label="Voice and style" defaultValue={latest.voiceStyle} rows={3} maxLength={600} disabled={!canEdit} />
            <Select
              name="voiceMode"
              label="Voice"
              defaultValue={latest.voiceMode}
              disabled={!canEdit}
              options={[
                { value: 'captions_only', label: 'Captions only (no voice grant needed)' },
                { value: 'licensed_voice', label: 'Licensed voice (needs an active voice grant)' },
              ]}
            />
            <TextArea name="sourceMaterialRule" label="Source material" defaultValue={latest.sourceMaterialRule} rows={3} maxLength={600} disabled={!canEdit} />
            <TextArea name="continuityCheck" label="Continuity check" defaultValue={latest.continuityCheck} rows={3} maxLength={600} disabled={!canEdit} />
            {realistic ? (
              <>
                <input type="hidden" name="referenceAssetIds" value={latest.referenceAssetIds.join(', ')} />
                <p className="text-sm text-slate">References and keyframes belong to the realistic look ({latest.referenceAssetIds.length} files).</p>
              </>
            ) : (
              <TextField
                name="referenceAssetIds"
                label="Reference assets"
                optional
                defaultValue={latest.referenceAssetIds.join(', ')}
                hint="IDs of the saved front and side references, separated by commas."
                disabled={!canEdit}
              />
            )}
            <p className="text-sm text-slate [overflow-wrap:anywhere]">
              Rendering settings: <span className="num">{Object.keys(otherSettings).length ? JSON.stringify(otherSettings) : 'defaults'}</span>
              {realistic ? ' · realistic look (see the presenter’s page)' : ''}
            </p>
            {canEdit ? (
              <>
                <TextField name="changeNote" label="What changed" optional maxLength={300} />
                <div>
                  <SubmitButton pendingLabel="Saving…">Save new revision</SubmitButton>
                </div>
              </>
            ) : null}
          </ActionForm>
        </div>
      ) : null}
    </Card>
  );
}

export default async function PresentersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageCtx();
  const query = await searchParams;
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';
  const isOwner = ctx.actor.role === 'owner';
  const presenters = await listPresenters(ctx);
  const products = (await listProducts(ctx)).map((p) => p.product);
  const assignments = await listAssignments(ctx);
  const openId = typeof query.presenter === 'string' ? query.presenter : null;
  const tz = ctx.workspace.settings.timezone;

  const assignmentColumns: Column<Assignment>[] = [
    {
      key: 'pair',
      header: 'Pairing',
      primary: true,
      cell: (a) => `${presenters.find((p) => p.id === a.presenterId)?.name ?? 'Presenter'} × ${products.find((p) => p.id === a.productId)?.name ?? 'Product'}`,
    },
    { key: 'status', header: 'Status', cell: (a) => <StatusChip status={a.status} /> },
    { key: 'audience', header: 'Audience', long: true, cell: (a) => a.audience || null },
    { key: 'angle', header: 'Angle', cell: (a) => a.angle || null },
    { key: 'relationship', header: 'Relationship', cell: (a) => a.commercialRelationship.replace('_', ' ') },
    { key: 'channels', header: 'Channels', cell: (a) => (a.allowedChannels.length ? a.allowedChannels.map((c) => CHANNEL_LABEL[c]).join(', ') : null) },
    { key: 'review', header: 'Review expires', cell: (a) => (a.reviewExpiresAt ? <Timestamp at={a.reviewExpiresAt} timeZone={tz} mode="date" /> : null) },
    {
      key: 'actions',
      header: 'Actions',
      actions: true,
      align: 'right',
      cell: (a) =>
        isOwner && a.status !== 'approved' ? (
          <ConfirmButton action={decideAssignmentAction.bind(null, a.id, 'approved')} title="Approve this pairing?" confirmLabel="Approve" confirmVariant="primary" size="sm">
            Approve
          </ConfirmButton>
        ) : isOwner && a.status === 'approved' ? (
          <ConfirmButton action={decideAssignmentAction.bind(null, a.id, 'revoked')} title="Revoke this pairing?" confirmLabel="Revoke" confirmVariant="danger" size="sm" variant="quiet">
            Revoke
          </ConfirmButton>
        ) : null,
    },
  ];

  return (
    <>
      <PageHeader
        eyebrow="Build"
        title="Presenters"
        description="Fictional AI hosts with versioned character revisions. Pick the host for the job the audience needs to see; keep the character consistent across releases."
      />
      <div className="space-y-4">
        <Callout tone="info">
          Every presenter is disclosed as a fictional AI host. Never give one credentials, customer results or a personal success story. A new likeness or a licensed voice needs a fresh rights review.
        </Callout>

        {presenters.length === 0 ? (
          <EmptyState icon="user" title="No presenters yet">
            Start from a template below, or let the studio propose matches for a product.
          </EmptyState>
        ) : (
          presenters.map((p) => <PresenterCard key={p.id} ctx={ctx} presenter={p} open={openId === p.id} />)
        )}

        {canEdit ? (
          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="Start from a template">
              <ActionForm action={createFromTemplateAction} successMessage="Added as a draft character revision 01." resetOnSuccess>
                <Select
                  name="template"
                  label="Template"
                  defaultValue={PRESENTER_TEMPLATES[0]!.archetype}
                  options={[
                    ...PRESENTER_TEMPLATES.map((t) => ({ value: t.archetype, label: `${t.name}, ${t.tagline.toLowerCase()}: ${t.whenToTest}` })),
                    { value: 'custom', label: 'Custom: start from a blank profile' },
                  ]}
                />
                <TextField name="name" label="Name" optional maxLength={60} hint="Leave empty to use the template's name." />
                <div>
                  <SubmitButton icon="plus" pendingLabel="Adding…">
                    Add presenter
                  </SubmitButton>
                </div>
              </ActionForm>
            </Card>
            <Card title="Let the studio propose">
              {products.length === 0 ? (
                <p className="text-sm text-slate">Add a product first.</p>
              ) : (
                <ActionForm action={proposePresentersAction} aria-label="Propose presenters">
                  <Select name="productId" label="Product" options={products.map((p) => ({ value: p.id, label: p.name }))} defaultValue={products[0]!.id} />
                  <Select
                    name="count"
                    label="How many"
                    defaultValue="3"
                    options={['1', '3', '5', '10'].map((n) => ({ value: n, label: n }))}
                    hint="Fewer are proposed when this month's budget cannot pay for one test clip each."
                  />
                  <ProposalResult />
                  <div>
                    <SubmitButton pendingLabel="Proposing…">Propose presenters</SubmitButton>
                  </div>
                </ActionForm>
              )}
            </Card>
          </div>
        ) : null}

        <Card title="Pairings with offers" padded={false}>
          <DataTable caption="Presenter and offer pairings" columns={assignmentColumns} rows={assignments} rowKey={(a) => a.id} empty="No pairing yet." />
          {canEdit && presenters.length > 0 && products.length > 0 ? (
            <div className="border-t border-line p-4 sm:p-5">
              <ActionForm action={saveAssignmentAction} successMessage="Pairing saved for the owner's review." aria-label="Pair a presenter with a product">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Select name="presenterId" label="Presenter" options={presenters.map((p) => ({ value: p.id, label: `${p.name} (${p.code})` }))} />
                  <Select name="productId" label="Product" options={products.map((p) => ({ value: p.id, label: p.name }))} />
                  <TextField name="audience" label="Audience" optional maxLength={400} hint="A hypothesis until evidence exists." />
                  <TextField name="angle" label="Angle" optional maxLength={200} />
                  <Select
                    name="commercialRelationship"
                    label="Commercial relationship"
                    defaultValue="seller_owned"
                    options={[
                      { value: 'seller_owned', label: 'Our own product' },
                      { value: 'affiliate', label: 'Affiliate (commission explained on screen)' },
                      { value: 'sponsored', label: 'Paid partnership' },
                      { value: 'none', label: 'None' },
                    ]}
                  />
                  <TextField name="reviewDays" label="Review again in (days)" type="number" inputMode="numeric" min={1} max={365} optional />
                </div>
                <fieldset className="flex flex-wrap gap-x-4">
                  <legend className="mb-1 text-sm font-medium text-ink">Allowed channels</legend>
                  {(Object.keys(CHANNEL_LABEL) as (keyof typeof CHANNEL_LABEL)[]).map((c) => (
                    <Checkbox key={c} name="allowedChannels[]" value={c} label={CHANNEL_LABEL[c]} />
                  ))}
                </fieldset>
                <div>
                  <SubmitButton pendingLabel="Saving…">Save pairing</SubmitButton>
                </div>
              </ActionForm>
            </div>
          ) : null}
        </Card>
      </div>
    </>
  );
}
