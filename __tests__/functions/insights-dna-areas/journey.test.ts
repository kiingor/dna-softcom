import { describe, expect, it } from "vitest";
import { journey } from "../../../supabase/functions/insights-dna/areas/journey.ts";
import { COMPANY, type Db, OTHER_COMPANY, person, type Row, run, SECOND_COMPANY } from "./harness.ts";

const rows = (table: string, list: Row[]): Row[] =>
  list.map((row, i) => ({ id: `${table}${i}`, company_id: COMPANY, ...row }));
const award = (collaborator_id: string, badge_id: string, day: string, extra: Row = {}): Row => ({
  collaborator_id, badge_id, awarded_at: `${day}T00:00:00+00:00`, notes: "sigiloso", ...extra,
});
const milestone = (collaborator_id: string, kind: string, status: string, due_date: string): Row => ({
  collaborator_id, kind, status, due_date,
});
const feedback = (culture_id: string, campaign_id: string, created_at: string): Row => ({
  culture_id, campaign_id, created_at,
});

const db: Db = {
  collaborators: [
    person("c1", { name: "Ana Souza" }), person("c2", { name: "Bruno Lima", company_id: SECOND_COMPANY }),
    person("c3"), person("c4", { name: "123" }), person("saiu", { status: "inativo", name: "Zeca Silva" }),
  ],
  badges: rows("b", [
    { name: "Foco no cliente", category: "cultura" },
    { name: "foco no Cliente", category: "cultura", company_id: SECOND_COMPANY },
    { name: "Mentoria", category: "tecnico", is_active: false },
    { name: "Nova", category: "categoria_nova" },
  ]),
  collaborator_badges: rows("a", [
    award("c1", "b0", "2026-12-01"), // dia 1 em UTC; em São Paulo seria 30/11
    award("c1", "b2", "2026-11-30"),
    award("c2", "b1", "2026-12-18", { company_id: SECOND_COMPANY }),
    award("saiu", "b0", "2026-12-17"),
    award("c4", "b3", "2026-01-05"),
    award("c4", "sumiu", "2025-12-31"),
    award("fora", "b0", "2026-12-10", { company_id: OTHER_COMPANY }),
  ]),
  journey_milestones: rows("m", [
    milestone("c1", "d30", "pending", "2026-12-18"),
    milestone("c1", "d60", "due", "2027-01-17"),
    milestone("c2", "d90", "pending", "2027-01-18"),
    milestone("c2", "d180", "completed", "2026-12-20"),
    milestone("c3", "d30", "overdue", "2026-12-01"),
    milestone("saiu", "d30", "pending", "2026-12-20"),
    milestone("c3", "marco_novo", "situacao_nova", "2026-01-01"),
  ]),
  feedback_cultures: rows("cu", [{ name: "Inovação" }, { name: "inovacao" }, { name: "Excelência" }]),
  feedback_campaigns: rows("ca", [{ name: "Ciclo 1", is_active: false }]),
  feedback_classifications: rows("f", [
    feedback("cu0", "ca0", "2026-12-01T02:59:59+00:00"), // 30/11 em São Paulo
    feedback("cu1", "ca0", "2026-12-01T03:00:00+00:00"),
    feedback("cu2", "ca0", "2026-12-18T10:00:00+00:00"),
  ]),
};
const options = { companyIds: [COMPANY, SECOND_COMPANY] };

describe("insights-dna: jornada", () => {
  it("conta insígnias, marcos e feedbacks do grupo", async () => {
    const { metrics, tables, logs } = await run(journey, db, options);
    expect(logs).toEqual([]);
    expect(metrics).toEqual({
      badgesMonth: 3, badgesTotal: 6, badgesPeople: 4, badgesCoverage: 75,
      milestonesNext30: 2, milestonesOverdue: 1, milestonesDue: 1, milestonesCompleted: 1,
      cultureFeedbackMonth: 2, cultureFeedbackTotal: 3,
    });
    expect(tables.badgesByCategory).toEqual([
      { name: "Cultura", count: 3 }, { name: "Técnica", count: 1 }, { name: "Outro", count: 2 },
    ]);
    expect(tables.badgesTop).toEqual([
      { name: "Foco no cliente", count: 3 }, { name: "Insígnia sem nome", count: 1 },
      { name: "Mentoria", count: 1 }, { name: "Nova", count: 1 },
    ]);
    expect(tables.badgesByMonth).toHaveLength(12);
    expect(tables.badgesByMonth?.filter((row) => row.count)).toEqual([
      { month: "2026-01", count: 1 }, { month: "2026-11", count: 1 }, { month: "2026-12", count: 3 },
    ]);
    const none = { pending: 0, due: 0, completed: 0, overdue: 0 };
    expect(tables.milestonesByKind).toEqual([
      { ...none, name: "30 dias", pending: 2, overdue: 1 },
      { ...none, name: "60 dias", due: 1 },
      { ...none, name: "90 dias", pending: 1 },
      { ...none, name: "6 meses", completed: 1 },
      { ...none, name: "Aniversário de casa" },
      { ...none, name: "Outros" },
    ]);
    expect(tables.cultures).toEqual([{ name: "Inovação", count: 2 }, { name: "Excelência", count: 1 }]);
    expect(tables.campaigns).toEqual([{ name: "Ciclo 1", count: 3 }]);
  });

  it("lista as conquistas mais recentes só de ativos, com o primeiro nome", async () => {
    const { lists } = await run(journey, db, { ...options, includeNames: true });
    expect(lists.badgesRecent).toEqual([
      { name: "Bruno", badge: "foco no Cliente", category: "Cultura", day: 18, month: 12 },
      { name: "Ana", badge: "Foco no cliente", category: "Cultura", day: 1, month: 12 },
      { name: "Ana", badge: "Mentoria", category: "Técnica", day: 30, month: 11 },
    ]);
    const many = { ...db, collaborator_badges: rows("a", Array.from({ length: 12 }, () => award("c1", "b0", "2026-12-02"))) };
    expect((await run(journey, many, { includeNames: true })).lists.badgesRecent).toHaveLength(10);
  });

  it("sem marco nenhum não diz zero; sem insígnia diz", async () => {
    const { metrics, tables } = await run(journey, { collaborators: db.collaborators });
    expect(metrics).toMatchObject({
      badgesTotal: 0, badgesCoverage: 0, cultureFeedbackTotal: 0, milestonesNext30: null, milestonesOverdue: null,
    });
    expect(tables.milestonesByKind).toBeNull();
    expect((await run(journey, {})).metrics.badgesCoverage).toBeNull();
  });

  it("a leitura que falha só leva os números dela", async () => {
    const catalog = await run(journey, db, { ...options, includeNames: true, fail: ["badges", "feedback_cultures"] });
    expect(catalog.metrics).toMatchObject({ badgesTotal: 6, badgesCoverage: 75, cultureFeedbackTotal: 3 });
    expect(catalog.tables).toMatchObject({ badgesByCategory: null, badgesTop: null, cultures: null });
    expect(catalog.tables.campaigns).toHaveLength(1);
    expect(catalog.lists.badgesRecent).toBeNull();

    const main = await run(journey, db, {
      ...options, fail: ["collaborator_badges", "journey_milestones", "feedback_classifications"],
    });
    expect(new Set(Object.values({ ...main.metrics, ...main.tables }))).toEqual(new Set([null]));

    const people = await run(journey, db, { ...options, fail: ["collaborators"] });
    expect(people.metrics).toMatchObject({
      badgesTotal: 6, badgesCoverage: null, milestonesNext30: null, milestonesOverdue: 1,
    });
  });
});
