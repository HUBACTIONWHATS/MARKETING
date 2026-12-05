/** Funil, histórico, relatório, assistente HDA e rota de agregados para o HUB ACTION GERAL. */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { Browser, isolateEnv, listen, PASSWORD, type Running } from "./testing/harness";

isolateEnv("funil");

let At: typeof import("./attendance.js");
let Au: typeof import("./auth.js");
let C: typeof import("./crm.js");
let Dbm: typeof import("./db.js");
let F: typeof import("./funnel.js");
let H: typeof import("./hda.js");
let I: typeof import("./integration.js");
let M: typeof import("./models.js");
let web: Running;

test.before(async () => {
  At = await import("./attendance.js");
  Au = await import("./auth.js");
  C = await import("./crm.js");
  Dbm = await import("./db.js");
  F = await import("./funnel.js");
  H = await import("./hda.js");
  I = await import("./integration.js");
  M = await import("./models.js");
  const { app } = await import("./server.js");
  await Dbm.runMigrations();
  web = await listen(app);
});

test.after(async () => {
  await web.close();
  await Dbm.db.close();
});

let seq = 0;
async function user(opts: { companyId?: number; role?: "COMPANY_ADMIN" | "AGENT"; platform?: boolean }) {
  const email = `u${++seq}@funil.test`;
  const row = await Dbm.db.get<{ id: number }>(
    "INSERT INTO users (name, email, password_hash, is_platform_admin, active, created_at) VALUES (?, ?, ?, ?, 1, ?) RETURNING id",
    `Pessoa ${seq}`, email, Au.hashPassword(PASSWORD), opts.platform ? 1 : 0, new Date().toISOString()
  );
  if (opts.companyId) {
    await Dbm.db.run("INSERT INTO memberships (user_id, company_id, role, created_at) VALUES (?, ?, ?, ?)", row!.id, opts.companyId, opts.role, new Date().toISOString());
  }
  return { id: row!.id, email };
}

async function company() {
  const c = await M.createCompany(`Empresa Funil ${++seq}`);
  const admin = await user({ companyId: c.id, role: "COMPANY_ADMIN" });
  return { ...c, admin };
}

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

test("empresa criada pela plataforma nasce com as 8 etapas; modelo não substitui etapas em uso", async () => {
  const hub = await user({ platform: true });
  const browser = await new Browser(web.base).login(hub.email, "/admin");
  await browser.post("/admin/empresas", { name: "Nova pelo painel" });
  const created = (await Dbm.db.get<{ id: number }>("SELECT id FROM companies WHERE name = 'Nova pelo painel'"))!;
  assert.deepEqual((await C.listStages(created.id)).map((s) => s.name), [
    "Novo lead", "Primeiro contato", "Atendimento iniciado", "Negociação", "Agendamento", "Conversão", "Perdido", "Reativação",
  ]);

  const a = await company();
  await C.ensureDefaultPipelineStages(a.id);
  const contact = await At.findOrCreateContact(a.id, "Lead", "5511900001000");
  await C.createOpportunity({ companyId: a.id, contactId: contact.id, title: "x", valueCents: 1 });
  const before = (await C.listStages(a.id)).map((s) => s.id);
  assert.equal((await C.applyEnterpriseStages(a.id)).ok, false);
  assert.deepEqual((await C.listStages(a.id)).map((s) => s.id), before);
});

test("movimentação registra quem, de onde e para onde; relatório soma só a própria empresa", async () => {
  const a = await company();
  const other = await company();
  await C.applyEnterpriseStages(a.id);
  await C.applyEnterpriseStages(other.id);
  const stages = await C.listStages(a.id);
  const admin = await new Browser(web.base).login(a.admin.email, `/empresa/${a.id}/configuracoes`);

  for (const [i, value] of [["1", "100"], ["2", "250"], ["3", "40"]]) {
    await admin.post(`/empresa/${a.id}/crm/oportunidades`, { contact_name: `Lead ${i}`, contact_phone: `551190000200${i}`, title: `Opp ${i}`, value });
  }
  const opps = [...(await C.listOpportunitiesByStage(a.id)).values()].flat().sort((x, y) => x.id - y.id);
  await admin.post(`/empresa/${a.id}/crm/oportunidades/${opps[0].id}/mover`, { stage_id: String(stages.find((s) => s.is_won)!.id) });
  await admin.post(`/empresa/${a.id}/crm/oportunidades/${opps[1].id}/mover`, { stage_id: String(stages.find((s) => s.is_lost)!.id), lost_reason: "preço" });

  const history = (await C.listStageHistory(a.id)).filter((h) => h.opportunity_id === opps[0].id);
  assert.deepEqual(history.map((h) => [h.from_stage_name, h.to_stage_name]), [[null, "Novo lead"], ["Novo lead", "Conversão"]]);
  assert.ok(history[1].user_name);

  const otherContact = await At.findOrCreateContact(other.id, "De fora", "5511900002999");
  await C.createOpportunity({ companyId: other.id, contactId: otherContact.id, title: "de fora", valueCents: 999999 });

  const report = await F.funnelReport(a.id);
  assert.deepEqual([report.total, report.open, report.won, report.lost, report.potentialCents, report.wonCents, report.winRate], [3, 1, 1, 1, 4000, 10000, 0.5]);
  assert.equal(report.stages.find((s) => s.name === "Novo lead")!.avgDaysLeft! >= 0, true);
  assert.equal(report.withoutHistory, 0);

  const page = await admin.get(`/empresa/${a.id}/crm/relatorio`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.body, /9\.999,99/);
  assert.equal((await admin.get(`/empresa/${other.id}/crm/relatorio`)).status, 403);
  assert.equal((await admin.get("/admin/funil")).status, 403);
  assert.match((await admin.get(`/empresa/${a.id}/crm`)).body, /class="kanban"/);
});

test("HDA aponta lead sem resposta, atraso, retorno, agendamento e queda de conversão — só da empresa", async () => {
  const a = await company();
  const quiet = await company();
  await C.applyEnterpriseStages(a.id);
  const stages = await C.listStages(a.id);

  const lead = await At.findOrCreateContact(a.id, "Esperando", "5511900003000");
  const conv = await At.createConversation(a.id, lead.id, "MANUAL");
  await At.addMessage({ companyId: a.id, conversationId: conv.id, authorType: "CLIENTE", body: "oi", occurredAt: ago(10) });

  const silent = await At.createConversation(a.id, (await At.findOrCreateContact(a.id, "Sumiu", "5511900003001")).id, "MANUAL");
  await Dbm.db.run("UPDATE conversations SET status = 'AGUARDANDO_CLIENTE', updated_at = ? WHERE id = ?", ago(8), silent.id);

  const add = async (n: number, stageId: number, closedDaysAgo: number) => {
    const contact = await At.findOrCreateContact(a.id, `C${n}`, `55119000040${n}`);
    const opp = await C.createOpportunity({ companyId: a.id, contactId: contact.id, title: `o${n}`, valueCents: 100 });
    await Dbm.db.run("UPDATE opportunities SET stage_id = ?, closed_at = ? WHERE id = ?", stageId, ago(closedDaysAgo), opp.id);
  };
  const won = stages.find((s) => s.is_won)!.id;
  const lost = stages.find((s) => s.is_lost)!.id;
  for (let i = 10; i < 15; i++) await add(i, won, 45); // período anterior: 5 de 5
  for (let i = 20; i < 25; i++) await add(i, lost, 5); // recente: 0 de 5

  const scheduled = await At.findOrCreateContact(a.id, "Agendou", "5511900005000");
  await C.createOpportunity({ companyId: a.id, contactId: scheduled.id, title: "agendada", valueCents: 1, scheduledAt: ago(2) });

  const kinds = (await H.hdaSignals(a)).map((s) => s.kind);
  for (const kind of ["LEAD_SEM_RESPOSTA", "ATENDIMENTO_ATRASADO", "CLIENTE_SEM_RETORNO", "AGENDAMENTO_VENCIDO", "QUEDA_CONVERSAO"]) {
    assert.ok(kinds.includes(kind as never), kind);
  }
  assert.deepEqual(await H.hdaSignals(quiet), []);

  const admin = await new Browser(web.base).login(a.admin.email, `/empresa/${a.id}/configuracoes`);
  assert.equal((await admin.get(`/empresa/${a.id}/hda`)).status, 200);
  assert.equal((await admin.get(`/empresa/${quiet.id}/hda`)).status, 403);
});

test("agregados: desligados sem segredo, exigem assinatura recente e não levam dado pessoal", async () => {
  const a = await company();
  const hidden = await company();
  const contact = await At.findOrCreateContact(a.id, "Nome Sigiloso", "5511977776666");
  await At.createConversation(a.id, contact.id, "MANUAL");
  const externalId = "11111111-2222-4333-8444-555555555555";
  assert.equal((await I.linkExternalCompany(a.id, "nao-e-uuid")).ok, false);
  assert.equal((await I.linkExternalCompany(a.id, externalId)).ok, true);
  assert.equal((await I.linkExternalCompany(hidden.id, externalId)).ok, false, "um id para uma empresa só");

  const call = async (secret: string, ageSeconds = 0) => {
    const ts = String(Math.floor(Date.now() / 1000) - ageSeconds);
    const signature = `sha256=${crypto.createHmac("sha256", secret).update(`${ts}.GET./integration/v1/summary`).digest("hex")}`;
    return fetch(`${web.base}/integration/v1/summary`, { headers: { "x-hub-timestamp": ts, "x-hub-signature-256": signature } });
  };
  const secret = "x".repeat(40);
  assert.equal((await call(secret)).status, 404);

  process.env.INTEGRATION_SHARED_SECRET = secret;
  try {
    assert.equal((await call("y".repeat(40))).status, 401);
    assert.equal((await call(secret, 3600)).status, 401);
    const res = await call(secret);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("set-cookie"), null);
    const text = await res.text();
    assert.doesNotMatch(text, /Nome Sigiloso|977776666/);
    const body = JSON.parse(text) as { companies: { externalId: string; openConversations: number; simulatedConversations: number }[] };
    assert.deepEqual(body.companies.map((c) => [c.externalId, c.openConversations, c.simulatedConversations]), [[externalId, 1, 1]]);
  } finally {
    process.env.INTEGRATION_SHARED_SECRET = "";
  }
});

test("vínculo pelo GERAL: lista e vincula só com assinatura própria; não cria, não duplica e fica na auditoria", async () => {
  const a = await company();
  const b = await company();
  const secret = "v".repeat(40);
  const sign = (method: string, payload: string, key = secret) => {
    const ts = String(Math.floor(Date.now() / 1000));
    return { "x-hub-timestamp": ts, "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", key).update(`${ts}.${method}.${payload}`).digest("hex")}` };
  };
  const list = (headers: Record<string, string>) => fetch(`${web.base}/integration/v1/companies`, { headers });
  const link = (companyId: string, externalId: string, headers = sign("POST", `/integration/v1/companies/link.${companyId}.${externalId}`)) =>
    fetch(`${web.base}/integration/v1/companies/link`, { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ company_id: companyId, external_id: externalId }) });
  assert.equal((await list(sign("GET", "/integration/v1/companies"))).status, 404, "desligado sem segredo");

  process.env.INTEGRATION_SHARED_SECRET = secret;
  try {
    const uuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    assert.equal((await list(sign("GET", "/integration/v1/summary"))).status, 401, "assinatura do resumo não lista");
    assert.equal((await list(sign("GET", "/integration/v1/companies", "w".repeat(40)))).status, 401);
    const before = (await (await list(sign("GET", "/integration/v1/companies"))).json()) as { companies: { id: number; name: string; externalId: string | null }[] };
    assert.equal(before.companies.find((c) => c.id === a.id)?.externalId, null);
    assert.deepEqual(Object.keys(before.companies[0]).sort(), ["externalId", "id", "name"]);

    assert.equal((await link(String(a.id), uuid, sign("POST", `/integration/v1/companies/link.${b.id}.${uuid}`))).status, 401, "assinatura de outra empresa não vale");
    assert.equal((await link("999999", uuid)).status, 404, "não cria empresa");
    assert.equal((await link(String(a.id), "nao-e-uuid")).status, 409);
    assert.equal((await link(String(a.id), uuid)).status, 200);
    assert.equal((await link(String(b.id), uuid)).status, 409, "um id para uma empresa só");
    const after = (await (await list(sign("GET", "/integration/v1/companies"))).json()) as typeof before;
    assert.equal(after.companies.length, before.companies.length);
    assert.equal(after.companies.find((c) => c.id === a.id)?.externalId, uuid);
    assert.ok(await Dbm.db.get("SELECT 1 AS x FROM audit_log WHERE action = 'vinculo_hub_alterado' AND company_id = ?", a.id));
    assert.equal((await link(String(a.id), "")).status, 200, "desvincular");
    const end = (await (await list(sign("GET", "/integration/v1/companies"))).json()) as typeof before;
    assert.equal(end.companies.find((c) => c.id === a.id)?.externalId, null);
  } finally {
    process.env.INTEGRATION_SHARED_SECRET = "";
  }
});

test("saúde do WhatsApp pelo GERAL: só empresa vinculada, só agregados, telefone mascarado e nada de token", async () => {
  const W = await import("./whatsapp.js");
  const a = await company();
  const b = await company();
  const semConexao = await company();
  const secret = "z".repeat(40);
  const path = "/integration/v1/whatsapp";
  const sign = (payload: string, key = secret) => {
    const ts = String(Math.floor(Date.now() / 1000));
    return { "x-hub-timestamp": ts, "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", key).update(`${ts}.GET.${payload}`).digest("hex")}` };
  };
  const get = (headers: Record<string, string>) => fetch(`${web.base}${path}`, { headers });
  assert.equal((await get(sign(path))).status, 404, "desligado sem segredo");

  const uuidA = "abcdef01-2222-4333-8444-555555555555";
  const uuidSem = "99999999-2222-4333-8444-555555555555";
  assert.ok((await I.linkExternalCompany(a.id, uuidA.toUpperCase())).ok);
  assert.ok((await I.linkExternalCompany(semConexao.id, uuidSem)).ok);

  // Conexões: A (vinculada) e B (NÃO vinculada), as duas com token cifrado de mentira e número exibido.
  const tokenA = "iv-falso:tag-falsa:TOKEN-CIFRADO-DA-EMPRESA-A";
  await W.upsertConnection(a.id, "700000000000001", "800000000000001", "+55 11 91234-5678", "PRODUCAO");
  await W.upsertConnection(b.id, "700000000000002", "800000000000002", "+55 21 98888-7777", "TESTE");
  await Dbm.db.run("UPDATE whatsapp_connections SET access_token_encrypted = ?, last_verified_ok = 1, status = 'CONECTADO' WHERE company_id = ?", tokenA, a.id);
  await Dbm.db.run("UPDATE whatsapp_connections SET access_token_encrypted = ?, status = 'EM_VALIDACAO' WHERE company_id = ?", "iv:tag:TOKEN-DA-B", b.id);

  // Mensagens: em A, 2 recebidas nas últimas 24h + 1 antiga + 1 simulada (não conta) + 1 resposta com falha; em B, 1 recebida.
  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const twoHoursAgo = new Date(Date.now() - 7_200_000).toISOString();
  const contato = await At.findOrCreateContact(a.id, "Fulana Secreta da Silva", "5511977776666");
  const conv = await At.findOrCreateOpenConversation(a.id, contato.id, "AUTOMATICO", "WHATSAPP_OFICIAL");
  await At.addMessage({ companyId: a.id, conversationId: conv.id, authorType: "CLIENTE", body: "texto sigiloso antigo", externalId: "wamid.A-antiga", occurredAt: ago(3) });
  await At.addMessage({ companyId: a.id, conversationId: conv.id, authorType: "CLIENTE", body: "texto sigiloso um", externalId: "wamid.A-1", occurredAt: twoHoursAgo });
  await At.addMessage({ companyId: a.id, conversationId: conv.id, authorType: "CLIENTE", body: "texto sigiloso dois", externalId: "wamid.A-2", occurredAt: hourAgo });
  await At.addMessage({ companyId: a.id, conversationId: conv.id, authorType: "CLIENTE", body: "texto sigiloso dois", externalId: "wamid.A-2", occurredAt: hourAgo }); // reentrega: não duplica
  await At.addMessage({ companyId: a.id, conversationId: conv.id, authorType: "HUMANO", authorUserId: a.admin.id, body: "resposta que falhou", sendStatus: "FALHOU" });
  const contatoSim = await At.findOrCreateContact(a.id, "Cliente Simulado", "5511900001111");
  const convSim = await At.findOrCreateOpenConversation(a.id, contatoSim.id, "AUTOMATICO", "SIMULADO");
  await At.addMessage({ companyId: a.id, conversationId: convSim.id, authorType: "CLIENTE", body: "simulada" });
  const contatoB = await At.findOrCreateContact(b.id, "Beltrano Oculto", "5521966665555");
  const convB = await At.findOrCreateOpenConversation(b.id, contatoB.id, "AUTOMATICO", "WHATSAPP_OFICIAL");
  await At.addMessage({ companyId: b.id, conversationId: convB.id, authorType: "CLIENTE", body: "mensagem da B", externalId: "wamid.B-1", occurredAt: hourAgo });

  process.env.INTEGRATION_SHARED_SECRET = secret;
  try {
    assert.equal((await get(sign("/integration/v1/summary"))).status, 401, "assinatura do resumo não serve");
    assert.equal((await get(sign("/integration/v1/companies"))).status, 401, "assinatura da lista não serve");
    assert.equal((await get(sign(path, "w".repeat(40)))).status, 401);
    assert.equal((await get({})).status, 401);

    const res = await get(sign(path));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const text = await res.text();
    const json = JSON.parse(text) as { version: number; demo: boolean; companies: { externalId: string; name: string; connections: Record<string, unknown>[] }[] };
    assert.equal(json.version, 1);
    assert.equal(typeof json.demo, "boolean");
    assert.deepEqual(Object.keys(json).sort(), ["companies", "demo", "version"]);

    // Só as vinculadas; a B (com conexão e mensagem, mas sem vínculo) nunca aparece.
    assert.ok(!json.companies.some((c) => c.name === b.name));
    assert.ok(json.companies.every((c) => /^[0-9a-f-]{36}$/.test(c.externalId)));
    assert.deepEqual(json.companies.find((c) => c.externalId === uuidSem)?.connections, [], "vinculada sem conexão: lista vazia");

    const mine = json.companies.find((c) => c.externalId === uuidA);
    assert.ok(mine);
    assert.equal(mine.name, a.name);
    assert.deepEqual(Object.keys(mine).sort(), ["connections", "externalId", "name"]);
    assert.equal(mine.connections.length, 1);
    const conn = mine.connections[0];
    assert.deepEqual(Object.keys(conn).sort(), ["active", "duplicates24h", "environment", "failures24h", "inbound24h", "lastError", "lastInboundAt", "phone", "status", "tokenOk"]);
    assert.equal(conn.status, "CONECTADO");
    assert.equal(conn.active, true);
    assert.equal(conn.environment, "PRODUCAO");
    assert.equal(conn.phone, "•••• 5678");
    assert.equal(conn.tokenOk, true);
    assert.equal(conn.inbound24h, 2, "antiga, simulada e reentrega não contam");
    assert.equal(conn.lastInboundAt, hourAgo);
    assert.equal(conn.failures24h, 1);
    assert.equal(conn.duplicates24h, 0);
    assert.equal(conn.lastError, "FALHA_DE_ENVIO");

    // Nada sensível no corpo: telefones inteiros, nomes de contato, textos, tokens, ids da Meta.
    for (const forbidden of ["91234", "912345678", "5511977776666", "77776666", "98888", "5521966665555", "Fulana", "Beltrano", "Simulado", "sigiloso", "TOKEN", "iv-falso", "wamid", "700000000000001", "800000000000001", b.name]) {
      assert.ok(!text.includes(forbidden), `não pode vazar: ${forbidden}`);
    }

    // Verificação com falha: tokenOk false e rótulo fixo — o texto livre da Meta não sai.
    await Dbm.db.run("UPDATE whatsapp_connections SET last_verified_ok = 0, last_verified_detail = ?, status = 'ERRO', active = 0 WHERE company_id = ?", "Error validating access token EAAB-SEGREDO for 5511912345678", a.id);
    const failedText = await (await get(sign(path))).text();
    const failed = (JSON.parse(failedText) as typeof json).companies.find((c) => c.externalId === uuidA)!.connections[0];
    assert.equal(failed.status, "ERRO");
    assert.equal(failed.active, false);
    assert.equal(failed.tokenOk, false);
    assert.equal(failed.lastError, "VERIFICACAO_FALHOU");
    assert.ok(!failedText.includes("EAAB") && !failedText.includes("validating"));

    // Token nunca testado: o CRM não sabe dizer sem chamar a Meta.
    await Dbm.db.run("UPDATE whatsapp_connections SET last_verified_ok = NULL, last_verified_detail = NULL, status = 'EM_VALIDACAO' WHERE company_id = ?", a.id);
    const untested = ((await (await get(sign(path))).json()) as typeof json).companies.find((c) => c.externalId === uuidA)!.connections[0];
    assert.equal(untested.tokenOk, null);

    // Desvinculou: some da resposta.
    assert.ok((await I.linkExternalCompany(a.id, "")).ok);
    assert.ok(!((await (await get(sign(path))).json()) as typeof json).companies.some((c) => c.name === a.name));
  } finally {
    process.env.INTEGRATION_SHARED_SECRET = "";
    await I.linkExternalCompany(semConexao.id, "");
  }
});

test("assinatura de referência (a mesma é conferida no HUB ACTION GERAL)", () => {
  assert.equal(
    I.signRequest("segredo-de-referencia-com-32-caracteres!", "1700000000", "GET", I.SUMMARY_PATH),
    `sha256=${crypto.createHmac("sha256", "segredo-de-referencia-com-32-caracteres!").update("1700000000.GET./integration/v1/summary").digest("hex")}`
  );
});
