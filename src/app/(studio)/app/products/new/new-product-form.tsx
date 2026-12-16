'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState, type FormEvent } from 'react';
import type { ActionResult } from '@/server/core/actions';
import { Button, Callout, FileField, Select, TextArea, TextField } from '@/ui';
import type { ProductCreated } from './actions';

type CreateAction = (previous: ActionResult<ProductCreated> | null, formData: FormData) => Promise<ActionResult<ProductCreated>>;

const MAX_MB = 25;

/**
 * S1: paste a website address, upload a file, or both. The product and its page are created by
 * a Server Action; the file goes to /api/uploads (Server Actions take small bodies only).
 */
export function NewProductForm({ action }: { action: CreateAction }) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    const file = form.get('file');
    form.delete('file');
    const hasFile = file instanceof File && file.size > 0;
    const url = String(form.get('url') ?? '').trim();
    setError(null);
    setFieldErrors({});
    if (!hasFile && !url) {
      setError('Paste the product page address, choose the product file, or both.');
      return;
    }
    if (hasFile && file.size > MAX_MB * 1024 * 1024) {
      setFieldErrors({ file: [`The file is larger than ${MAX_MB} MB.`] });
      return;
    }
    setPending(true);
    try {
      const result = await action(null, form);
      if (!result.ok) {
        setError(result.message);
        setFieldErrors(result.fieldErrors ?? {});
        return;
      }
      const notes: string[] = [];
      if (result.data.urlMessage) notes.push(result.data.urlMessage);
      if (hasFile) {
        const body = new FormData();
        body.set('productId', result.data.productId);
        body.set('file', file);
        const response = await fetch('/api/uploads', { method: 'POST', body });
        const json = (await response.json().catch(() => null)) as { ok?: boolean; message?: string } | null;
        if (!response.ok || !json?.ok) notes.push(`The product was created, but the file was not stored: ${json?.message ?? 'the upload failed.'}`);
      }
      const query = notes.length ? `?notice=${encodeURIComponent(notes.join(' '))}` : '?created=1';
      router.push(`/app/products/${result.data.productId}${query}`);
    } catch {
      setError('Something went wrong while saving. Check your connection and try again.');
    } finally {
      setPending(false);
    }
  }

  const err = (name: string) => fieldErrors[name]?.[0] ?? null;

  return (
    <form ref={formRef} onSubmit={onSubmit} className="space-y-4" aria-label="Add a product" noValidate>
      {error ? (
        <Callout tone="held" title="Not saved" live="assertive">
          {error}
        </Callout>
      ) : null}
      <TextField name="name" label="Product name" hint="As buyers know it, e.g. Monday Map." required error={err('name')} autoComplete="off" />
      <div className="grid gap-4 sm:grid-cols-2">
        <Select
          name="mode"
          label="What do you want to do?"
          defaultValue="promotion"
          error={err('mode')}
          options={[
            { value: 'promotion', label: 'Promote a product I sell' },
            { value: 'creation', label: 'Create a new product' },
          ]}
        />
        <Select
          name="kind"
          label="What is it?"
          defaultValue="document"
          error={err('kind')}
          options={[
            { value: 'document', label: 'PDF, document or course' },
            { value: 'software', label: 'Website or software' },
            { value: 'physical', label: 'Physical product' },
            { value: 'affiliate', label: 'Affiliate offer' },
            { value: 'concept', label: 'No finished product yet' },
          ]}
        />
      </div>
      <TextField
        name="url"
        type="url"
        inputMode="url"
        label="Website address"
        optional
        hint="A public product or checkout page. The studio reads it as evidence; it never logs in or buys anything."
        error={err('url')}
        autoCapitalize="none"
        spellCheck={false}
      />
      <Select
        name="urlRole"
        label="That address is"
        defaultValue="page"
        options={[
          { value: 'page', label: 'The product page' },
          { value: 'checkout', label: 'The checkout page' },
        ]}
      />
      <FileField
        name="file"
        label="Product file"
        optional
        accept=".pdf,.docx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
        hint={`PDF, DOCX or plain text, up to ${MAX_MB} MB. It stays private: only pages you approve can appear in public.`}
        error={err('file')}
      />
      <TextArea name="ownerNote" label="Anything the studio should know?" optional rows={3} hint="For example: two sample pages may be shown." />
      <div>
        <Button type="submit" icon="upload" pending={pending} pendingLabel="Saving…">
          Add product
        </Button>
      </div>
    </form>
  );
}
