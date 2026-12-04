/**
 * Apoio dos testes por rota HTTP. Importe e chame `isolateEnv` ANTES de
 * qualquer módulo que abra o banco: nada do .env local (que pode apontar para
 * um banco real) é carregado.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

export const PASSWORD = "senha-de-teste-123";

export function isolateEnv(name: string): void {
  process.env.CRM_SKIP_ENV_FILE = "1";
  // Só o Postgres local do `npm run test:pg` passa; qualquer outro DATABASE_URL é descartado.
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) process.env.DATABASE_URL = "";
  for (const key of ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN", "CREDENTIAL_ENCRYPTION_KEY", "WHATSAPP_SEND_ENABLED", "INTEGRATION_SHARED_SECRET"]) {
    process.env[key] = "";
  }
  const file = path.join(__dirname, "..", "..", "data", `test-${name}.sqlite3`);
  if (fs.existsSync(file)) fs.unlinkSync(file);
  process.env.DATABASE_FILE = file;
  process.env.TEST_SCHEMA = `test_${name}`;
  process.env.TEST_SCHEMA_RESET = "1";
}

export interface Running {
  base: string;
  close(): Promise<void>;
}

export async function listen(app: { listen(port: number): Server }): Promise<Running> {
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Navegador mínimo: cookie de sessão e token CSRF. */
export class Browser {
  private cookie = "";
  private csrf = "";

  constructor(private readonly base: string) {}

  get(url: string): Promise<{ status: number; body: string }> {
    return this.send("GET", url);
  }

  post(url: string, form: Record<string, string> = {}): Promise<{ status: number; body: string }> {
    return this.send("POST", url, { _csrf: this.csrf, ...form });
  }

  private async send(method: string, url: string, form?: Record<string, string>) {
    const res = await fetch(this.base + url, {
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

  /** `formPage` é uma página com formulário, para buscar o token da sessão nova. */
  async login(email: string, formPage: string, password = PASSWORD): Promise<this> {
    await this.get("/login");
    const res = await this.post("/login", { email, password });
    assert.equal(res.status, 302, `login de ${email}`);
    await this.get(formPage);
    return this;
  }
}
