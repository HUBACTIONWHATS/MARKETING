/**
 * Operação do atendimento: etiquetas, responsável, distribuição de leads,
 * histórico, filtros da caixa de entrada e a trava de envio real.
 * Tudo escopado por company_id; a rota já validou o vínculo do usuário.
 */
import { listConversations, type ConversationListItem } from "./attendance";
import { db } from "./db";
import { isActiveMember } from "./models";

/**
 * Trava de envio REAL pela Cloud API. Desligada por padrão: só a variável
 * WHATSAPP_SEND_ENABLED="true" no servidor libera. Receber continua funcionando.
 */
export function realSendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WHATSAPP_SEND_ENABLED === "true";
}

// --- Histórico ---------------------------------------------------------------

export type ConversationEventKind = "RESPONSAVEL" | "DISTRIBUICAO" | "ETIQUETA_ADICIONADA" | "ETIQUETA_REMOVIDA" | "ENCERRADA";

export interface ConversationEvent {
  kind: ConversationEventKind;
  detail: string | null;
  created_at: string;
  user_name: string | null;
}

export async function logConversationEvent(companyId: number, conversationId: number, userId: number | null, kind: ConversationEventKind, detail: string | null = null): Promise<void> {
  await db.run(
    "INSERT INTO conversation_events (company_id, conversation_id, user_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    companyId,
    conversationId,
    userId,
    kind,
    detail,
    new Date().toISOString()
  );
}

export function listConversationEvents(companyId: number, conversationId: number): Promise<ConversationEvent[]> {
  return db.all<ConversationEvent>(
    `SELECT e.kind, e.detail, e.created_at, u.name AS user_name
     FROM conversation_events e LEFT JOIN users u ON u.id = e.user_id
     WHERE e.company_id = ? AND e.conversation_id = ? ORDER BY e.id DESC LIMIT 50`,
    companyId,
    conversationId
  );
}

// --- Etiquetas ----------------------------------------------------------------

export interface Label {
  id: number;
  name: string;
}

export function listLabels(companyId: number): Promise<Label[]> {
  return db.all<Label>("SELECT id, name FROM labels WHERE company_id = ? ORDER BY name", companyId);
}

async function conversationExists(companyId: number, conversationId: number): Promise<boolean> {
  return !!(await db.get("SELECT 1 AS x FROM conversations WHERE id = ? AND company_id = ?", conversationId, companyId));
}

/** Cria a etiqueta na empresa (se preciso) e marca a conversa. */
export async function addLabel(companyId: number, conversationId: number, rawName: string, userId: number): Promise<boolean> {
  const name = rawName.trim().replace(/\s+/g, " ").slice(0, 40);
  if (!name || !(await conversationExists(companyId, conversationId))) return false;
  await db.run("INSERT INTO labels (company_id, name, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", companyId, name, new Date().toISOString());
  const label = (await db.get<Label>("SELECT id, name FROM labels WHERE company_id = ? AND name = ?", companyId, name))!;
  const result = await db.run(
    "INSERT INTO conversation_labels (company_id, conversation_id, label_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    companyId,
    conversationId,
    label.id
  );
  if (result.changes > 0) await logConversationEvent(companyId, conversationId, userId, "ETIQUETA_ADICIONADA", label.name);
  return true;
}

export async function removeLabel(companyId: number, conversationId: number, labelId: number, userId: number): Promise<void> {
  const label = await db.get<Label>("SELECT id, name FROM labels WHERE id = ? AND company_id = ?", labelId, companyId);
  if (!label) return;
  const result = await db.run(
    "DELETE FROM conversation_labels WHERE company_id = ? AND conversation_id = ? AND label_id = ?",
    companyId,
    conversationId,
    labelId
  );
  if (result.changes > 0) await logConversationEvent(companyId, conversationId, userId, "ETIQUETA_REMOVIDA", label.name);
}

export async function labelsByConversation(companyId: number): Promise<Map<number, Label[]>> {
  const rows = await db.all<{ conversation_id: number; id: number; name: string }>(
    `SELECT cl.conversation_id, l.id, l.name FROM conversation_labels cl
     JOIN labels l ON l.id = cl.label_id WHERE cl.company_id = ? ORDER BY l.name`,
    companyId
  );
  const map = new Map<number, Label[]>();
  for (const r of rows) {
    if (!map.has(r.conversation_id)) map.set(r.conversation_id, []);
    map.get(r.conversation_id)!.push({ id: r.id, name: r.name });
  }
  return map;
}

// --- Responsável e distribuição ----------------------------------------------

export type LeadDistribution = "MANUAL" | "RODIZIO";

/** Define (ou remove) o responsável. Não mexe no status nem encerra a espera. */
export async function setAssignee(companyId: number, conversationId: number, assigneeId: number | null, byUserId: number): Promise<boolean> {
  if (assigneeId !== null && !(await isActiveMember(companyId, assigneeId))) return false;
  const result = await db.run(
    "UPDATE conversations SET assigned_user_id = ?, updated_at = ? WHERE id = ? AND company_id = ?",
    assigneeId,
    new Date().toISOString(),
    conversationId,
    companyId
  );
  if (result.changes === 0) return false;
  const who = assigneeId === null ? undefined : await db.get<{ name: string }>("SELECT name FROM users WHERE id = ?", assigneeId);
  await logConversationEvent(companyId, conversationId, byUserId, "RESPONSAVEL", who?.name ?? "sem responsável");
  return true;
}

export async function setLeadDistribution(companyId: number, mode: LeadDistribution): Promise<void> {
  await db.run("UPDATE companies SET lead_distribution = ? WHERE id = ?", mode, companyId);
}

export async function getLeadDistribution(companyId: number): Promise<LeadDistribution> {
  const row = await db.get<{ lead_distribution: LeadDistribution }>("SELECT lead_distribution FROM companies WHERE id = ?", companyId);
  return row?.lead_distribution === "RODIZIO" ? "RODIZIO" : "MANUAL";
}

/**
 * Distribui uma conversa SEM responsável para o atendente ativo com menos
 * conversas abertas (empate: quem recebeu há mais tempo). Só quando a empresa
 * ligou a distribuição.
 */
export async function distributeConversation(companyId: number, conversationId: number): Promise<number | null> {
  if ((await getLeadDistribution(companyId)) !== "RODIZIO") return null;
  const next = await db.get<{ user_id: number; name: string }>(
    `SELECT m.user_id, u.name,
            (SELECT COUNT(*) FROM conversations c WHERE c.company_id = m.company_id AND c.assigned_user_id = m.user_id AND c.status != 'ENCERRADO') AS abertas,
            (SELECT COALESCE(MAX(e.id), 0) FROM conversation_events e WHERE e.company_id = m.company_id AND e.kind = 'DISTRIBUICAO' AND e.detail = CAST(m.user_id AS TEXT)) AS ultima
     FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.company_id = ? AND m.role = 'AGENT' AND m.disabled_at IS NULL AND u.active = 1
     ORDER BY abertas, ultima, m.user_id LIMIT 1`,
    companyId
  );
  if (!next) return null;
  const result = await db.run(
    "UPDATE conversations SET assigned_user_id = ? WHERE id = ? AND company_id = ? AND assigned_user_id IS NULL",
    next.user_id,
    conversationId,
    companyId
  );
  if (result.changes === 0) return null;
  await logConversationEvent(companyId, conversationId, null, "DISTRIBUICAO", String(next.user_id));
  return next.user_id;
}

// --- Caixa de entrada --------------------------------------------------------

export interface InboxFilters {
  status: string;
  /** "" = todos, "eu", "sem" ou id do usuário. */
  assignee: string;
  labelId: number | null;
  channel: string;
}

export function parseInboxFilters(q: Record<string, unknown>): InboxFilters {
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    status: text(q.status),
    assignee: text(q.responsavel),
    labelId: Number(text(q.etiqueta)) || null,
    channel: text(q.canal),
  };
}

export interface InboxItem extends ConversationListItem {
  labels: Label[];
  assignee_name: string | null;
  /** Origem do contato (código de LeadSource) e campanha, quando houver evidência. */
  source: string;
  campaign_name: string | null;
}

export async function listInbox(companyId: number, userId: number, filters: InboxFilters): Promise<InboxItem[]> {
  const [conversations, labels] = await Promise.all([listConversations(companyId), labelsByConversation(companyId)]);
  const extras = await db.all<{ id: number; assignee_name: string | null; source: string | null; campaign_name: string | null }>(
    `SELECT co.id, u.name AS assignee_name, ct.source,
            COALESCE((SELECT mc.name FROM marketing_campaigns mc WHERE mc.company_id = co.company_id AND mc.external_id = ct.external_campaign_id LIMIT 1),
                     ct.utm_campaign) AS campaign_name
     FROM conversations co
     JOIN contacts ct ON ct.id = co.contact_id
     LEFT JOIN users u ON u.id = co.assigned_user_id
       AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.company_id = co.company_id)
     WHERE co.company_id = ?`,
    companyId
  );
  const byId = new Map(extras.map((e) => [e.id, e]));
  return conversations
    .map((c) => ({
      ...c,
      labels: labels.get(c.id) ?? [],
      assignee_name: byId.get(c.id)?.assignee_name ?? null,
      source: byId.get(c.id)?.source ?? "DESCONHECIDA",
      campaign_name: byId.get(c.id)?.campaign_name ?? null,
    }))
    .filter((c) => {
      if (filters.status && c.status !== filters.status) return false;
      if (filters.channel && c.channel !== filters.channel) return false;
      if (filters.assignee === "eu" && c.assigned_user_id !== userId) return false;
      if (filters.assignee === "sem" && c.assigned_user_id !== null) return false;
      if (/^\d+$/.test(filters.assignee) && c.assigned_user_id !== Number(filters.assignee)) return false;
      if (filters.labelId && !c.labels.some((l) => l.id === filters.labelId)) return false;
      return true;
    });
}

export interface CentralInboxRow {
  id: number;
  company_id: number;
  company_name: string;
  contact_name: string;
  status: ConversationListItem["status"];
  channel: string;
  updated_at: string;
  assigned_user_id: number | null;
}

/** Conversas abertas de TODAS as empresas em que o usuário tem vínculo ativo — e só delas. */
export function listCentralInbox(userId: number, companyId: number | null = null, limit = 200): Promise<CentralInboxRow[]> {
  return db.all<CentralInboxRow>(
    `SELECT co.id, co.company_id, c.name AS company_name, ct.name AS contact_name, co.status, co.channel, co.updated_at, co.assigned_user_id
     FROM memberships m
     JOIN companies c ON c.id = m.company_id AND c.suspended = 0
     JOIN conversations co ON co.company_id = m.company_id
     JOIN contacts ct ON ct.id = co.contact_id
     WHERE m.user_id = ? AND m.disabled_at IS NULL AND co.status != 'ENCERRADO'
       AND (CAST(? AS INTEGER) IS NULL OR co.company_id = ?)
     ORDER BY co.updated_at DESC LIMIT ?`,
    userId,
    companyId,
    companyId,
    limit
  );
}

// --- Mensagens recebidas -----------------------------------------------------

/** Já registrada? Evita até abrir conversa nova quando a Meta reentrega o mesmo evento. */
export async function isDuplicateInbound(companyId: number, externalId: string): Promise<boolean> {
  return !!(await db.get("SELECT 1 AS x FROM messages WHERE company_id = ? AND external_id = ?", companyId, externalId));
}

/** A Meta avisou que a entrega falhou: registra a falha na própria mensagem. */
export async function markDeliveryFailed(companyId: number, externalId: string): Promise<void> {
  await db.run("UPDATE messages SET send_status = 'FALHOU' WHERE company_id = ? AND external_id = ?", companyId, externalId);
}
