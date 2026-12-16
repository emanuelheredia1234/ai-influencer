'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Button, Callout, FileField, Select } from '@/ui';

/** Upload another file version or a supporting file to /api/uploads, then reload the record. */
export function UploadSource({ productId }: { productId: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ tone: 'held' | 'success'; text: string } | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const file = data.get('file');
    if (!(file instanceof File) || file.size === 0) {
      setMessage({ tone: 'held', text: 'Choose a file to upload.' });
      return;
    }
    data.set('productId', productId);
    setPending(true);
    setMessage(null);
    try {
      const response = await fetch('/api/uploads', { method: 'POST', body: data });
      const json = (await response.json().catch(() => null)) as { ok?: boolean; created?: boolean; message?: string } | null;
      if (!response.ok || !json?.ok) {
        setMessage({ tone: 'held', text: json?.message ?? 'The upload failed. Try again.' });
        return;
      }
      setMessage({ tone: 'success', text: json.created ? 'Stored. The studio is reading it now.' : 'This exact file was already imported; nothing changed.' });
      form.reset();
      router.refresh();
    } catch {
      setMessage({ tone: 'held', text: 'The upload did not reach the studio. Check your connection and try again.' });
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="space-y-4" aria-label="Upload a file">
      {message ? (
        <Callout tone={message.tone} live="polite">
          {message.text}
        </Callout>
      ) : null}
      <FileField name="file" label="File" accept=".pdf,.docx,.txt,.md" hint="PDF, DOCX or plain text, up to 25 MB. Stored privately." />
      <Select
        name="role"
        label="What is it?"
        defaultValue="file"
        options={[
          { value: 'file', label: 'The product file (or a new edition of it)' },
          { value: 'supporting', label: 'Customer or study evidence' },
        ]}
      />
      <Button type="submit" variant="secondary" icon="upload" pending={pending} pendingLabel="Uploading…">
        Upload
      </Button>
    </form>
  );
}
