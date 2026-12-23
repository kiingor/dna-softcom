import {
  type Area,
  dayOfInstant,
  groupBy,
  label,
  monthOf,
  months,
  parseDay,
  rate,
  type Row,
  shift,
} from "./types.ts";

const CATEGORIES: Record<string, string> = {
  tecnico: "Técnica",
  comportamental: "Comportamental",
  lideranca: "Liderança",
  cultura: "Cultura",
  integracao: "Integração",
};
const OTHER_CATEGORY = "Outro";
const category = (badge: Row | undefined): string =>
  CATEGORIES[String(badge?.category)] ?? OTHER_CATEGORY;

const MILESTONES: Record<string, string> = {
  d30: "30 dias",
  d60: "60 dias",
  d90: "90 dias",
  d180: "6 meses",
  annual: "Aniversário de casa",
};
const milestoneName = (row: Row): string => MILESTONES[String(row.kind)] ?? "Outros";
const inStatus = (rows: readonly Row[], status: string): number =>
  rows.filter((row) => row.status === status).length;

/** Quantas vezes cada item do cadastro foi usado, inclusive os já inativados. */
function ranking(ids: unknown[] | undefined, catalog: Row[] | null, fallback: string, limit: number) {
  if (!ids || !catalog) return null;
  const names = new Map(catalog.map((row) => [row.id, label(row.name, fallback)]));
  return groupBy(ids, (id) => names.get(id) ?? fallback, () => ({ count: 1 }), "count").slice(0, limit);
}

export const journey: Area = {
  name: "journey",
  metrics: [
    "badgesMonth",
    "badgesTotal",
    "badgesPeople",
    "badgesCoverage",
    "milestonesNext30",
    "milestonesOverdue",
    "milestonesDue",
    "milestonesCompleted",
    "cultureFeedbackMonth",
    "cultureFeedbackTotal",
  ],
  tables: [
    "badgesByCategory",
    "badgesTop",
    "badgesByMonth",
    "milestonesByKind",
    "cultures",
    "campaigns",
  ],
  lists: [
    "badgesRecent",
  ],
  async load(ctx) {
    const [people, awards, badges, milestones, feedbacks, cultures, campaigns] = await Promise.all([
      ctx.attempt("pessoas", async () => new Map((await ctx.people()).map((person) => [person.id, person]))),
      ctx.attempt("insignias", async () => {
        const rows = await ctx.read({
          table: "collaborator_badges",
          columns: "badge_id,collaborator_id,awarded_at",
        });
        return rows.map((row) => ({
          badge: row.badge_id,
          person: String(row.collaborator_id),
          // O formulário grava a data digitada como meia-noite UTC: em São
          // Paulo ela cairia no dia anterior.
          day: new Date(String(row.awarded_at)).toISOString().slice(0, 10),
        }));
      }),
      ctx.attempt("catalogo", () => ctx.read({ table: "badges", columns: "id,name,category" })),
      ctx.attempt("marcos", async () => {
        const rows = await ctx.read({
          table: "journey_milestones",
          columns: "collaborator_id,kind,due_date,status",
        });
        // Nenhum marco = a rotina diária do DNA nunca rodou; não é zero.
        return rows.length ? rows : null;
      }),
      ctx.attempt("feedbacks", () =>
        ctx.read({ table: "feedback_classifications", columns: "culture_id,campaign_id,created_at" })),
      ctx.attempt("culturas", () => ctx.read({ table: "feedback_cultures", columns: "id,name" })),
      ctx.attempt("campanhas", () => ctx.read({ table: "feedback_campaigns", columns: "id,name" })),
    ]);

    const current = monthOf(ctx.day);
    const end = shift(ctx.today, 30);
    const catalog = badges && new Map(badges.map((badge) => [badge.id, badge]));
    const recognized = awards && new Set(awards.map((award) => award.person));
    const awardsIn = (month: string) => awards?.filter((award) => monthOf(award.day) === month).length ?? null;

    return {
      metrics: {
        badgesMonth: awardsIn(current),
        badgesTotal: awards?.length ?? null,
        badgesPeople: recognized?.size ?? null,
        badgesCoverage: people && recognized &&
          rate([...people.keys()].filter((id) => recognized.has(id)).length, people.size),
        // Pela data: a rotina do DNA não passa "pending" para "due".
        milestonesNext30: people && milestones &&
          milestones.filter((row) =>
            row.status !== "completed" && people.has(String(row.collaborator_id)) &&
            String(row.due_date) >= ctx.day && String(row.due_date) <= end
          ).length,
        milestonesOverdue: milestones && inStatus(milestones, "overdue"),
        milestonesDue: milestones && inStatus(milestones, "due"),
        milestonesCompleted: milestones && inStatus(milestones, "completed"),
        cultureFeedbackMonth: feedbacks &&
          feedbacks.filter((row) => dayOfInstant(row.created_at)?.startsWith(current)).length,
        cultureFeedbackTotal: feedbacks?.length ?? null,
      },
      tables: {
        badgesByCategory: awards && catalog &&
          groupBy(awards, (award) => category(catalog.get(award.badge)), () => ({ count: 1 }), "count", OTHER_CATEGORY),
        badgesTop: ranking(awards?.map((award) => award.badge), badges, "Insígnia sem nome", 10),
        badgesByMonth: awards && months(ctx.today, -11, 0).map((month) => ({ month, count: awardsIn(month) })),
        milestonesByKind: milestones &&
          [...new Set([...Object.values(MILESTONES), ...milestones.map(milestoneName)])].map((name) => {
            const rows = milestones.filter((row) => milestoneName(row) === name);
            return {
              name,
              pending: inStatus(rows, "pending"),
              due: inStatus(rows, "due"),
              completed: inStatus(rows, "completed"),
              overdue: inStatus(rows, "overdue"),
            };
          }),
        cultures: ranking(feedbacks?.map((row) => row.culture_id), cultures, "Cultura sem nome", 60),
        campaigns: ranking(feedbacks?.map((row) => row.campaign_id), campaigns, "Campanha sem nome", 60),
      },
      lists: {
        badgesRecent: people && awards && catalog &&
          awards
            .filter((award) => people.get(award.person)?.name)
            .sort((a, b) => b.day.localeCompare(a.day))
            .slice(0, 10)
            .map((award) => {
              const badge = catalog.get(award.badge);
              const date = parseDay(award.day);
              return {
                name: people.get(award.person)?.name ?? null,
                badge: label(badge?.name, "Insígnia sem nome"),
                category: category(badge),
                day: date?.d ?? null,
                month: date?.m ?? null,
              };
            }),
      },
    };
  },
};
