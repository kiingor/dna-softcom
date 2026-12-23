import {
  type Area,
  dayOfInstant,
  daysBetween,
  firstOfMonth,
  parseDay,
  type Row,
  shift,
  startOf,
} from "./types.ts";

export const system: Area = {
  name: "system",
  metrics: [
    "whatsappSentMonth",
    "whatsappFailedMonth",
    "aiQuestionsMonth",
    "aiUsersMonth",
    "syncDays",
    "auditChanges7Days",
    "panelUsers",
  ],
  tables: [],
  lists: [],
  async load(ctx) {
    const thisMonth = {
      op: "gte",
      column: "created_at",
      value: startOf(firstOfMonth(ctx.today)),
    } as const;
    const whatsapp = (status: string[]) =>
      ctx.count({
        table: "notification_logs",
        columns: "id",
        filters: [{ op: "in", column: "status", value: status }, thisMonth],
      });

    const [sent, failed, questions, syncDays, changes, panelUsers] = await Promise.all([
      ctx.attempt("avisos_enviados", () => whatsapp(["sent"])),
      ctx.attempt("avisos_com_falha", () => whatsapp(["failed", "no_phone"])),
      ctx.attempt("perguntas", () => ctx.read({ table: "agent_runs", columns: "user_id", filters: [thisMonth] })),
      ctx.attempt("sincronizacao", async () => {
        const jobs = await ctx.read({
          table: "sync_jobs",
          columns: "company_id,finished_at",
          filters: [
            { op: "eq", column: "resource", value: "collaborators" },
            { op: "eq", column: "status", value: "completed" },
            { op: "not_null", column: "finished_at" },
          ],
        });
        const last = new Map<unknown, string>();
        for (const job of jobs) {
          const day = dayOfInstant(job.finished_at) ?? "";
          if (day > (last.get(job.company_id) ?? "")) last.set(job.company_id, day);
        }
        // Cada empresa sincroniza sozinha: vale a que está há mais tempo sem.
        const oldest = parseDay([...last.values()].sort()[0]);
        return oldest && daysBetween(oldest, ctx.today);
      }),
      ctx.attempt("auditoria", () =>
        ctx.count({
          table: "audit_log",
          columns: "id",
          orderBy: "created_at",
          // A tela Auditoria abre com os 7 dias anteriores e hoje, em UTC.
          filters: [{ op: "gte", column: "created_at", value: `${shift(ctx.today, -7)}T00:00:00Z` }],
        })),
      ctx.attempt("usuarios", async () => {
        const [users, collaborators] = await Promise.all([
          ctx.read({
            table: "company_users",
            columns: "company_id,user_id,is_active,companies(owner_id)",
            filters: [{ op: "not_null", column: "user_id" }, { op: "not_null", column: "accepted_at" }],
          }),
          ctx.read({
            table: "collaborators",
            columns: "company_id,user_id",
            filters: [{ op: "not_null", column: "user_id" }],
          }),
        ]);
        // Quem só entra no portal também tem linha em company_users.
        const portal = new Set(collaborators.map((row) => `${row.company_id} ${row.user_id}`));
        const managers = users.filter((row) =>
          row.is_active !== false && !portal.has(`${row.company_id} ${row.user_id}`)
        );
        // O dono tem acesso total e a tela o mostra mesmo sem vínculo próprio.
        const owners = users.flatMap((row) => (row.companies as Row | null)?.owner_id ?? []);
        return new Set([...owners, ...managers.map((row) => row.user_id)]).size || null;
      }),
    ]);

    return {
      metrics: {
        whatsappSentMonth: sent,
        whatsappFailedMonth: failed,
        aiQuestionsMonth: questions && questions.length,
        aiUsersMonth: questions && new Set(questions.map((row) => row.user_id)).size,
        syncDays,
        auditChanges7Days: changes,
        panelUsers,
      },
      tables: {},
    };
  },
};
