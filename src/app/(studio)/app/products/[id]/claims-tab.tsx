import type { Ctx } from '@/server/core';
import { describeLocator, listClaims } from '@/server/evidence';
import { ActionForm, Card, Chip, EmptyState, StatusChip, SubmitButton, TextField } from '@/ui';
import { decideClaimAction } from './actions';

const DISPOSITION = {
  use: { label: 'Use', tone: 'done' },
  show_example: { label: 'Show the example', tone: 'done' },
  remove: { label: 'Remove', tone: 'held' },
  rewrite: { label: 'Rewrite as a demonstration', tone: 'review' },
  needs_review: { label: 'Needs review', tone: 'review' },
} as const;

/** The claim register (E5): statement, evidence, disposition, and the owner's decision. */
export async function ClaimsTab({ ctx, productId }: { ctx: Ctx; productId: string }) {
  const claims = await listClaims(ctx, productId);
  const isOwner = ctx.actor.role === 'owner';
  if (claims.length === 0) {
    return (
      <EmptyState icon="shield" title="No statements yet">
        The studio proposes statements once the offer is drafted. Each one gets a disposition by fixed rules; you approve what may be said.
      </EmptyState>
    );
  }
  return (
    <div className="space-y-3">
      {claims.map((claim) => {
        const d = DISPOSITION[claim.disposition];
        return (
          <Card key={claim.id}>
            <div className="space-y-2">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <p className="text-[1.0625rem] font-semibold text-ink">“{claim.statement}”</p>
                <span className="flex flex-wrap gap-1">
                  <StatusChip status={claim.reviewStatus} />
                  {claim.evidenceStatus === 'stale' || claim.evidenceStatus === 'conflict' ? <StatusChip status={claim.evidenceStatus} /> : null}
                  {claim.usable ? <Chip tone="done">Usable in copy</Chip> : null}
                </span>
              </div>
              <p className="flex flex-wrap items-center gap-2 text-sm">
                <Chip tone={d.tone}>{d.label}</Chip>
                <span className="text-slate">{claim.kind.replace('_', ' ')}</span>
              </p>
              {claim.dispositionNote ? <p className="text-sm text-slate">{claim.dispositionNote}</p> : null}
              {claim.rewriteText ? (
                <p className="text-sm">
                  Demonstration wording: <span className="font-medium">“{claim.rewriteText}”</span>
                </p>
              ) : null}
              <div className="text-sm">
                <span className="eyebrow text-slate">Evidence</span>
                {claim.evidence.length ? (
                  <ul className="mt-1 space-y-1">
                    {claim.evidence.map((e) => (
                      <li key={e.id}>
                        <span className="num text-slate">{describeLocator(e.locator)}</span> · “{e.excerpt}”
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-slate">No passage in the sources supports this.</p>
                )}
              </div>
              {isOwner && claim.reviewStatus === 'proposed' ? (
                <ActionForm action={decideClaimAction} aria-label={`Decide on: ${claim.statement}`} className="space-y-3 border-t border-line pt-3">
                  <input type="hidden" name="productId" value={productId} />
                  <input type="hidden" name="claimId" value={claim.id} />
                  {claim.disposition === 'rewrite' ? (
                    <TextField name="rewriteText" label="Wording to approve" defaultValue={claim.rewriteText ?? ''} hint="What the presenter may say instead." />
                  ) : null}
                  <TextField name="note" label="Note" optional hint="Where it may be used, or why not." />
                  <div className="flex flex-wrap gap-2">
                    {claim.disposition !== 'remove' ? (
                      <SubmitButton name="action" value="approve" icon="check" size="sm">
                        Approve
                      </SubmitButton>
                    ) : null}
                    <SubmitButton name="action" value="restrict" variant="secondary" size="sm">
                      Restrict
                    </SubmitButton>
                    <SubmitButton name="action" value="reject" variant="danger" size="sm">
                      Reject
                    </SubmitButton>
                  </div>
                </ActionForm>
              ) : null}
            </div>
          </Card>
        );
      })}
    </div>
  );
}
