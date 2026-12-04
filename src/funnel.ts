/**
 * Relatório do funil: valor potencial, tempo em cada etapa, conversão, origem
 * e desempenho por responsável. Só o que está registrado: oportunidades
 * anteriores ao histórico não ganham datas inventadas.
 */
import { listStages } from "./crm";
import { db } from "./db";

export interface StageReport {
  id: number;
  name: string;
  isWon: boolean;
  isLost: boolean;
  count: number;
  valueCents: number;
  /** Média de dias de quem já saiu da etapa (null: ninguém saiu desde que há histórico). */
  avgDaysLeft: number | null;
  /** Média de dias de quem está nela agora (null: sem histórico). */
  avgDaysHere: number | null;
}

export interface GroupReport {
  key: string;
  total: number;
  won: number;
  lost: number;
  openValueCents: number;
  wonValueCents: number;
}

export interface FunnelReport {
  stages: StageReport[];
  total: number;
  open: number;
  won: number;
  lost: number;
  potentialCents: number;
  wonCents: number;
  /** Ganhas sobre encerradas; null quando nada foi encerrado. */
  winRate: number | null;
  bySource: GroupReport[];
  byResponsible: GroupReport[];
  withoutHistory: number;
}

interface OppRow {
  id: number;
  stage_id: number;
  value_cents: number;
  closed_at: string | null;
  source: string | null;
  responsible_name: string | null;
  is_won: number;
  is_lost: number;
}

const DAY_MS = 86_400_000;
const average = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

function group(rows: OppRow[], keyOf: (r: OppRow) => string): GroupReport[] {
  const map = new Map<string, GroupReport>();
  for (const r of rows) {
    const key = keyOf(r);
    const g = map.get(key) ?? { key, total: 0, won: 0, lost: 0, openValueCents: 0, wonValueCents: 0 };
    g.total += 1;
    if (r.is_won) {
      g.won += 1;
      g.wonValueCents += Number(r.value_cents);
    } else if (r.is_lost) g.lost += 1;
    else g.openValueCents += Number(r.value_cents);
    map.set(key, g);
  }
  return [...map.values()].sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
}

export async function funnelReport(companyId: number, now: Date = new Date()): Promise<FunnelReport> {
  const stages = await listStages(companyId);
  const rows = await db.all<OppRow>(
    `SELECT o.id, o.stage_id, o.value_cents, o.closed_at, c.source, u.name AS responsible_name, s.is_won, s.is_lost
     FROM opportunities o
     JOIN pipeline_stages s ON s.id = o.stage_id
     JOIN contacts c ON c.id = o.contact_id
     LEFT JOIN users u ON u.id = o.responsible_user_id
       AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.company_id = o.company_id)
     WHERE o.company_id = ?`,
    companyId
  );
  const history = await db.all<{ opportunity_id: number; to_stage_id: number; changed_at: string }>(
    "SELECT opportunity_id, to_stage_id, changed_at FROM opportunity_stage_history WHERE company_id = ? ORDER BY opportunity_id, id",
    companyId
  );

  const left = new Map<number, number[]>();
  const current = new Map<number, { stageId: number; since: string }>();
  for (const h of history) {
    const previous = current.get(h.opportunity_id);
    if (previous) {
      const days = (Date.parse(h.changed_at) - Date.parse(previous.since)) / DAY_MS;
      left.set(previous.stageId, [...(left.get(previous.stageId) ?? []), Math.max(0, days)]);
    }
    current.set(h.opportunity_id, { stageId: h.to_stage_id, since: h.changed_at });
  }

  const stageReports = stages.map((s) => {
    const here = rows.filter((r) => r.stage_id === s.id);
    const ages = here
      .map((r) => current.get(r.id))
      .filter((c): c is { stageId: number; since: string } => !!c && c.stageId === s.id)
      .map((c) => Math.max(0, (now.getTime() - Date.parse(c.since)) / DAY_MS));
    return {
      id: s.id,
      name: s.name,
      isWon: !!s.is_won,
      isLost: !!s.is_lost,
      count: here.length,
      valueCents: here.reduce((sum, r) => sum + Number(r.value_cents), 0),
      avgDaysLeft: average(left.get(s.id) ?? []),
      avgDaysHere: s.is_won || s.is_lost ? null : average(ages),
    };
  });

  const won = rows.filter((r) => r.is_won);
  const lost = rows.filter((r) => r.is_lost);
  const open = rows.filter((r) => !r.is_won && !r.is_lost);
  return {
    stages: stageReports,
    total: rows.length,
    open: open.length,
    won: won.length,
    lost: lost.length,
    potentialCents: open.reduce((sum, r) => sum + Number(r.value_cents), 0),
    wonCents: won.reduce((sum, r) => sum + Number(r.value_cents), 0),
    winRate: won.length + lost.length ? won.length / (won.length + lost.length) : null,
    bySource: group(rows, (r) => r.source ?? "DESCONHECIDA"),
    byResponsible: group(rows, (r) => r.responsible_name ?? "Sem responsável"),
    withoutHistory: rows.filter((r) => !current.has(r.id)).length,
  };
}
