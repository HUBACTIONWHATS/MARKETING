/** Telas da operação: painel da conversa e caixa de entrada central. */
import { LEAD_SOURCES, SOURCE_LABELS, type LeadSource } from "./attribution";
import type { CentralInboxRow, ConversationEvent, InboxItem } from "./ops";
import { escapeHtml, page } from "./views";

const EVENT_LABELS: Record<ConversationEvent["kind"], string> = {
  RESPONSAVEL: "Responsável definido",
  DISTRIBUICAO: "Distribuído automaticamente",
  ETIQUETA_ADICIONADA: "Etiqueta adicionada",
  ETIQUETA_REMOVIDA: "Etiqueta removida",
  ENCERRADA: "Atendimento encerrado",
};

const STATUS_LABELS: Record<CentralInboxRow["status"], string> = {
  AUTO: "Automático",
  AGUARDANDO_HUMANO: "Aguardando atendente",
  HUMANO: "Em atendimento",
  AGUARDANDO_CLIENTE: "Aguardando cliente",
  ENCERRADO: "Encerrado",
};

const when = (iso: string) => new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

export function conversationOpsPanel(opts: {
  companyId: number;
  conversationId: number;
  companyName: string;
  assignedUserId: number | null;
  members: { user_id: number; name: string }[];
  origin: InboxItem;
  events: ConversationEvent[];
}): string {
  const base = `/empresa/${opts.companyId}/conversas/${opts.conversationId}`;
  const source = (LEAD_SOURCES as string[]).includes(opts.origin.source) ? SOURCE_LABELS[opts.origin.source as LeadSource] : opts.origin.source;
  const labels = opts.origin.labels
    .map(
      (l) => `<form method="post" action="${base}/etiquetas/${l.id}/remover" style="display:inline">
        <button type="submit" class="btn btn-small" title="Remover etiqueta">${escapeHtml(l.name)} &times;</button>
      </form>`
    )
    .join(" ");
  const events = opts.events
    .map((e) => {
      const detail = e.kind === "DISTRIBUICAO" ? (opts.members.find((m) => String(m.user_id) === e.detail)?.name ?? "") : (e.detail ?? "");
      return `<li class="meta">${when(e.created_at)} &middot; ${EVENT_LABELS[e.kind]}${detail ? `: ${escapeHtml(detail)}` : ""}${e.user_name ? ` (por ${escapeHtml(e.user_name)})` : ""}</li>`;
    })
    .join("");
  return `<div class="panel">
    <h3>Atendimento</h3>
    <p class="meta">Empresa: ${escapeHtml(opts.companyName)} &middot; Origem: ${escapeHtml(source)} &middot; Campanha: ${opts.origin.campaign_name ? escapeHtml(opts.origin.campaign_name) : "não informada"}</p>
    <form method="post" action="${base}/responsavel" class="inline-form">
      <select name="responsavel" aria-label="Responsável"><option value="">Sem responsável</option>${opts.members
        .map((m) => `<option value="${m.user_id}" ${m.user_id === opts.assignedUserId ? "selected" : ""}>${escapeHtml(m.name)}</option>`)
        .join("")}</select>
      <button type="submit" class="btn btn-small">Definir responsável</button>
    </form>
    <p style="margin-top:0.6rem">${labels || '<span class="meta">Sem etiquetas.</span>'}</p>
    <form method="post" action="${base}/etiquetas" class="inline-form">
      <input type="text" name="nome" maxlength="40" required placeholder="Nova etiqueta" />
      <button type="submit" class="btn btn-small">Adicionar</button>
    </form>
    ${events ? `<ul style="margin-top:0.75rem;padding-left:1rem">${events}</ul>` : ""}
  </div>`;
}

export function centralInboxPage(opts: {
  companies: { company_id: number; company_name: string }[];
  companyId: number | null;
  rows: CentralInboxRow[];
  userId: number;
}): string {
  const rows = opts.rows
    .map(
      (r) => `<li><a href="/empresa/${r.company_id}/conversas/${r.id}">
        <div><div><strong>${escapeHtml(r.contact_name)}</strong></div>
        <div class="meta">${escapeHtml(r.company_name)} &middot; ${when(r.updated_at)}${r.assigned_user_id === opts.userId ? " &middot; sua" : ""}</div></div>
        <span>${r.channel === "SIMULADO" ? '<span class="badge">simulada</span> ' : ""}<span class="badge">${STATUS_LABELS[r.status]}</span></span>
      </a></li>`
    )
    .join("");
  return page(
    "Caixa de entrada central — HUB ACTION",
    `<div style="max-width:900px;margin:0 auto;padding:1.5rem">
      <div class="toolbar"><h2 style="margin:0">Caixa de entrada central</h2><a class="btn btn-small" href="/">&larr; Voltar</a></div>
      <form method="get" action="/caixa-de-entrada" class="inline-form" style="margin-bottom:0.75rem">
        <select name="empresa" aria-label="Empresa"><option value="">Todas as minhas empresas</option>${opts.companies
          .map((c) => `<option value="${c.company_id}" ${c.company_id === opts.companyId ? "selected" : ""}>${escapeHtml(c.company_name)}</option>`)
          .join("")}</select>
        <button type="submit" class="btn btn-small">Filtrar</button>
      </form>
      <ul class="conv-list">${rows || "<li class=\"meta\">Nenhuma conversa aberta.</li>"}</ul>
    </div>`
  );
}
