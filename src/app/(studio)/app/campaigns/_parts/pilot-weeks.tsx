import type { PilotWeek } from '@/db/types';
import { DataTable, type Column } from '@/ui';

const columns: Column<PilotWeek>[] = [
  { key: 'week', header: 'Week', primary: true, cell: (w) => `${w.week}. ${w.name}` },
  { key: 'dates', header: 'Dates', cell: (w) => <span className="num">{`${w.startsOn} – ${w.endsOn}`}</span> },
  { key: 'tours', header: 'Product tours', numeric: true, cell: (w) => w.productTours },
  { key: 'worked', header: 'Worked examples', numeric: true, cell: (w) => w.workedExamples },
  { key: 'note', header: 'What to do', long: true, cell: (w) => w.note },
];

/** The four-week pilot of a campaign plan (REQUIREMENTS K1) and when its reporting window closes. */
export function PilotWeeks({ weeks, reportingWindowClosesOn }: { weeks: PilotWeek[]; reportingWindowClosesOn?: string }) {
  return (
    <div className="space-y-2">
      <DataTable caption="Four-week pilot" columns={columns} rows={weeks} rowKey={(w) => String(w.week)} />
      {reportingWindowClosesOn ? (
        <p className="px-4 pb-4 text-sm text-slate sm:px-5">
          The reporting window closes on <span className="num">{reportingWindowClosesOn}</span>, after the click period that follows the
          stop date. Refunds after that are refreshed into the results.
        </p>
      ) : null}
    </div>
  );
}
