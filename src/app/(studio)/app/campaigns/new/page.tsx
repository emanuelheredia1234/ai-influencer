import type { Metadata } from 'next';
import { getPageCtx } from '@/app/(studio)/app/_lib/ctx';
import { formatMoney } from '@/lib/money';
import { characterRevisionLabel, listPresenters, lookOf, PRESENTER_TEMPLATES } from '@/server/creative';
import { getBudgetSummary } from '@/server/core';
import { listProducts } from '@/server/evidence';
import { ActionForm, Button, Callout, Card, EmptyState, KeyValueRows, LinkButton, MoneyField, PageHeader, Select, SubmitButton, TextField } from '@/ui';
import { buildCampaignPreviewAction } from '../actions';
import { OUTCOME_LABEL } from '../_lib';

export const metadata: Metadata = { title: 'New campaign' };

export default async function NewCampaignPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageCtx();
  const query = await searchParams;
  const canEdit = ctx.actor.role === 'owner' || ctx.actor.role === 'editor';
  const products = (await listProducts(ctx)).filter((p) => p.product.mode === 'promotion');
  const productId = typeof query.productId === 'string' ? query.productId : (products.length === 1 ? products[0]!.product.id : null);
  const chosen = products.find((p) => p.product.id === productId) ?? null;
  const presenters = await listPresenters(ctx);
  const budget = await getBudgetSummary(ctx);
  const currency = ctx.workspace.settings.currency;

  const presenterOptions = [
    ...presenters.flatMap((p) =>
      p.versions
        .filter((v) => v.status === 'approved' || v.status === 'draft')
        .slice(0, 2)
        .map((v) => ({
          value: v.id,
          label: `${characterRevisionLabel(p.name, v.revisionNo)}${v.status === 'approved' ? ' (approved)' : ' (draft: approve before rendering)'}${lookOf(v) ? `, realistic look${lookOf(v)!.provider === 'simulator' ? ' (simulated)' : ''}` : ''}`,
        })),
    ),
    ...PRESENTER_TEMPLATES.filter((t) => !presenters.some((p) => p.archetype === t.archetype)).map((t) => ({
      value: `template:${t.archetype}`,
      label: `New: ${t.name}, ${t.tagline.toLowerCase()} (template)`,
    })),
  ];

  const header = (
    <PageHeader
      back={{ href: '/app/campaigns', label: 'Campaigns' }}
      eyebrow="Promote a product"
      title="New campaign"
      description="Choose the product, the goal, the presenter and the spending limit. The studio then drafts a product tour and a worked example for you to review."
    />
  );

  if (!canEdit) {
    return (
      <>
        {header}
        <Callout tone="info" title="Your role is read-only">
          Ask an owner or editor of this workspace to start a campaign.
        </Callout>
      </>
    );
  }

  if (products.length === 0) {
    return (
      <>
        {header}
        <EmptyState icon="box" title="Add a product first" action={<LinkButton href="/app/products/new" icon="plus">Add a product</LinkButton>}>
          A campaign starts from a product file or website, so every claim in it can point at a source.
        </EmptyState>
      </>
    );
  }

  return (
    <>
      {header}
      <div className="space-y-4">
        <Card title="1. Product">
          <form method="get" className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <Select
              name="productId"
              label="Product"
              defaultValue={chosen?.product.id ?? ''}
              placeholder="Choose a product"
              options={products.map((p) => ({ value: p.product.id, label: p.product.name }))}
              className="sm:flex-1"
            />
            <Button type="submit" variant="secondary">
              Use this product
            </Button>
          </form>
        </Card>

        {chosen ? (
          chosen.currentOffer ? (
            <Card title="2. Goal, presenter and spending">
              <KeyValueRows
                rows={[
                  { label: 'Offer', value: `Version ${chosen.currentOffer.versionNo} (${chosen.currentOffer.status})` },
                  {
                    label: 'Price',
                    value: chosen.currentOffer.priceCopySuppressed
                      ? 'Suppressed until the price conflict is resolved: drafts will not state it'
                      : chosen.currentOffer.priceMinor !== null
                        ? formatMoney(chosen.currentOffer.priceMinor, chosen.currentOffer.currency)
                        : null,
                  },
                  { label: 'Ads', value: ctx.workspace.settings.noAds ? 'None: organic posts only' : 'Allowed' },
                  {
                    label: 'Left this month',
                    value: budget ? formatMoney(budget.availableMinor, budget.currency) : 'No budget approved for this month yet',
                    hint: `Each finished clip reserves up to ${formatMoney(ctx.workspace.settings.assumedClipCostMinor, currency)} before it renders.`,
                  },
                ]}
              />
              <ActionForm action={buildCampaignPreviewAction} className="mt-4 flex flex-col gap-4" aria-label="Build campaign preview">
                <input type="hidden" name="productId" value={chosen.product.id} />
                <input type="hidden" name="offerVersionId" value={chosen.currentOffer.id} />
                <Select
                  name="primaryOutcome"
                  label="Primary goal"
                  defaultValue="sales"
                  options={Object.entries(OUTCOME_LABEL).map(([value, label]) => ({ value, label }))}
                  hint="What this campaign is judged on. Sales count verified orders only."
                />
                <Select
                  name="presenter"
                  label="Presenter"
                  placeholder="Choose a presenter"
                  defaultValue={presenterOptions[0]?.value ?? ''}
                  options={presenterOptions}
                  hint="Every presenter is a fictional AI host and is disclosed as one. Approve the character before a render."
                />
                <MoneyField name="budgetCap" label="Campaign spending limit" currency={currency} optional hint="Inside the monthly limit. Leave empty to use the monthly limit only." />
                <TextField name="name" label="Name" optional hint={`Default: ${chosen.product.name} and the campaign code.`} maxLength={120} />
                <Callout tone="info">
                  Preview only: nothing is published, no price changes and no render is paid for until you approve it. The studio researches the offer,
                  plans, drafts and checks distribution and measurement step by step; you follow each step on the next page.
                </Callout>
                <div>
                  <SubmitButton icon="megaphone" pendingLabel="Building the preview…">
                    Build campaign preview
                  </SubmitButton>
                </div>
              </ActionForm>
            </Card>
          ) : (
            <Callout tone="warning" title="This product has no offer yet">
              The studio is still reading its sources, or the offer needs your review first. Open the product to check.
            </Callout>
          )
        ) : null}
      </div>
    </>
  );
}
