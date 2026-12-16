import type { LandingContent } from '@/db/types';
import { Checkbox, Select, TextArea, TextField } from '@/ui';

const ORDER_OPTIONS = [
  { value: 'headline_first', label: 'Headline, then sample' },
  { value: 'sample_first', label: 'Sample first, then headline' },
  { value: 'cta_early', label: 'Headline, then the button' },
];

function orderKey(order: LandingContent['order'] | undefined): string {
  if (!order) return 'headline_first';
  if (order[0] === 'sample') return 'sample_first';
  if (order[1] === 'cta') return 'cta_early';
  return 'headline_first';
}

/** The fields of one page version (shared by the new-page and new-version forms). */
export function ContentFields({
  initial,
  samples,
  samplesLater = false,
}: {
  initial?: LandingContent | null;
  samples: { id: string; label: string }[];
  /** The form says itself that samples are chosen in the next version: say nothing here. */
  samplesLater?: boolean;
}) {
  return (
    <div className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_10rem]">
        <TextField name="headline" label="Headline" defaultValue={initial?.headline} required maxLength={140} />
        <TextField name="label" label="Version label" optional hint="e.g. B" maxLength={24} />
      </div>
      <TextField name="subhead" label="Subheading" optional defaultValue={initial?.subhead} maxLength={300} />
      <Select name="order" label="Section order" defaultValue={orderKey(initial?.order)} options={ORDER_OPTIONS} hint="A page test compares orders like these." />
      <TextArea
        name="bullets"
        label="What is inside"
        optional
        rows={4}
        defaultValue={initial?.bullets.map((b) => b.text).join('\n')}
        hint="One line each. Only statements the evidence supports."
      />
      {samples.length > 0 ? (
        <fieldset className="grid gap-2">
          <legend className="mb-1 text-sm font-medium text-ink">Sample images (approved for public pages)</legend>
          {samples.map((s) => (
            <Checkbox key={s.id} name="sampleAssetIds[]" value={s.id} label={s.label || s.id} defaultChecked={initial?.sampleAssetIds.includes(s.id)} />
          ))}
        </fieldset>
      ) : samplesLater ? null : (
        <p className="text-sm text-slate">No sample image of this product is approved for public pages yet, so the page shows none.</p>
      )}
      <TextField name="sampleCaption" label="Sample caption" optional defaultValue={initial?.sampleCaption} maxLength={240} />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField name="ctaLabel" label="Button text" defaultValue={initial?.ctaLabel ?? 'Get it now'} required maxLength={60} />
        <TextField name="deliveryNote" label="Delivery note" optional defaultValue={initial?.deliveryNote} maxLength={300} hint="e.g. Instant PDF download." />
      </div>
      <Checkbox
        name="showPrice"
        label="Show the price"
        defaultChecked={initial?.showPrice ?? true}
        hint="The price always comes from the offer. While it is being confirmed the page says so and hides the button."
      />
      <TextArea
        name="faq"
        label="Questions"
        optional
        rows={3}
        defaultValue={initial?.faq.map((f) => `${f.q} | ${f.a}`).join('\n')}
        hint="One per line: question | answer."
      />
    </div>
  );
}
