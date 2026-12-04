/**
 * Cadastro por convite, redefinição de senha por link e log de auditoria.
 *
 * Não existe serviço de e-mail (nada pago): o link é gerado na tela e quem
 * criou o convite entrega ao destinatário (WhatsApp, e-mail próprio, etc.).
 * O token só aparece em claro nesse link; no banco fica o hash SHA-256.
 */
import crypto from "crypto";
import { hashPassword, verifyPassword } from "./auth";
import { db, type DbClient } from "./db";
import { findMembership, findUserById, isManagedOnlyByCompany, type Role, type User } from "./models";
import { deleteUserSessions } from "./sessionStore";

export type TokenKind = "CONVITE" | "REDEFINICAO";

export interface AccessToken {
  id: number;
  kind: TokenKind;
  token_hash: string;
  email: string;
  company_id: number | null;
  role: Role | null;
  user_id: number | null;
  created_by_user_id: number | null;
  expires_at: string;
  used_at: string | null;
  created_at: string;
}

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias
const RESET_TTL_MS = 2 * 60 * 60 * 1000; // 2 horas

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function newToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

/** Consome o token dentro da transação: só um dos pedidos simultâneos passa. */
async function claimToken(tx: DbClient, id: number, now: string): Promise<void> {
  const result = await tx.run("UPDATE access_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL", now, id);
  if (result.changes !== 1) throw new TokenAlreadyUsed();
}

class TokenAlreadyUsed extends Error {}

/** Cria um convite para entrar numa empresa. Devolve o token em claro (uma única vez) para montar o link. */
export async function createInvite(companyId: number, email: string, role: Role, createdByUserId: number): Promise<string> {
  const token = newToken();
  const now = new Date();
  // Um convite novo para o mesmo e-mail e empresa substitui o anterior (só um link vale por vez).
  await db.run(
    "UPDATE access_tokens SET used_at = ? WHERE kind = 'CONVITE' AND company_id = ? AND email = ? AND used_at IS NULL",
    now.toISOString(),
    companyId,
    email.trim().toLowerCase()
  );
  await db.run(
    `INSERT INTO access_tokens (kind, token_hash, email, company_id, role, created_by_user_id, expires_at, created_at)
     VALUES ('CONVITE', ?, ?, ?, ?, ?, ?, ?)`,
    hashToken(token),
    email.trim().toLowerCase(),
    companyId,
    role,
    createdByUserId,
    new Date(now.getTime() + INVITE_TTL_MS).toISOString(),
    now.toISOString()
  );
  return token;
}

/** Cria um link de redefinição de senha para um usuário existente. */
export async function createPasswordReset(userId: number, email: string, createdByUserId: number): Promise<string> {
  const token = newToken();
  const now = new Date();
  await db.run("UPDATE access_tokens SET used_at = ? WHERE kind = 'REDEFINICAO' AND user_id = ? AND used_at IS NULL", now.toISOString(), userId);
  await db.run(
    `INSERT INTO access_tokens (kind, token_hash, email, user_id, created_by_user_id, expires_at, created_at)
     VALUES ('REDEFINICAO', ?, ?, ?, ?, ?, ?)`,
    hashToken(token),
    email,
    userId,
    createdByUserId,
    new Date(now.getTime() + RESET_TTL_MS).toISOString(),
    now.toISOString()
  );
  return token;
}

/** Busca um token válido (existente, não usado, não expirado) do tipo indicado. */
export async function findValidToken(kind: TokenKind, token: string): Promise<AccessToken | undefined> {
  const row = await db.get<AccessToken>("SELECT * FROM access_tokens WHERE kind = ? AND token_hash = ?", kind, hashToken(token));
  if (!row || row.used_at) return undefined;
  // Data ilegível conta como expirada.
  if (!(Date.parse(row.expires_at) > Date.now())) return undefined;
  return row;
}

export interface AcceptInviteResult {
  ok: boolean;
  error?: string;
  userId?: number;
  /** A conta já existia: a senha dela NÃO foi alterada. */
  existingAccount?: boolean;
  wrongPassword?: boolean;
}

const INVITE_INVALID = "Convite inválido, já usado ou expirado.";

/** Conta já cadastrada com o e-mail do convite (registros antigos podem ter maiúsculas). */
export function findInvitedAccount(email: string): Promise<User | undefined> {
  return db.get<User>("SELECT * FROM users WHERE lower(email) = ? ORDER BY id LIMIT 1", email.trim().toLowerCase());
}

/** Quem criou o convite ainda tem poder para isso? Revogar o administrador revoga os convites dele. */
async function creatorStillAllowed(creatorId: number | null, companyId: number): Promise<boolean> {
  if (!creatorId) return false;
  const creator = await findUserById(creatorId);
  if (!creator || !creator.active) return false;
  if (Number(creator.is_platform_admin) === 1) return true;
  return (await findMembership(creatorId, companyId))?.role === "COMPANY_ADMIN";
}

/**
 * Aceita um convite. Uso único.
 *
 * E-mail novo: cria a conta com a senha informada.
 * E-mail já cadastrado: o link NÃO é prova de identidade (quem o gerou também
 * o tem). Só vincula se a pessoa estiver logada nessa conta ou informar a senha
 * atual; a senha nunca é trocada e conta desativada nunca é reativada.
 */
export async function acceptInvite(
  token: string,
  name: string,
  password: string,
  opts: { sessionUserId?: number } = {}
): Promise<AcceptInviteResult> {
  const invite = await findValidToken("CONVITE", token);
  if (!invite || !invite.company_id || !invite.role) return { ok: false, error: INVITE_INVALID };
  if (!(await creatorStillAllowed(invite.created_by_user_id, invite.company_id))) return { ok: false, error: INVITE_INVALID };

  const existing = await findInvitedAccount(invite.email);
  if (existing) {
    if (!existing.active) return { ok: false, error: "Esta conta está desativada. Fale com a Hub Action." };
    if (opts.sessionUserId !== existing.id && !verifyPassword(password, existing.password_hash)) {
      return { ok: false, existingAccount: true, wrongPassword: true, error: "Senha atual incorreta. Se não lembra, peça um link de nova senha." };
    }
  } else if (password.length < 8) {
    return { ok: false, error: "A senha precisa ter pelo menos 8 caracteres." };
  }

  const now = new Date().toISOString();
  const passwordHash = existing ? null : hashPassword(password);
  const companyId = invite.company_id;
  try {
    const userId = await db.transaction(async (tx) => {
      await claimToken(tx, invite.id, now);
      let id = existing?.id;
      if (!id) {
        const created = await tx.get<{ id: number }>(
          "INSERT INTO users (name, email, password_hash, is_platform_admin, active, created_at) VALUES (?, ?, ?, 0, 1, ?) RETURNING id",
          name.trim(),
          invite.email,
          passwordHash,
          now
        );
        id = created!.id;
      }
      const member = await tx.get<{ id: number; disabled_at: string | null }>(
        "SELECT id, disabled_at FROM memberships WHERE user_id = ? AND company_id = ?",
        id,
        companyId
      );
      if (!member) {
        await tx.run("INSERT INTO memberships (user_id, company_id, role, created_at) VALUES (?, ?, ?, ?)", id, companyId, invite.role, now);
      } else if (member.disabled_at) {
        await tx.run("UPDATE memberships SET disabled_at = NULL, role = ? WHERE id = ?", invite.role, member.id);
      }
      return id;
    });
    return { ok: true, userId, existingAccount: !!existing };
  } catch (err) {
    if (err instanceof TokenAlreadyUsed) return { ok: false, error: INVITE_INVALID };
    throw err;
  }
}

export async function completePasswordReset(token: string, password: string): Promise<AcceptInviteResult> {
  const invalid = { ok: false, error: "Link inválido, já usado ou expirado." };
  const reset = await findValidToken("REDEFINICAO", token);
  if (!reset || !reset.user_id) return invalid;
  // A permissão vale no momento do USO: entre gerar e usar o link, o alvo pode ter entrado em outra empresa.
  const creator = reset.created_by_user_id ? await findUserById(reset.created_by_user_id) : undefined;
  if (!creator || !creator.active) return invalid;
  if (Number(creator.is_platform_admin) !== 1) {
    const target = await db.get<{ company_id: number }>("SELECT company_id FROM memberships WHERE user_id = ? ORDER BY id LIMIT 1", reset.user_id);
    if (!target || !(await isManagedOnlyByCompany(target.company_id, reset.user_id))) return invalid;
    if ((await findMembership(creator.id, target.company_id))?.role !== "COMPANY_ADMIN") return invalid;
  }
  if (password.length < 8) return { ok: false, error: "A senha precisa ter pelo menos 8 caracteres." };
  const userId = reset.user_id;
  const now = new Date().toISOString();
  const passwordHash = hashPassword(password);
  try {
    await db.transaction(async (tx) => {
      await claimToken(tx, reset.id, now);
      await tx.run("UPDATE users SET password_hash = ? WHERE id = ?", passwordHash, userId);
      await tx.run("UPDATE access_tokens SET used_at = ? WHERE kind = 'REDEFINICAO' AND user_id = ? AND used_at IS NULL", now, userId);
      // Sessões antigas desse usuário deixam de valer.
      await deleteUserSessions(userId, tx);
    });
  } catch (err) {
    if (err instanceof TokenAlreadyUsed) return invalid;
    throw err;
  }
  return { ok: true, userId };
}

/** Convites ainda válidos de uma empresa (para o admin acompanhar quem ainda não entrou). */
export function listPendingInvites(companyId: number): Promise<{ email: string; role: Role; expires_at: string }[]> {
  return db.all<{ email: string; role: Role; expires_at: string }>(
    `SELECT email, role, expires_at FROM access_tokens
     WHERE kind = 'CONVITE' AND company_id = ? AND used_at IS NULL AND expires_at > ?
     ORDER BY id DESC`,
    companyId,
    new Date().toISOString()
  );
}

// --- Log de auditoria ---------------------------------------------------------

export interface AuditEntry {
  id: number;
  company_id: number | null;
  user_id: number | null;
  action: string;
  detail: string | null;
  ip: string | null;
  created_at: string;
  user_name: string | null;
  company_name: string | null;
}

export async function audit(
  action: string,
  opts: { companyId?: number | null; userId?: number | null; detail?: string; ip?: string }
): Promise<void> {
  await db.run(
    "INSERT INTO audit_log (company_id, user_id, action, detail, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    opts.companyId ?? null,
    opts.userId ?? null,
    action,
    opts.detail ?? null,
    opts.ip ?? null,
    new Date().toISOString()
  );
}

export function listAuditEntries(limit: number, companyId?: number): Promise<AuditEntry[]> {
  const base = `SELECT a.*, u.name AS user_name, c.name AS company_name
     FROM audit_log a
     LEFT JOIN users u ON u.id = a.user_id
     LEFT JOIN companies c ON c.id = a.company_id`;
  if (companyId !== undefined) {
    return db.all<AuditEntry>(`${base} WHERE a.company_id = ? ORDER BY a.id DESC LIMIT ?`, companyId, limit);
  }
  return db.all<AuditEntry>(`${base} ORDER BY a.id DESC LIMIT ?`, limit);
}
