import { PageSkeleton } from '@/ui';

/** Shown inside the console frame while a page's data loads. */
export default function ConsoleLoading() {
  return <PageSkeleton label="Loading the page" />;
}
