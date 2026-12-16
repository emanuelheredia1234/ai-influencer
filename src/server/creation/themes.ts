/**
 * Request themes (REQUIREMENTS N1): requests grouped by the task people are trying to finish.
 * The model proposes the groups (purpose `creation.themes`); code keeps only evidence ids it
 * was actually shown, gives each request to one theme, and stores the links.
 */
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { requestEvidence, requestThemes } from '@/db/schema';
import { NotFoundError } from '@/lib/errors';
import { newId } from '@/lib/ids';
import { logActivity, requireRole, type Ctx } from '@/server/core';
import { generateJson } from '@/server/providers/llm';
import { ensureCreationSimulators } from './simulators';
import { REQUEST_KIND_LABEL, ThemesAnswerSchema, type RequestEvidence, type RequestTheme } from './types';

/** At most this many requests go to the model in one grouping call. */
export const MAX_REQUESTS_PER_GROUPING = 200;

const THEMES_SYSTEM = [
  'You help a small business owner decide what to make next.',
  'You read customer comments, support questions and survey responses and group them by the task the person is trying to finish',
  '(for example "Estimate how much paint a room needs"), not by topic or product.',
  'Names and contact details were already removed; never try to restore or guess them.',
  'Each request belongs to at most one group. Use only the ids of the documents you were given.',
].join(' ');

const THEMES_INSTRUCTION =
  'Group the requests above. For each group return: task (what people are trying to get done, as a short imperative sentence), ' +
  'summary (one or two plain sentences on what they ask for), and evidenceIds (the document ids in the group). ' +
  'Skip requests that do not describe a task.';

export interface GroupResult {
  themesCreated: number;
  themesExtended: number;
  linked: number;
  /** Requests the model left out or cited wrongly; they stay ungrouped. */
  unassigned: number;
}

function sameTask(a: string, b: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return norm(a) === norm(b);
}

/**
 * Group permitted requests that are not in a theme yet. Reads first, calls the model outside
 * any transaction, then writes in one transaction. A theme with the same task as an open one
 * extends it instead of adding a second.
 */
export async function groupRequests(ctx: Ctx, opts: { jobId?: string | null } = {}): Promise<GroupResult> {
  requireRole(ctx, 'editor');
  const pending = await ctx.db((tx) =>
    tx
      .select()
      .from(requestEvidence)
      .where(and(eq(requestEvidence.workspaceId, ctx.workspaceId), eq(requestEvidence.permitted, true), isNull(requestEvidence.themeId)))
      .orderBy(asc(requestEvidence.createdAt), asc(requestEvidence.id))
      .limit(MAX_REQUESTS_PER_GROUPING),
  );
  if (pending.length === 0) return { themesCreated: 0, themesExtended: 0, linked: 0, unassigned: 0 };

  ensureCreationSimulators();
  const { data } = await generateJson(ctx, {
    purpose: 'creation.themes',
    workflow: 'product_research',
    system: THEMES_SYSTEM,
    documents: pending.map((r) => ({ id: r.id, label: `${REQUEST_KIND_LABEL[r.kind]}${r.sourceLabel ? ` · ${r.sourceLabel}` : ''}`, text: r.text })),
    instruction: THEMES_INSTRUCTION,
    schema: ThemesAnswerSchema,
    jobId: opts.jobId ?? null,
  });

  const shown = new Set(pending.map((r) => r.id));
  const taken = new Set<string>();
  const groups = data.themes
    .map((theme) => {
      const ids = theme.evidenceIds.filter((id) => shown.has(id) && !taken.has(id));
      for (const id of ids) taken.add(id);
      return { task: theme.task.trim(), summary: theme.summary.trim(), ids };
    })
    .filter((g) => g.ids.length > 0 && g.task.length >= 3);

  return ctx.db(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`creation:themes:${ctx.workspaceId}`}, 0))`);
    const open = await tx
      .select()
      .from(requestThemes)
      .where(and(eq(requestThemes.workspaceId, ctx.workspaceId), sql`${requestThemes.status} <> 'dismissed'`));
    let themesCreated = 0;
    let themesExtended = 0;
    let linked = 0;
    for (const group of groups) {
      let theme = open.find((t) => sameTask(t.task, group.task));
      if (theme) {
        themesExtended++;
      } else {
        const [row] = await tx
          .insert(requestThemes)
          .values({ id: newId('requestTheme'), workspaceId: ctx.workspaceId, task: group.task.slice(0, 160), summary: group.summary.slice(0, 600), status: 'open', createdAt: ctx.now() })
          .returning();
        theme = row!;
        open.push(theme);
        themesCreated++;
      }
      // Only rows still ungrouped: a concurrent grouping may have taken some meanwhile.
      const updated = await tx
        .update(requestEvidence)
        .set({ themeId: theme.id })
        .where(and(eq(requestEvidence.workspaceId, ctx.workspaceId), inArray(requestEvidence.id, group.ids), isNull(requestEvidence.themeId)))
        .returning({ id: requestEvidence.id });
      linked += updated.length;
    }
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'requests.grouped',
      subjectType: 'request_theme',
      summary: `Grouped ${linked} request${linked === 1 ? '' : 's'} by task: ${themesCreated} new theme${themesCreated === 1 ? '' : 's'}${
        themesExtended ? `, ${themesExtended} existing extended` : ''
      }.`,
      detail: { themesCreated, themesExtended, linked, unassigned: pending.length - linked },
    });
    return { themesCreated, themesExtended, linked, unassigned: pending.length - linked };
  });
}

export interface ThemeWithEvidence {
  theme: RequestTheme;
  evidence: Pick<RequestEvidence, 'id' | 'kind' | 'text' | 'sourceLabel' | 'createdAt'>[];
  /** Repeated requests: how many permitted requests ask for this task. */
  requestCount: number;
}

/** Themes with the evidence rows linked to each, most requested first. */
export async function listThemes(ctx: Ctx, opts: { includeDismissed?: boolean } = {}): Promise<ThemeWithEvidence[]> {
  requireRole(ctx, 'viewer');
  return ctx.db(async (tx) => {
    const themes = await tx
      .select()
      .from(requestThemes)
      .where(and(eq(requestThemes.workspaceId, ctx.workspaceId), ...(opts.includeDismissed ? [] : [sql`${requestThemes.status} <> 'dismissed'`])))
      .orderBy(desc(requestThemes.createdAt), asc(requestThemes.id));
    if (themes.length === 0) return [];
    const rows = await tx
      .select({ id: requestEvidence.id, themeId: requestEvidence.themeId, kind: requestEvidence.kind, text: requestEvidence.text, sourceLabel: requestEvidence.sourceLabel, createdAt: requestEvidence.createdAt })
      .from(requestEvidence)
      .where(
        and(
          eq(requestEvidence.workspaceId, ctx.workspaceId),
          eq(requestEvidence.permitted, true),
          inArray(
            requestEvidence.themeId,
            themes.map((t) => t.id),
          ),
        ),
      )
      .orderBy(asc(requestEvidence.createdAt), asc(requestEvidence.id));
    return themes
      .map((theme) => {
        const evidence = rows.filter((r) => r.themeId === theme.id).map(({ themeId: _themeId, ...rest }) => rest);
        return { theme, evidence, requestCount: evidence.length };
      })
      .sort((a, b) => b.requestCount - a.requestCount || a.theme.task.localeCompare(b.theme.task));
  });
}

/** One theme of this workspace with its evidence. */
export async function getTheme(ctx: Ctx, themeId: string): Promise<ThemeWithEvidence> {
  const all = await listThemes(ctx, { includeDismissed: true });
  const found = all.find((t) => t.theme.id === themeId);
  if (!found) throw new NotFoundError('Theme');
  return found;
}

/** Set a theme aside (its requests stay linked to it). */
export async function dismissTheme(ctx: Ctx, themeId: string): Promise<RequestTheme> {
  requireRole(ctx, 'editor');
  return ctx.db(async (tx) => {
    const [row] = await tx
      .update(requestThemes)
      .set({ status: 'dismissed' })
      .where(and(eq(requestThemes.id, themeId), eq(requestThemes.workspaceId, ctx.workspaceId), eq(requestThemes.status, 'open')))
      .returning();
    if (!row) throw new NotFoundError('Open theme');
    await logActivity(ctx, {
      workflow: 'product_research',
      action: 'theme.dismissed',
      subjectType: 'request_theme',
      subjectId: row.id,
      summary: `Set aside the theme "${row.task}".`,
    });
    return row;
  });
}

/** Requests stored without permission (counted, never shown or analysed). */
export async function countRequests(ctx: Ctx): Promise<{ permitted: number; notPermitted: number; ungrouped: number }> {
  requireRole(ctx, 'viewer');
  const [row] = await ctx.db((tx) =>
    tx
      .select({
        permitted: sql<number>`count(*) filter (where ${requestEvidence.permitted})::int`,
        notPermitted: sql<number>`count(*) filter (where not ${requestEvidence.permitted})::int`,
        ungrouped: sql<number>`count(*) filter (where ${requestEvidence.permitted} and ${requestEvidence.themeId} is null)::int`,
      })
      .from(requestEvidence)
      .where(eq(requestEvidence.workspaceId, ctx.workspaceId)),
  );
  return { permitted: Number(row?.permitted ?? 0), notPermitted: Number(row?.notPermitted ?? 0), ungrouped: Number(row?.ungrouped ?? 0) };
}
