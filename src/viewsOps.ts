/** Telas da operação: painel da conversa e caixa de entrada central. */
import { LEAD_SOURCES, SOURCE_LABELS, type LeadSource } from "./attribution";
import type { CentralInboxRow, ConversationEvent, InboxItem } from "./ops";
import type { FunnelReport, GroupReport } from "./funnel";
import type { HdaSignal } from "./hda";
import type { Company, Role, User } from "./models";
import { appShell, escapeHtml, page } from "./views";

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
      <form method="get" action="/caixa-de-entrada" class="filter-bar">
        <select name="empresa" aria-label="Empresa"><option value="">Todas as minhas empresas</option>${opts.companies
          .map((c) => `<option value="${c.company_id}" ${c.company_id === opts.companyId ? "selected" : ""}>${escapeHtml(c.company_name)}</option>`)
          .join("")}</select>
        <button type="submit" class="btn btn-small">Filtrar</button>
      </form>
      <ul class="conv-list">${rows || "<li class=\"meta\">Nenhuma conversa aberta.</li>"}</ul>
    </div>`
  );
}

const money = (cents: number) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const percent = (v: number | null) => (v === null ? "—" : `${Math.round(v * 100)}%`);
const days = (v: number | null) => (v === null ? "—" : `${v.toFixed(1).replace(".", ",")} d`);
const table = (head: string[], rows: string[][]) =>
  `<div style="overflow-x:auto"><table class="hours-table"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead>
  <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("") || `<tr><td colspan="${head.length}" class="meta">Sem dados.</td></tr>`}</tbody></table></div>`;

const groupRows = (rows: GroupReport[], label: (key: string) => string) =>
  rows.map((g) => [escapeHtml(label(g.key)), String(g.total), String(g.won), String(g.lost), percent(g.won + g.lost ? g.won / (g.won + g.lost) : null), money(g.openValueCents), money(g.wonValueCents)]);

export function funnelReportPage(opts: { company: Company; user: User; role: Role; report: FunnelReport }): string {
  const r = opts.report;
  const head = ["", "Total", "Ganhas", "Perdidas", "Conversão", "Em aberto", "Vendido"];
  return appShell({
    company: opts.company,
    user: opts.user,
    role: opts.role,
    active: "crm",
    body: `<div class="toolbar"><h2 style="margin:0">Relatório do funil</h2><a class="btn btn-small" href="/empresa/${opts.company.id}/crm">&larr; Funil</a></div>
      <p class="meta">${r.total} oportunidade(s) &middot; ${r.open} em aberto (${money(r.potentialCents)} potenciais) &middot; ${r.won} ganhas (${money(r.wonCents)}) &middot; ${r.lost} perdidas &middot; conversão ${percent(r.winRate)}</p>
      ${r.withoutHistory ? `<p class="meta">${r.withoutHistory} oportunidade(s) são anteriores ao histórico de etapas e ficam fora do tempo por etapa.</p>` : ""}
      <div class="panel"><h3>Etapas</h3>${table(["Etapa", "Oportunidades", "Valor", "Tempo até sair (média)", "Há quanto tempo estão (média)"], r.stages.map((s) => [escapeHtml(s.name), String(s.count), money(s.valueCents), days(s.avgDaysLeft), days(s.avgDaysHere)]))}</div>
      <div class="panel"><h3>Origem dos leads</h3>${table(["Origem", ...head.slice(1)], groupRows(r.bySource, (k) => SOURCE_LABELS[k as LeadSource] ?? k))}</div>
      <div class="panel"><h3>Por responsável</h3>${table(["Responsável", ...head.slice(1)], groupRows(r.byResponsible, (k) => k))}</div>`,
  });
}

export function adminFunnelPage(opts: { companies: { id: number; name: string }[]; selected: number | null; rows: { company: { name: string }; report: FunnelReport }[] }): string {
  return page(
    "Funil consolidado — HUB ACTION",
    `<div style="max-width:1000px;margin:0 auto;padding:1.5rem">
      <div class="toolbar"><h2 style="margin:0">Funil consolidado</h2><a class="btn btn-small" href="/admin">&larr; Voltar</a></div>
      <form method="get" action="/admin/funil" class="filter-bar">
        <select name="empresa" aria-label="Empresa"><option value="">Todas as empresas</option>${opts.companies.map((c) => `<option value="${c.id}" ${c.id === opts.selected ? "selected" : ""}>${escapeHtml(c.name)}</option>`).join("")}</select>
        <button type="submit" class="btn btn-small">Filtrar</button>
      </form>
      ${table(["Empresa", "Oportunidades", "Em aberto", "Valor potencial", "Ganhas", "Vendido", "Conversão"], opts.rows.map(({ company, report: r }) => [escapeHtml(company.name), String(r.total), String(r.open), money(r.potentialCents), String(r.won), money(r.wonCents), percent(r.winRate)]))}
    </div>`
  );
}

const SEVERITY: Record<HdaSignal["severity"], string> = { CRITICO: "Crítico", ATENCAO: "Atenção", INFORMACAO: "Informação" };

export function hdaPage(opts: { company: Company; user: User; role: Role; signals: HdaSignal[]; demo: boolean }): string {
  const items = opts.signals
    .map(
      (s) => `<li><a href="/empresa/${opts.company.id}/${s.link}">
        <div><div><strong>${escapeHtml(s.title)}</strong></div><div class="meta">${escapeHtml(s.detail)}</div></div>
        <span class="badge ${s.severity === "CRITICO" ? "badge-aguardando" : ""}">${SEVERITY[s.severity]}</span>
      </a></li>`
    )
    .join("");
  return appShell({
    company: opts.company,
    user: opts.user,
    role: opts.role,
    active: "hda",
    body: `<div class="toolbar"><h2 style="margin:0">Assistente HDA</h2></div>
      <p class="meta">Regras fixas sobre os dados deste CRM. Não usa IA externa, não envia nada para fora e não altera registros.${opts.demo ? " Ambiente de demonstração: os dados podem ser fictícios." : ""}</p>
      <ul class="conv-list">${items || '<li class="meta">Nenhum ponto de atenção pelas regras atuais.</li>'}</ul>`,
  });
}
