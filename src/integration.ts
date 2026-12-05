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
/** Saúde da conexão do WhatsApp das empresas vinculadas: só leitura, só agregados. */
export const WHATSAPP_PATH = "/integration/v1/whatsapp";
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

export interface WhatsappConnectionOut {
  status: string;
  active: boolean;
  environment: string | null;
  phone: string | null;
  tokenOk: boolean | null;
  lastInboundAt: string | null;
  inbound24h: number;
  failures24h: number;
  duplicates24h: number;
  lastError: string | null;
}

export interface CompanyWhatsappOut {
  externalId: string;
  name: string;
  connections: WhatsappConnectionOut[];
}

/** Só os 4 últimos dígitos do número exibido; menos que isso não é mostrado. */
export function maskPhone(display: string | null | undefined): string | null {
  const digits = (display ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? `•••• ${digits.slice(-4)}` : null;
}

/**
 * Rótulo fixo do último erro: o texto livre guardado em last_verified_detail vem da Meta e pode trazer
 * identificadores, então ele NUNCA sai daqui — só serve para escolher um dos códigos abaixo.
 */
function whatsappErrorLabel(row: { last_verified_ok: number | null; last_verified_detail: string | null }, failures24h: number): string | null {
  if (row.last_verified_ok === 0) {
    const detail = row.last_verified_detail ?? "";
    if (detail.startsWith("Access Token não configurado")) return "TOKEN_AUSENTE";
    if (detail.startsWith("WABA ID não configurado")) return "WABA_AUSENTE";
    if (detail.startsWith("O Phone Number ID informado não pertence")) return "NUMERO_FORA_DO_WABA";
    return "VERIFICACAO_FALHOU";
  }
  return failures24h > 0 ? "FALHA_DE_ENVIO" : null;
}

/**
 * Saúde do WhatsApp de cada empresa VINCULADA ao GERAL (external_company_id preenchido). Lê só o que o CRM já
 * guarda — não chama a Meta, não decifra token. Os números de mensagens são da empresa (a mensagem não registra
 * por qual conexão chegou); hoje cada empresa tem no máximo uma conexão pela tela administrativa.
 */
export async function buildWhatsappStatus(now: Date = new Date()): Promise<CompanyWhatsappOut[]> {
  const since = new Date(now.getTime() - 86_400_000).toISOString();
  const companies = await db.all<{ id: number; name: string; external_company_id: string }>(
    "SELECT id, name, external_company_id FROM companies WHERE external_company_id IS NOT NULL ORDER BY name, id"
  );
  const out: CompanyWhatsappOut[] = [];
  for (const c of companies) {
    const rows = await db.all<{
      status: string;
      active: number;
      environment: string | null;
      display_phone_number: string | null;
      has_token: number;
      last_verified_ok: number | null;
      last_verified_detail: string | null;
    }>(
      `SELECT status, active, environment, display_phone_number, last_verified_ok, last_verified_detail,
              CASE WHEN access_token_encrypted IS NULL OR access_token_encrypted = '' THEN 0 ELSE 1 END AS has_token
       FROM whatsapp_connections WHERE company_id = ? ORDER BY id`,
      c.id
    );
    if (rows.length === 0) {
      out.push({ externalId: c.external_company_id, name: c.name, connections: [] });
      continue;
    }
    // Recebida de verdade = do cliente, com o id da Meta (wamid), em conversa do canal oficial.
    const inbound = "FROM messages m JOIN conversations co ON co.id = m.conversation_id WHERE m.company_id = ? AND co.channel = 'WHATSAPP_OFICIAL' AND m.author_type = 'CLIENTE' AND m.external_id IS NOT NULL";
    const last = await db.get<{ v: string | null }>(`SELECT MAX(m.created_at) AS v ${inbound}`, c.id);
    const inbound24h = Number((await db.get<{ v: number }>(`SELECT COUNT(*) AS v ${inbound} AND m.created_at >= ?`, c.id, since))?.v ?? 0);
    // Falha = resposta nossa recusada no envio ou com falha de entrega avisada pela Meta (send_status FALHOU).
    const failures24h = Number(
      (
        await db.get<{ v: number }>(
          "SELECT COUNT(*) AS v FROM messages m JOIN conversations co ON co.id = m.conversation_id WHERE m.company_id = ? AND co.channel = 'WHATSAPP_OFICIAL' AND m.author_type != 'CLIENTE' AND m.send_status = 'FALHOU' AND m.created_at >= ?",
          c.id,
          since
        )
      )?.v ?? 0
    );
    const lastInboundAt = last?.v && !Number.isNaN(new Date(last.v).getTime()) ? new Date(last.v).toISOString() : null;
    out.push({
      externalId: c.external_company_id,
      name: c.name,
      connections: rows.map((r) => ({
        status: r.status,
        active: Number(r.active) === 1,
        environment: r.environment ?? null,
        phone: maskPhone(r.display_phone_number),
        // Sem token guardado: sabidamente não serve. Com token: vale o último teste real feito em /admin/whatsapp
        // (null = nunca testado; não dá para saber sem chamar a Meta).
        tokenOk: !Number(r.has_token) ? false : r.last_verified_ok === null || r.last_verified_ok === undefined ? null : Number(r.last_verified_ok) === 1,
        lastInboundAt,
        inbound24h,
        failures24h,
        // Reentregas da Meta são descartadas sem registro (ver isDuplicateInbound): não há o que contar.
        duplicates24h: 0,
        lastError: whatsappErrorLabel(r, failures24h),
      })),
    });
  }
  return out;
}
