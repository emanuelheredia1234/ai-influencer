import { EmptyState, LinkButton, PageHeader } from '@/ui';

/** A record that does not exist in this workspace (or belongs to another one). */
export default function ConsoleNotFound() {
  return (
    <>
      <PageHeader eyebrow="Error 404" title="Nothing here" />
      <EmptyState
        icon="alert"
        title="This record was not found in this workspace"
        action={<LinkButton href="/app">Go to Home</LinkButton>}
      >
        It may have been removed, or it belongs to another workspace. If you have more than one workspace, switch to the
        right one and open the link again.
      </EmptyState>
    </>
  );
}
