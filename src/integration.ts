/**
 * Integração com o HUB ACTION GERAL: leitura de AGREGADOS, servidor a
 * servidor. Nenhum nome, telefone ou mensagem sai daqui. Desligada enquanto
 * INTEGRATION_SHARED_SECRET não tiver ao menos 32 caracteres.
 */
import crypto from "crypto";
import { db } from "./db";

export const SUMMARY_PATH = "/integration/v1/summary";
/** Lista de empresas (id, nome e vínculo) para o GERAL montar a tela de vínculo. Só nomes de empresas. */
export const COMPANIES_PATH = "/integration/v1/companies";
/** Vincula ou desvincula UMA empresa já existente; nunca cria nem apaga cadastro. */
export const LINK_PATH = "/integration/v1/companies/link";
const MAX_SKEW_SECONDS = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function integrationSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = env.INTEGRATION_SHARED_SECRET ?? "";
  return secret.length >= 32 ? secret : null;
}

export function signRequest(secret: string, timestamp: string, method: string, path: string): string {
  return `sha256=${crypto.createHmac("sha256", secret).update(`${timestamp}.${method}.${path}`).digest("hex")}`;
}

export function verifyRequest(secret: string, timestamp: string | undefined, signature: string | undefined, now: Date = new Date()): boolean {
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  return verifySigned(secret, timestamp, signature, "GET", SUMMARY_PATH, now);
}

/**
 * Mesma conferência para as outras rotas: a assinatura cobre o método e o caminho (e, na escrita, os campos:
 * "<caminho>.<id da empresa>.<uuid>"), então uma assinatura do resumo não serve para listar nem para vincular.
 */
export function verifySigned(secret: string, timestamp: string | undefined, signature: string | undefined, method: string, payload: string, now: Date = new Date()): boolean {
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return false;
  const expected = Buffer.from(signRequest(secret, timestamp, method, payload));
  const received = Buffer.from(signature);
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

/** Empresas do CRM para a tela de vínculo do GERAL: id, nome e o UUID vinculado (ou null). Nenhum dado de cliente. */
export async function listCompaniesForLink(): Promise<{ id: number; name: string; externalId: string | null }[]> {
  const rows = await db.all<{ id: number; name: string; external_company_id: string | null }>("SELECT id, name, external_company_id FROM companies ORDER BY name, id");
  return rows.map((r) => ({ id: Number(r.id), name: r.name, externalId: r.external_company_id ?? null }));
}

/** Vincula a empresa do CRM ao id da mesma empresa no GERAL (ou desfaz com vazio). */
export async function linkExternalCompany(companyId: number, externalId: string): Promise<{ ok: boolean; error?: string }> {
  const value = externalId.trim().toLowerCase();
  if (value && !UUID.test(value)) return { ok: false, error: "O identificador precisa ser o UUID da empresa no HUB ACTION." };
  if (value && (await db.get("SELECT 1 AS x FROM companies WHERE external_company_id = ? AND id != ?", value, companyId))) {
    return { ok: false, error: "Este identificador já está vinculado a outra empresa." };
  }
  await db.run("UPDATE companies SET external_company_id = ? WHERE id = ?", value || null, companyId);
  return { ok: true };
}

export interface CompanySummaryOut {
  externalId: string;
  name: string;
  contacts30d: number;
  openConversations: number;
  waiting: number;
  simulatedConversations: number;
  openOpportunities: number;
  potentialCents: number;
  won30d: number;
  wonCents30d: number;
  lost30d: number;
}

export async function buildSummary(now: Date = new Date()): Promise<CompanySummaryOut[]> {
  const since = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  const companies = await db.all<{ id: number; name: string; external_company_id: string }>(
    "SELECT id, name, external_company_id FROM companies WHERE external_company_id IS NOT NULL ORDER BY name"
  );
  const out: CompanySummaryOut[] = [];
  for (const c of companies) {
    const one = async (sql: string, ...params: unknown[]) => Number((await db.get<{ v: number | null }>(sql, ...params))?.v ?? 0);
    const opps = "FROM opportunities o JOIN pipeline_stages s ON s.id = o.stage_id WHERE o.company_id = ?";
    out.push({
      externalId: c.external_company_id,
      name: c.name,
      contacts30d: await one("SELECT COUNT(*) AS v FROM contacts WHERE company_id = ? AND created_at >= ?", c.id, since),
      openConversations: await one("SELECT COUNT(*) AS v FROM conversations WHERE company_id = ? AND status != 'ENCERRADO'", c.id),
      waiting: await one("SELECT COUNT(*) AS v FROM wait_episodes WHERE company_id = ? AND ended_at IS NULL", c.id),
      simulatedConversations: await one("SELECT COUNT(*) AS v FROM conversations WHERE company_id = ? AND channel = 'SIMULADO'", c.id),
      openOpportunities: await one(`SELECT COUNT(*) AS v ${opps} AND s.is_won = 0 AND s.is_lost = 0`, c.id),
      potentialCents: await one(`SELECT SUM(o.value_cents) AS v ${opps} AND s.is_won = 0 AND s.is_lost = 0`, c.id),
      won30d: await one(`SELECT COUNT(*) AS v ${opps} AND s.is_won = 1 AND o.closed_at >= ?`, c.id, since),
      wonCents30d: await one(`SELECT SUM(o.value_cents) AS v ${opps} AND s.is_won = 1 AND o.closed_at >= ?`, c.id, since),
      lost30d: await one(`SELECT COUNT(*) AS v ${opps} AND s.is_lost = 1 AND o.closed_at >= ?`, c.id, since),
    });
  }
  return out;
}
