'use client';

import type { ActionResult } from '@/server/core/actions';
import { ActionForm, Checkbox, ConfirmButton, FileField, MoneyField, Select, SubmitButton, TextArea, TextField } from '@/ui';

interface Saved {
  title: string;
}

/**
 * Stands in for a Server Action so the gallery needs no endpoint: it waits a moment, then
 * answers the way `runAction` would. Type "fail" as the title to see the error wiring.
 */
async function demoAction(_previous: ActionResult<Saved> | null, formData: FormData): Promise<ActionResult<Saved>> {
  await new Promise((resolve) => setTimeout(resolve, 900));
  const title = String(formData.get('title') ?? '').trim();
  const price = String(formData.get('price') ?? '').trim();
  const fieldErrors: Record<string, string[]> = {};
  if (!title || title.toLowerCase() === 'fail') fieldErrors.title = ['Enter a title of at least three characters.'];
  if (!/^\d+([.,]\d{1,2})?$/.test(price)) fieldErrors.price = ['Enter the price as an amount, for example 12.00.'];
  if (Object.keys(fieldErrors).length > 0) {
    return { ok: false, code: 'invalid', message: 'Check the marked fields and try again.', fieldErrors };
  }
  return { ok: true, data: { title } };
}

export function FormDemo() {
  return (
    <ActionForm action={demoAction} successMessage="Saved. Nothing was stored: this form is a demonstration.">
      <TextField name="title" label="Title" hint="Type “fail” to see how an error is shown." defaultValue="Monday Map" required />
      <MoneyField name="price" label="Price" currency="USD" defaultMinor={1200} hint="Sent as text, parsed to cents on the server." />
      <Select
        name="channel"
        label="Channel"
        placeholder="Choose a channel"
        options={[
          { value: 'tiktok', label: 'TikTok' },
          { value: 'instagram', label: 'Instagram' },
          { value: 'youtube', label: 'YouTube Shorts' },
        ]}
      />
      <TextArea name="note" label="Note for the reviewer" optional rows={3} />
      <FileField name="file" label="Product file" hint="PDF or DOCX, up to 20 MB." accept=".pdf,.docx" />
      <Checkbox name="disclose" label="Show the “AI presenter” label from the first second" hint="Required for a fictional host." defaultChecked />
      <div>
        <SubmitButton pendingLabel="Saving…">Save</SubmitButton>
      </div>
    </ActionForm>
  );
}

/** Stands in for a bound Server Action: waits, then succeeds. */
async function confirmDemo(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 700));
}

export function ConfirmDemo() {
  return (
    <>
      <ConfirmButton
        action={confirmDemo}
        title="Publish this post to TikTok?"
        body="It goes out on the connected account as a public post with the AI presenter label. You can delete it on TikTok afterwards, not from here."
        confirmLabel="Publish now"
        icon="send"
      >
        Publish
      </ConfirmButton>
      <ConfirmButton
        action={confirmDemo}
        title="Withdraw this invitation?"
        body="The link stops working."
        confirmLabel="Withdraw invitation"
        confirmVariant="danger"
        variant="quiet"
      >
        Withdraw
      </ConfirmButton>
    </>
  );
}
