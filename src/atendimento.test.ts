/** WhatsApp pelas rotas reais: assinatura, deduplicação, distribuição, etiquetas, trava de envio e caixa central. */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { Browser, isolateEnv, listen, PASSWORD, type Running } from "./testing/harness";

isolateEnv("atendimento");
const APP_SECRET = "segredo-apenas-de-teste";
process.env.WHATSAPP_APP_SECRET = APP_SECRET;

let At: typeof import("./attendance.js");
let Au: typeof import("./auth.js");
let Dbm: typeof import("./db.js");
let M: typeof import("./models.js");
let O: typeof import("./ops.js");
let web: Running;

test.before(async () => {
  At = await import("./attendance.js");
  Au = await import("./auth.js");
  Dbm = await import("./db.js");
  M = await import("./models.js");
  O = await import("./ops.js");
  const { app } = await import("./server.js");
  await Dbm.runMigrations();
  web = await listen(app);
});

test.after(async () => {
  await web.close();
  await Dbm.db.close();
});

let seq = 0;
async function user(companyId: number, role: "COMPANY_ADMIN" | "AGENT") {
  const email = `u${++seq}@wa.test`;
  const row = await Dbm.db.get<{ id: number }>(
    "INSERT INTO users (name, email, password_hash, is_platform_admin, active, created_at) VALUES (?, ?, ?, 0, 1, ?) RETURNING id",
    `Pessoa ${seq}`,
    email,
    Au.hashPassword(PASSWORD),
    new Date().toISOString()
  );
  await Dbm.db.run("INSERT INTO memberships (user_id, company_id, role, created_at) VALUES (?, ?, ?, ?)", row!.id, companyId, role, new Date().toISOString());
  return { id: row!.id, email };
}

async function company() {
  const c = await M.createCompany(`Empresa WA ${++seq}`);
  const admin = await user(c.id, "COMPANY_ADMIN");
  const phoneNumberId = `pn-${c.id}`;
  await Dbm.db.run("INSERT INTO whatsapp_connections (company_id, phone_number_id, active, created_at) VALUES (?, ?, 1, ?)", c.id, phoneNumberId, new Date().toISOString());
  return { ...c, admin, phoneNumberId };
}

async function webhook(phoneNumberId: string, value: Record<string, unknown>, secret = APP_SECRET): Promise<number> {
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: phoneNumberId }, ...value } }] }],
  });
  const signature = `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
  const res = await fetch(`${web.base}/webhooks/whatsapp`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body });
  return res.status;
}

const inbound = (id: string, from: string, text = "Olá") => ({
  contacts: [{ wa_id: from, profile: { name: "Cliente Teste" } }],
  messages: [{ id, from, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }],
});

const count = async (sql: string, ...params: unknown[]) => Number((await Dbm.db.get<{ c: number }>(sql, ...params))!.c);
const messagesOf = (companyId: number) => count("SELECT COUNT(*) c FROM messages WHERE company_id = ?", companyId);
const conversationsOf = (companyId: number) => count("SELECT COUNT(*) c FROM conversations WHERE company_id = ?", companyId);

test("webhook: assinatura errada é recusada e nada é gravado", async () => {
  const a = await company();
  assert.equal(await webhook(a.phoneNumberId, inbound("wamid.x1", "5511900000001"), "outro-segredo"), 403);
  assert.equal(await messagesOf(a.id), 0);
});

test("webhook: entregas repetidas e simultâneas viram uma mensagem, mesmo com a conversa encerrada", async () => {
  const a = await company();
  const payload = inbound("wamid.dup", "5511900000002");
  const statuses = await Promise.all([webhook(a.phoneNumberId, payload), webhook(a.phoneNumberId, payload), webhook(a.phoneNumberId, payload)]);
  assert.deepEqual(statuses, [200, 200, 200]);
  assert.equal(await messagesOf(a.id), 1);
  assert.equal(await count("SELECT COUNT(*) c FROM contacts WHERE company_id = ?", a.id), 1);

  const before = await conversationsOf(a.id);
  await Dbm.db.run("UPDATE conversations SET status = 'ENCERRADO' WHERE company_id = ?", a.id);
  await webhook(a.phoneNumberId, payload);
  assert.equal(await conversationsOf(a.id), before, "reentrega não abre conversa nova");
});

test("webhook: falha de entrega marca a mensagem; 'entregue' atrasado não rebaixa 'lida'", async () => {
  const a = await company();
  const contact = await At.findOrCreateContact(a.id, "C", "5511900000003");
  const conv = await At.createConversation(a.id, contact.id, "AUTOMATICO", "WHATSAPP_OFICIAL");
  const msg = await At.addMessage({ companyId: a.id, conversationId: conv.id, authorType: "HUMANO", body: "oi", externalId: "wamid.out" });
  const status = (s: string) => webhook(a.phoneNumberId, { statuses: [{ id: "wamid.out", status: s, timestamp: "1" }] });
  const read = async () => (await Dbm.db.get<{ delivery_status: string; send_status: string }>("SELECT delivery_status, send_status FROM messages WHERE id = ?", msg.id))!;

  await status("read");
  await status("delivered");
  assert.equal((await read()).delivery_status, "LIDA");
  await status("failed");
  assert.equal((await read()).send_status, "FALHOU");
});

test("distribuição desligada não atribui; ligada, reparte entre atendentes ativos", async () => {
  const a = await company();
  const one = await user(a.id, "AGENT");
  const two = await user(a.id, "AGENT");
  const off = await user(a.id, "AGENT");
  await M.setMembershipEnabled(a.id, off.id, false);
  const assignees = async () => (await Dbm.db.all<{ assigned_user_id: number | null }>("SELECT assigned_user_id FROM conversations WHERE company_id = ? ORDER BY id", a.id)).map((r) => r.assigned_user_id);

  await webhook(a.phoneNumberId, inbound("wamid.d0", "5511900000010"));
  assert.deepEqual(await assignees(), [null]);

  await O.setLeadDistribution(a.id, "RODIZIO");
  await webhook(a.phoneNumberId, inbound("wamid.d1", "5511900000011"));
  await webhook(a.phoneNumberId, inbound("wamid.d2", "5511900000012"));
  const list = await assignees();
  assert.deepEqual(new Set(list.slice(1)), new Set([one.id, two.id]));
});

test("etiquetas e responsável ficam dentro da empresa; filtros da caixa funcionam", async () => {
  const a = await company();
  const b = await company();
  const contact = await At.findOrCreateContact(a.id, "Lead A", "5511900000020");
  const conv = await At.createConversation(a.id, contact.id, "MANUAL");
  const adminA = await new Browser(web.base).login(a.admin.email, `/empresa/${a.id}/configuracoes`);
  const adminB = await new Browser(web.base).login(b.admin.email, `/empresa/${b.id}/configuracoes`);
  const base = `/empresa/${a.id}/conversas/${conv.id}`;

  assert.equal((await adminA.post(`${base}/etiquetas`, { nome: "Urgente" })).status, 302);
  assert.equal((await adminA.post(`${base}/responsavel`, { responsavel: String(b.admin.id) })).status, 400);
  assert.equal((await adminA.post(`${base}/responsavel`, { responsavel: String(a.admin.id) })).status, 302);
  assert.equal((await adminB.post(`${base}/etiquetas`, { nome: "Invasão" })).status, 403);
  assert.equal((await adminB.post(`/empresa/${b.id}/conversas/${conv.id}/etiquetas`, { nome: "Invasão" })).status, 404);
  assert.deepEqual((await O.listLabels(a.id)).map((l) => l.name), ["Urgente"]);
  assert.deepEqual(await O.listLabels(b.id), []);

  const [label] = await O.listLabels(a.id);
  const filtered = (extra: Record<string, string>) => O.listInbox(a.id, a.admin.id, O.parseInboxFilters(extra));
  assert.equal((await filtered({ etiqueta: String(label.id), responsavel: "eu" })).length, 1);
  assert.equal((await filtered({ responsavel: "sem" })).length, 0);

  const page = await adminA.get(base);
  assert.equal(page.status, 200);
  assert.match(page.body, /Urgente/);
  assert.match(page.body, /Responsável definido/);
});

test("caixa central mostra só as empresas do próprio usuário", async () => {
  const a = await company();
  const b = await company();
  for (const [c, name] of [[a, "Lead visível"], [b, "Lead de outra empresa"]] as const) {
    const contact = await At.findOrCreateContact(c.id, name, "5511900000030");
    await At.createConversation(c.id, contact.id, "MANUAL");
  }
  const admin = await new Browser(web.base).login(a.admin.email, `/empresa/${a.id}/configuracoes`);
  const page = await admin.get(`/caixa-de-entrada?empresa=${b.id}`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.body, /Lead de outra empresa/);
  assert.match((await admin.get("/caixa-de-entrada")).body, /Lead visível/);
});

test("envio real desligado por padrão: nada é chamado nem registrado como enviado", async () => {
  const a = await company();
  const contact = await At.findOrCreateContact(a.id, "Real", "5511900000040");
  const conv = await At.createConversation(a.id, contact.id, "AUTOMATICO", "WHATSAPP_OFICIAL");
  const admin = await new Browser(web.base).login(a.admin.email, `/empresa/${a.id}/configuracoes`);
  assert.equal(O.realSendEnabled(), false);

  const realFetch = globalThis.fetch;
  let externalCalls = 0;
  globalThis.fetch = ((input: any, init?: any) => {
    if (String(input).includes("graph.facebook.com")) externalCalls += 1;
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    const res = await admin.post(`/empresa/${a.id}/conversas/${conv.id}/responder`, { body: "não deve sair" });
    assert.equal(res.status, 409);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(externalCalls, 0);
  assert.equal(await messagesOf(a.id), 0);
  assert.match((await admin.get(`/empresa/${a.id}/conversas/${conv.id}`)).body, /Envio real desativado/);
});
