/**
 * HDA — assistente interno por regras. Lê só o banco do CRM, não chama nenhum
 * serviço externo e não altera nada: apenas aponta o que pede atenção.
 */
import { parseBusinessHours, businessMinutesBetween } from "./businessHours";
import { db } from "./db";
import { getGoals } from "./insights";
import type { Company } from "./models";

export type HdaSeverity = "CRITICO" | "ATENCAO" | "INFORMACAO";

export interface HdaSignal {
  kind: "LEAD_SEM_RESPOSTA" | "ATENDIMENTO_ATRASADO" | "CLIENTE_SEM_RETORNO" | "AGENDAMENTO_VENCIDO" | "QUEDA_CONVERSAO" | "META_ABAIXO" | "CAMPANHA";
  severity: HdaSeverity;
  title: string;
  detail: string;
  /** Caminho dentro da empresa. */
  link: string;
}

export const HDA_LIMITS = { noReturnDays: 3, staleOpportunityDays: 7, minClosed: 5, dropPoints: 10, goalTolerance: 0.8 };

const DAY_MS = 86_400_000;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

async function count(sql: string, ...params: unknown[]): Promise<number> {
  return Number((await db.get<{ c: number }>(sql, ...params))?.c ?? 0);
}

export async function hdaSignals(company: Company, extra: HdaSignal[] = [], now: Date = new Date()): Promise<HdaSignal[]> {
  const out: HdaSignal[] = [];
  const id = company.id;
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();

  const waiting = await db.all<{ conversation_id: number; started_at: string; answered: number }>(
    `SELECT we.conversation_id, we.started_at,
            (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = we.conversation_id AND m.author_type = 'HUMANO' AND m.send_status = 'ENVIADA') AS answered
     FROM wait_episodes we JOIN conversations co ON co.id = we.conversation_id
     WHERE we.company_id = ? AND we.ended_at IS NULL AND co.status != 'ENCERRADO'`,
    id
  );
  const neverAnswered = waiting.filter((w) => Number(w.answered) === 0).length;
  if (neverAnswered) {
    out.push({ kind: "LEAD_SEM_RESPOSTA", severity: "CRITICO", title: plural(neverAnswered, "lead sem nenhuma resposta", "leads sem nenhuma resposta"), detail: "Pediram atendimento e ainda não receberam resposta de uma pessoa.", link: "conversas?status=AGUARDANDO_HUMANO" });
  }
  const hours = parseBusinessHours(company.business_hours);
  const late = waiting.filter((w) => businessMinutesBetween(new Date(w.started_at), now, company.timezone, hours) > company.sla_first_response_minutes).length;
  if (late) {
    out.push({ kind: "ATENDIMENTO_ATRASADO", severity: "CRITICO", title: plural(late, "atendimento atrasado", "atendimentos atrasados"), detail: `Espera acima da meta de ${company.sla_first_response_minutes} min de expediente.`, link: "conversas?status=AGUARDANDO_HUMANO" });
  }

  const silent = await count("SELECT COUNT(*) c FROM conversations WHERE company_id = ? AND status = 'AGUARDANDO_CLIENTE' AND updated_at < ?", id, ago(HDA_LIMITS.noReturnDays));
  const stale = await count(
    "SELECT COUNT(*) c FROM opportunities o JOIN pipeline_stages s ON s.id = o.stage_id WHERE o.company_id = ? AND s.is_won = 0 AND s.is_lost = 0 AND o.updated_at < ?",
    id,
    ago(HDA_LIMITS.staleOpportunityDays)
  );
  if (silent) out.push({ kind: "CLIENTE_SEM_RETORNO", severity: "ATENCAO", title: plural(silent, "cliente sem retorno", "clientes sem retorno"), detail: `Última resposta foi da equipe há mais de ${HDA_LIMITS.noReturnDays} dias.`, link: "conversas?status=AGUARDANDO_CLIENTE" });
  if (stale) out.push({ kind: "CLIENTE_SEM_RETORNO", severity: "ATENCAO", title: plural(stale, "oportunidade parada", "oportunidades paradas"), detail: `Sem atualização há mais de ${HDA_LIMITS.staleOpportunityDays} dias.`, link: "crm" });

  const missed = await count(
    "SELECT COUNT(*) c FROM opportunities o JOIN pipeline_stages s ON s.id = o.stage_id WHERE o.company_id = ? AND s.is_won = 0 AND s.is_lost = 0 AND o.scheduled_at IS NOT NULL AND o.scheduled_at < ? AND o.attended_at IS NULL",
    id,
    now.toISOString()
  );
  if (missed) out.push({ kind: "AGENDAMENTO_VENCIDO", severity: "ATENCAO", title: plural(missed, "agendamento vencido sem registro", "agendamentos vencidos sem registro"), detail: "A data passou e o comparecimento não foi informado.", link: "crm" });

  const rate = async (from: string, to: string) => {
    const row = await db.get<{ won: number | null; closed: number }>(
      "SELECT SUM(s.is_won) AS won, COUNT(*) AS closed FROM opportunities o JOIN pipeline_stages s ON s.id = o.stage_id WHERE o.company_id = ? AND o.closed_at >= ? AND o.closed_at < ?",
      id,
      from,
      to
    );
    return { won: Number(row?.won ?? 0), closed: Number(row?.closed ?? 0) };
  };
  const recent = await rate(ago(30), now.toISOString());
  const before = await rate(ago(60), ago(30));
  if (recent.closed >= HDA_LIMITS.minClosed && before.closed >= HDA_LIMITS.minClosed) {
    const drop = (before.won / before.closed - recent.won / recent.closed) * 100;
    if (drop >= HDA_LIMITS.dropPoints) {
      out.push({ kind: "QUEDA_CONVERSAO", severity: "ATENCAO", title: `Conversão caiu ${Math.round(drop)} pontos`, detail: `Últimos 30 dias: ${recent.won} de ${recent.closed}. 30 dias anteriores: ${before.won} de ${before.closed}.`, link: "crm/relatorio" });
    }
  }

  const goals = await getGoals(id);
  if (goals) {
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
    const expected = now.getUTCDate() / daysInMonth;
    const since = monthStart.toISOString();
    const check = async (label: string, goal: number | null | undefined, actual: () => Promise<number>) => {
      if (!goal) return;
      const value = await actual();
      if (value < goal * expected * HDA_LIMITS.goalTolerance) {
        out.push({ kind: "META_ABAIXO", severity: "ATENCAO", title: `Meta de ${label} abaixo do ritmo`, detail: `Realizado ${value} de ${goal} no mês (esperado até hoje: cerca de ${Math.round(goal * expected)}).`, link: "marketing/metas" });
      }
    };
    await check("leads", goals.leads, () => count("SELECT COUNT(*) c FROM contacts WHERE company_id = ? AND created_at >= ?", id, since));
    await check("clientes novos", goals.new_customers, () =>
      count("SELECT COUNT(DISTINCT o.contact_id) c FROM opportunities o JOIN pipeline_stages s ON s.id = o.stage_id WHERE o.company_id = ? AND s.is_won = 1 AND o.closed_at >= ?", id, since)
    );
  }

  const order: Record<HdaSeverity, number> = { CRITICO: 0, ATENCAO: 1, INFORMACAO: 2 };
  return [...out, ...extra].sort((a, b) => order[a.severity] - order[b.severity]);
}
