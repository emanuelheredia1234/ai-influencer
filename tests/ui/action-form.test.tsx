import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseMoney } from '@/lib/money';
import { parseForm, runAction, type ActionResult } from '@/server/core/actions';
import { ActionForm, Checkbox, MoneyField, Select, SubmitButton, TextArea, TextField } from '@/ui';
import { count, html, tagWithId } from './render';

type Saved = { id: string };

const noop = async (): Promise<ActionResult<Saved>> => ({ ok: true, data: { id: 'x' } });

const failed: ActionResult<Saved> = {
  ok: false,
  code: 'invalid',
  message: 'Enter a valid email address.',
  fieldErrors: { email: ['Enter a valid email address.', 'A second message that is not shown.'], price: ['Enter the price as an amount.'] },
};

function form(initialResult: ActionResult<Saved> | null, extra?: { successMessage?: string }) {
  return html(
    <ActionForm action={noop} initialResult={initialResult} successMessage={extra?.successMessage} aria-label="Demo">
      <TextField id="f-email" name="email" type="email" label="Email" hint="We only use it to sign you in." />
      <TextField id="f-name" name="name" label="Name" />
      <MoneyField id="f-price" name="price" label="Price" defaultMinor={1200} />
      <TextArea id="f-note" name="note" label="Note" optional />
      <Select id="f-role" name="role" label="Role" options={[{ value: 'editor', label: 'Editor' }]} />
      <Checkbox id="f-ok" name="ok" label="I checked the price" />
      <SubmitButton pendingLabel="Saving…">Save</SubmitButton>
    </ActionForm>,
  );
}

describe('ActionForm', () => {
  it('starts without messages and with nothing marked invalid', () => {
    const out = form(null);
    expect(out).not.toContain('aria-invalid');
    expect(out).not.toContain('data-form-error');
    expect(out).not.toContain('role="alert"');
    expect(out).toMatch(/<button type="submit" class="[^"]*">.*Save.*<\/button>/);
    expect(out).not.toContain('disabled=""');
  });

  it('announces the failure message above the fields', () => {
    const out = form(failed);
    expect(out).toMatch(/<div data-form-error="invalid"><div role="alert" data-tone="held"[^>]*>.*Enter a valid email address\./);
    // The message comes before the first field.
    expect(out.indexOf('data-form-error')).toBeLessThan(out.indexOf('id="f-email"'));
  });

  it('puts each field error under its own field and wires it to the control', () => {
    const out = form(failed);
    // The email input is invalid and described by its hint and its error, in that order.
    const email = tagWithId(out, 'f-email');
    expect(email).toMatch(/^<input /);
    expect(email).toContain('name="email"');
    expect(email).toContain('aria-invalid="true"');
    expect(email).toContain('aria-describedby="f-email-hint f-email-error"');
    expect(out).toContain('<p id="f-email-hint"');
    expect(out).toMatch(/<p id="f-email-error" data-field-error="email"[^>]*>Enter a valid email address\.<\/p>/);
    // Only the first message of a field is shown.
    expect(out).not.toContain('A second message');
    // The money field has no hint: it is described by its error alone.
    const price = tagWithId(out, 'f-price');
    expect(price).toContain('name="price"');
    expect(price).toContain('aria-invalid="true"');
    expect(price).toContain('aria-describedby="f-price-error"');
    expect(out).toMatch(/<p id="f-price-error" data-field-error="price"[^>]*>Enter the price as an amount\.<\/p>/);
  });

  it('leaves the fields without an error alone', () => {
    const out = form(failed);
    expect(count(out, /aria-invalid="true"/)).toBe(2);
    expect(count(out, /data-field-error=/)).toBe(2);
    const name = tagWithId(out, 'f-name');
    expect(name).toContain('name="name"');
    expect(name).not.toContain('aria-invalid');
    expect(name).not.toContain('aria-describedby');
    expect(out).not.toContain('f-name-error');
  });

  it('links every label to its control', () => {
    const out = form(null);
    for (const id of ['f-email', 'f-name', 'f-price', 'f-note', 'f-role', 'f-ok']) {
      expect(out, id).toContain(`for="${id}"`);
      expect(count(out, new RegExp(` id="${id}"`)), id).toBe(1);
    }
    expect(out).toContain('(optional)');
  });

  it('shows the success message only after a success', () => {
    expect(form(null, { successMessage: 'Saved.' })).not.toContain('Saved.');
    const out = form({ ok: true, data: { id: 'x' } }, { successMessage: 'Saved.' });
    expect(out).toMatch(/<div data-form-success="true"><div role="status" data-tone="success"[^>]*>.*Saved\./);
    expect(out).not.toContain('aria-invalid');
  });

  it('shows a failure without field errors as a form message only', () => {
    const out = form({ ok: false, code: 'forbidden', message: 'Only the workspace owner can do that.' });
    expect(out).toContain('data-form-error="forbidden"');
    expect(out).toContain('Only the workspace owner can do that.');
    expect(out).not.toContain('aria-invalid');
  });
});

describe('fields outside an ActionForm', () => {
  it('take their error from the prop', () => {
    const out = html(<TextField id="f-x" name="x" label="Title" error="Enter a title." />);
    expect(tagWithId(out, 'f-x')).toContain('aria-invalid="true"');
    expect(tagWithId(out, 'f-x')).toContain('aria-describedby="f-x-error"');
    expect(out).toContain('<p id="f-x-error"');
    expect(out).toContain('>Enter a title.</p>');
  });

  it('generate distinct ids when none is given', () => {
    const out = html(
      <>
        <TextField name="a" label="A" />
        <TextField name="b" label="B" />
      </>,
    );
    const ids = [...out.matchAll(/<input[^>]* id="([^"]+)"/g)].map((match) => match[1]!);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(out).toContain(`for="${id}"`);
  });

  it('MoneyField starts from minor units and submits text', () => {
    const out = html(<MoneyField id="f-m" name="price" label="Price" currency="usd" defaultMinor={1250} />);
    const input = tagWithId(out, 'f-m');
    expect(input).toContain('name="price"');
    expect(input).toContain('type="text"');
    expect(input).toContain('inputMode="decimal"');
    expect(input).toContain('value="12.50"');
    expect(input).toContain('aria-label="Price (USD)"');
  });

  it('Select offers a placeholder that cannot be chosen', () => {
    const out = html(<Select id="f-s" name="channel" label="Channel" placeholder="Choose a channel" options={[{ value: 'tiktok', label: 'TikTok' }]} />);
    expect(out).toMatch(/<option value="" disabled="" selected="">Choose a channel<\/option>/);
    expect(out).toContain('<option value="tiktok">TikTok</option>');
  });
});

describe('the form pattern from src/ui/README.md', () => {
  // The README tells domain engineers to parse a MoneyField like this; keep the snippet true.
  const schema = z.object({
    title: z.string({ error: 'Enter a title.' }).min(3, 'Use at least three characters.'),
    price: z.string({ error: 'Enter a price.' }).transform((text, ctx) => {
      const minor = parseMoney(text, 'USD');
      if (minor === null || minor < 0) {
        ctx.issues.push({ code: 'custom', message: 'Enter the price as an amount, for example 12.00.', input: text });
        return z.NEVER;
      }
      return minor;
    }),
  });

  function submit(fields: Record<string, string>) {
    const data = new FormData();
    for (const [name, value] of Object.entries(fields)) data.set(name, value);
    return runAction(async () => parseForm(schema, data));
  }

  it('turns the typed amount into integer minor units', async () => {
    expect(await submit({ title: 'Monday Map', price: '12.5' })).toEqual({ ok: true, data: { title: 'Monday Map', price: 1250 } });
  });

  it('returns field errors keyed by field name, ready for ActionForm', async () => {
    const result = await submit({ title: 'ab', price: 'twelve' });
    expect(result).toMatchObject({
      ok: false,
      code: 'invalid',
      fieldErrors: { title: ['Use at least three characters.'], price: ['Enter the price as an amount, for example 12.00.'] },
    });
  });

  it('reports a blank field with its own message', async () => {
    const result = await submit({ title: '', price: '' });
    expect(result).toMatchObject({ ok: false, fieldErrors: { title: ['Enter a title.'], price: ['Enter a price.'] } });
  });
});
