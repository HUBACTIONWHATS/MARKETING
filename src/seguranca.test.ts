/**
 * Regressão das falhas P0: convite, redefinição de senha, desativação,
 * isolamento entre empresas e permissões — pelas rotas HTTP reais.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";

// Antes de qualquer import: nada do .env local (pode apontar para um banco real). Só o Postgres local do test:pg passa.
process.env.CRM_SKIP_ENV_FILE = "1";
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) process.env.DATABASE_URL = "";
for (const name of ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN", "CREDENTIAL_ENCRYPTION_KEY"]) process.env[name] = "";
const TEST_DB = path.join(__dirname, "..", "data", "test-seguranca.sqlite3");
if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);
process.env.DATABASE_FILE = TEST_DB;
process.env.TEST_SCHEMA = "test_seguranca";
process.env.TEST_SCHEMA_RESET = "1";

let Ac: typeof import("./access.js");
let At: typeof import("./attendance.js");
let Au: typeof import("./auth.js");
let C: typeof import("./crm.js");
let Dbm: typeof import("./db.js");
let M: typeof import("./models.js");
let S: typeof import("./sessionStore.js");
let base = "";
let server: import("node:http").Server;

const PASSWORD = "senha-de-teste-123";

test.before(async () => {
  Ac = await import("./access.js");
  At = await import("./attendance.js");
  Au = await import("./auth.js");
  C = await import("./crm.js");
  Dbm = await import("./db.js");
  M = await import("./models.js");
  S = await import("./sessionStore.js");
  const { app } = await import("./server.js");
  await Dbm.runMigrations();
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Dbm.db.close();
});

// --- apoio -------------------------------------------------------------------

let seq = 0;
async function makeUser(opts: { platform?: boolean; email?: string } = {}): Promise<{ id: number; email: string }> {
  const email = opts.email ?? `u${++seq}@seg.test`;
  const row = await Dbm.db.get<{ id: number }>(
    "INSERT INTO users (name, email, password_hash, is_platform_admin, active, created_at) VALUES (?, ?, ?, ?, 1, ?) RETURNING id",
    `Pessoa ${seq}`,
    email,
    Au.hashPassword(PASSWORD),
    opts.platform ? 1 : 0,
    new Date().toISOString()
  );
  return { id: row!.id, email };
}

async function join(userId: number, companyId: number, role: "COMPANY_ADMIN" | "AGENT"): Promise<void> {
  await Dbm.db.run("INSERT INTO memberships (user_id, company_id, role, created_at) VALUES (?, ?, ?, ?)", userId, companyId, role, new Date().toISOString());
}

async function company(name: string) {
  const c = await M.createCompany(`${name} ${++seq}`);
  const admin = await makeUser();
  await join(admin.id, c.id, "COMPANY_ADMIN");
  return { ...c, admin };
}

const hashOf = async (id: number) => (await M.findUserById(id))!.password_hash;

class Browser {
  private cookie = "";
  private csrf = "";

  async get(url: string): Promise<{ status: number; body: string }> {
    return this.send("GET", url);
  }

  async post(url: string, form: Record<string, string> = {}): Promise<{ status: number; body: string }> {
    return this.send("POST", url, { _csrf: this.csrf, ...form });
  }

  private async send(method: string, url: string, form?: Record<string, string>) {
    const res = await fetch(base + url, {
      method,
      redirect: "manual",
      headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      body: form ? new URLSearchParams(form).toString() : undefined,
    });
    const set = res.headers.getSetCookie()[0];
    if (set) this.cookie = set.split(";")[0];
    const body = await res.text();
    const found = /name="_csrf" value="([0-9a-f]+)"/.exec(body);
    if (found) this.csrf = found[1];
    return { status: res.status, body };
  }

  async login(email: string, password = PASSWORD): Promise<this> {
    await this.get("/login");
    const res = await this.post("/login", { email, password });
    assert.equal(res.status, 302, `login de ${email}`);
    await this.get("/login"); // a sessão é regenerada: busca o token novo numa página com formulário
    return this;
  }

  /** Após o login, /login redireciona; o token vem de qualquer página com formulário. */
  async refresh(url: string): Promise<this> {
    await this.get(url);
    return this;
  }
}

async function signedIn(email: string, formPage: string): Promise<Browser> {
  return (await new Browser().login(email)).refresh(formPage);
}

async function pendingTokens(userId: number): Promise<number> {
  const row = await Dbm.db.get<{ c: number }>("SELECT COUNT(*) c FROM access_tokens WHERE kind = 'REDEFINICAO' AND user_id = ? AND used_at IS NULL", userId);
  return Number(row!.c);
}

// --- convite -----------------------------------------------------------------

test("convite para conta existente nunca troca a senha: exige a senha atual", async () => {
  const a = await company("Convite A");
  const b = await company("Convite B");
  const before = await hashOf(b.admin.id);
  const token = await Ac.createInvite(a.id, b.admin.email.toUpperCase(), "AGENT", a.admin.id);

  const visitor = new Browser();
  const form = await visitor.get(`/convite/${token}`);
  assert.match(form.body, /Senha atual/);

  const attack = await visitor.post(`/convite/${token}`, { name: "Invasor", password: "nova-senha-do-invasor" });
  assert.equal(attack.status, 400);
  assert.equal(await hashOf(b.admin.id), before);
  assert.equal(await M.findMembership(b.admin.id, a.id), undefined);

  const ok = await visitor.post(`/convite/${token}`, { password: PASSWORD });
  assert.equal(ok.status, 200);
  assert.equal(await hashOf(b.admin.id), before, "a senha continua a mesma");
  assert.equal((await M.findMembership(b.admin.id, a.id))?.role, "AGENT");
  const users = await Dbm.db.get<{ c: number }>("SELECT COUNT(*) c FROM users WHERE lower(email) = ?", b.admin.email);
  assert.equal(Number(users!.c), 1, "sem usuário duplicado");
});

test("convite não reativa conta desativada", async () => {
  const a = await company("Inativa");
  const victim = await makeUser();
  await M.setUserActive(victim.id, false);
  const token = await Ac.createInvite(a.id, victim.email, "AGENT", a.admin.id);
  const result = await Ac.acceptInvite(token, "X", PASSWORD);
  assert.equal(result.ok, false);
  assert.equal((await M.findUserById(victim.id))!.active, 0);
});

test("quem já está logado na própria conta aceita sem redigitar a senha; outra conta logada não", async () => {
  const a = await company("Logado A");
  const b = await company("Logado B");
  const c = await company("Logado C");
  const token = await Ac.createInvite(a.id, b.admin.email, "AGENT", a.admin.id);
  assert.equal((await Ac.acceptInvite(token, "", "", { sessionUserId: c.admin.id })).ok, false);

  const own = await signedIn(b.admin.email, `/empresa/${b.id}/configuracoes`);
  await own.get(`/convite/${token}`);
  assert.equal((await own.post(`/convite/${token}`)).status, 200);
  assert.ok(await M.findMembership(b.admin.id, a.id));
});

test("tentativas de senha no convite têm limite", async () => {
  const a = await company("Limite A");
  const b = await company("Limite B");
  const token = await Ac.createInvite(a.id, b.admin.email, "AGENT", a.admin.id);
  const visitor = new Browser();
  await visitor.get(`/convite/${token}`);
  for (let i = 0; i < 5; i++) await visitor.post(`/convite/${token}`, { password: `errada-${i}-123456` });
  assert.equal((await visitor.post(`/convite/${token}`, { password: PASSWORD })).status, 429);
  assert.equal(await M.findMembership(b.admin.id, a.id), undefined);
});

test("convite: uso único mesmo em pedidos simultâneos, expira, é substituído e cai com quem o criou", async () => {
  const a = await company("Token");

  const race = await Ac.createInvite(a.id, "corrida@seg.test", "AGENT", a.admin.id);
  const results = await Promise.all([Ac.acceptInvite(race, "Um", PASSWORD), Ac.acceptInvite(race, "Dois", PASSWORD)]);
  assert.equal(results.filter((r) => r.ok).length, 1);

  const bad = await Ac.createInvite(a.id, "data-ruim@seg.test", "AGENT", a.admin.id);
  await Dbm.db.run("UPDATE access_tokens SET expires_at = 'ontem' WHERE email = 'data-ruim@seg.test'");
  assert.equal(await Ac.findValidToken("CONVITE", bad), undefined);

  const first = await Ac.createInvite(a.id, "repetido@seg.test", "COMPANY_ADMIN", a.admin.id);
  const second = await Ac.createInvite(a.id, "repetido@seg.test", "AGENT", a.admin.id);
  assert.equal(await Ac.findValidToken("CONVITE", first), undefined);
  assert.ok(await Ac.findValidToken("CONVITE", second));

  await M.setMembershipEnabled(a.id, a.admin.id, false);
  assert.equal((await Ac.acceptInvite(second, "Tarde", PASSWORD)).ok, false);
});

// --- redefinição de senha ----------------------------------------------------

test("administrador de empresa não redefine senha de quem usa outra empresa nem do administrador da plataforma", async () => {
  const a = await company("Reset A");
  const b = await company("Reset B");
  const hub = await makeUser({ platform: true });
  await join(b.admin.id, a.id, "AGENT");
  await join(hub.id, a.id, "AGENT");
  const admin = await signedIn(a.admin.email, `/empresa/${a.id}/configuracoes`);

  for (const target of [b.admin.id, hub.id]) {
    const res = await admin.post(`/empresa/${a.id}/configuracoes/equipe/${target}/redefinir`);
    assert.equal(res.status, 403);
    assert.doesNotMatch(res.body, /\/redefinir\/[A-Za-z0-9_-]{20,}/);
    assert.equal(await pendingTokens(target), 0);
  }

  const own = await makeUser();
  await join(own.id, a.id, "AGENT");
  const ok = await admin.post(`/empresa/${a.id}/configuracoes/equipe/${own.id}/redefinir`);
  assert.equal(ok.status, 200);
  assert.equal(await pendingTokens(own.id), 1);
});

test("link de redefinição é revalidado no uso e o anterior deixa de valer", async () => {
  const a = await company("Uso A");
  const b = await company("Uso B");
  const person = await makeUser();
  await join(person.id, a.id, "AGENT");

  const first = await Ac.createPasswordReset(person.id, person.email, a.admin.id);
  const token = await Ac.createPasswordReset(person.id, person.email, a.admin.id);
  assert.equal((await Ac.completePasswordReset(first, "senha-nova-456")).ok, false);

  await join(person.id, b.id, "AGENT"); // entrou em outra empresa depois de o link ser gerado
  const before = await hashOf(person.id);
  assert.equal((await Ac.completePasswordReset(token, "senha-nova-456")).ok, false);
  assert.equal(await hashOf(person.id), before);

  const hub = await makeUser({ platform: true });
  const byHub = await Ac.createPasswordReset(person.id, person.email, hub.id);
  assert.equal((await Ac.completePasswordReset(byHub, "senha-nova-456")).ok, true);
});

// --- desativação -------------------------------------------------------------

test("administrador de empresa desativa só o acesso à própria empresa", async () => {
  const a = await company("Ativo A");
  const b = await company("Ativo B");
  await join(b.admin.id, a.id, "AGENT");
  const admin = await signedIn(a.admin.email, `/empresa/${a.id}/configuracoes`);
  const shared = await signedIn(b.admin.email, `/empresa/${b.id}/configuracoes`);

  assert.equal((await admin.post(`/empresa/${a.id}/configuracoes/equipe/${b.admin.id}/ativo`, { active: "0" })).status, 200);
  assert.equal((await M.findUserById(b.admin.id))!.active, 1, "a conta continua ativa");
  assert.equal((await shared.get(`/empresa/${a.id}/dashboard`)).status, 403);
  assert.equal((await shared.get(`/empresa/${b.id}/dashboard`)).status, 200);

  // conta desativada pela plataforma: a empresa não consegue reativar
  await M.setUserActive(b.admin.id, false);
  await admin.post(`/empresa/${a.id}/configuracoes/equipe/${b.admin.id}/ativo`, { active: "1" });
  assert.equal((await M.findUserById(b.admin.id))!.active, 0);
});

test("derrubar as sessões de um usuário não derruba as de ids parecidos", async () => {
  const insert = (sid: string, userId: number) =>
    Dbm.db.run("INSERT INTO sessions (sid, sess, expires_at) VALUES (?, ?, ?)", sid, JSON.stringify({ cookie: {}, userId }), Date.now() + 100000);
  await insert("alvo", 9001);
  await insert("vizinho-longo", 90010);
  await insert("outro", 90011);
  await S.deleteUserSessions(9001);
  const rows = await Dbm.db.all<{ sid: string }>("SELECT sid FROM sessions WHERE sid IN ('alvo','vizinho-longo','outro') ORDER BY sid");
  assert.deepEqual(rows.map((r) => r.sid), ["outro", "vizinho-longo"]);
});

// --- isolamento e permissões -------------------------------------------------

test("administrador de uma empresa não lê nem altera dados de outra", async () => {
  const a = await company("Iso A");
  const b = await company("Iso B");
  const contact = await At.findOrCreateContact(b.id, "Cliente da B", "+55 11 90000-0001");
  const conv = await At.createConversation(b.id, contact.id, "MANUAL");
  const opp = await C.createOpportunity({ companyId: b.id, contactId: contact.id, title: "Venda da B", valueCents: 1000 });
  const stages = await C.listStages(b.id);
  const admin = await signedIn(a.admin.email, `/empresa/${a.id}/configuracoes`);

  for (const url of ["dashboard", "conversas", `conversas/${conv.id}`, "crm", "crm/etapas", "configuracoes", "marketing", "alertas"]) {
    assert.equal((await admin.get(`/empresa/${b.id}/${url}`)).status, 403, url);
  }
  assert.equal((await admin.get(`/empresa/${a.id}/conversas/${conv.id}`)).status, 404);
  await admin.post(`/empresa/${a.id}/crm/oportunidades/${opp.id}/mover`, { stage_id: String(stages[1].id) });
  assert.equal((await C.getOpportunity(b.id, opp.id))!.stage_id, opp.stage_id);
  await admin.post(`/empresa/${a.id}/conversas/${conv.id}/encerrar`);
  assert.notEqual((await At.getConversation(b.id, conv.id))!.status, "ENCERRADO");
  assert.match((await admin.post(`/empresa/${a.id}/configuracoes/equipe/${b.admin.id}/redefinir`)).body, /não pertence/);
  assert.equal(await pendingTokens(b.admin.id), 0);
});

test("responsável por oportunidade precisa ser membro ativo da empresa", async () => {
  const a = await company("Resp A");
  const b = await company("Resp B");
  const admin = await signedIn(a.admin.email, `/empresa/${a.id}/configuracoes`);
  const form = { contact_name: "Lead", contact_phone: "+55 11 90000-0002", title: "Teste" };

  assert.equal((await admin.post(`/empresa/${a.id}/crm/oportunidades`, { ...form, responsible_user_id: String(b.admin.id) })).status, 400);
  assert.equal((await C.listOpportunitiesByStage(a.id)).size, 0);

  assert.equal((await admin.post(`/empresa/${a.id}/crm/oportunidades`, { ...form, responsible_user_id: String(a.admin.id) })).status, 302);
  const [opp] = [...(await C.listOpportunitiesByStage(a.id)).values()][0];
  assert.equal((await admin.post(`/empresa/${a.id}/crm/oportunidades/${opp.id}/editar`, { responsible_user_id: String(b.admin.id) })).status, 400);
  assert.equal((await C.getOpportunity(a.id, opp.id))!.responsible_user_id, a.admin.id);

  // dado antigo inválido não revela o nome de quem é de outra empresa
  await Dbm.db.run("UPDATE opportunities SET responsible_user_id = ? WHERE id = ?", b.admin.id, opp.id);
  assert.equal([...(await C.listOpportunitiesByStage(a.id)).values()][0][0].responsible_name, null);
});

test("atendente não altera funil nem equipe; sem privilégio de plataforma não há /admin", async () => {
  const a = await company("Perm");
  const agentUser = await makeUser();
  await join(agentUser.id, a.id, "AGENT");
  await C.ensureDefaultPipelineStages(a.id);
  const [first] = await C.listStages(a.id);
  const agent = await signedIn(agentUser.email, `/empresa/${a.id}/crm`);

  const page = await agent.get(`/empresa/${a.id}/crm/etapas`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.body, /\/crm\/etapas\/\d+\/(excluir|renomear)/);

  const attempts: [string, Record<string, string>][] = [
    [`/empresa/${a.id}/crm/etapas`, { name: "Nova" }],
    [`/empresa/${a.id}/crm/etapas/${first.id}/renomear`, { name: "Hackeada" }],
    [`/empresa/${a.id}/crm/etapas/${first.id}/mover`, { direction: "down" }],
    [`/empresa/${a.id}/crm/etapas/${first.id}/excluir`, {}],
    [`/empresa/${a.id}/crm/etapas/${first.id}/marcadores`, { is_qualified: "1" }],
    [`/empresa/${a.id}/configuracoes/equipe/convites`, { email: "x@seg.test", role: "COMPANY_ADMIN" }],
    [`/empresa/${a.id}/configuracoes/equipe/${a.admin.id}/redefinir`, {}],
    [`/empresa/${a.id}/configuracoes/equipe/${a.admin.id}/ativo`, { active: "0" }],
    [`/empresa/${a.id}/configuracoes`, { timezone: "UTC" }],
    ["/admin/empresas", { name: "Empresa indevida" }],
    [`/admin/usuarios/${a.admin.id}/redefinir`, {}],
    [`/admin/usuarios/${a.admin.id}/ativo`, { active: "0" }],
  ];
  for (const [url, form] of attempts) assert.equal((await agent.post(url, form)).status, 403, url);
  assert.deepEqual((await C.listStages(a.id)).map((s) => s.name)[0], first.name);
  assert.equal((await agent.get("/admin")).status, 403);
});

test("fuso horário inválido é recusado e POST sem token CSRF também", async () => {
  const a = await company("Fuso");
  const admin = await signedIn(a.admin.email, `/empresa/${a.id}/configuracoes`);
  assert.equal((await admin.post(`/empresa/${a.id}/configuracoes`, { timezone: "Marte/Olympus" })).status, 400);
  assert.equal((await M.findCompanyById(a.id))!.timezone, a.timezone);
  assert.equal((await admin.post(`/empresa/${a.id}/configuracoes`, { _csrf: "x", timezone: "UTC" })).status, 403);
});

test("mensagem real não entra em conversa simulada do mesmo contato", async () => {
  const a = await company("Canal");
  const contact = await At.findOrCreateContact(a.id, "Mesmo número", "+55 11 90000-0003");
  const simulated = await At.createConversation(a.id, contact.id, "MANUAL");
  const real = await At.findOrCreateOpenConversation(a.id, contact.id, "AUTOMATICO", "WHATSAPP_OFICIAL");
  assert.notEqual(real.id, simulated.id);
  assert.equal(real.channel, "WHATSAPP_OFICIAL");
});
