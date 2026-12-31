import { describe, it, expect } from "vitest";
import { SELF } from "cloudflare:test";
import { seedUser, testEnv, insertSession, api } from "./helpers";

describe("login rate limiting", () => {
  it("returns 429 after too many failed password attempts", async () => {
    await seedUser({ email: "owner@example.com", password: "correct-horse" });

    const attempt = () =>
      SELF.fetch("http://localhost/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.50",
        },
        body: JSON.stringify({ email: "owner@example.com", password: "wrong-password" }),
      });

    for (let i = 0; i < 10; i++) {
      const res = await attempt();
      expect(res.status).toBe(401);
      expect((await res.json<{ error: string }>()).error).toBe("invalid_credentials");
    }

    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect((await limited.json<{ error: string }>()).error).toBe("too_many_attempts");
  });

  it("clears limits after a successful login", async () => {
    await seedUser({ email: "ok@example.com", password: "correct-horse" });

    for (let i = 0; i < 5; i++) {
      const res = await SELF.fetch("http://localhost/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.9",
        },
        body: JSON.stringify({ email: "ok@example.com", password: "nope" }),
      });
      expect(res.status).toBe(401);
    }

    const ok = await SELF.fetch("http://localhost/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.9",
      },
      body: JSON.stringify({ email: "ok@example.com", password: "correct-horse" }),
    });
    expect(ok.status).toBe(200);

    for (let i = 0; i < 5; i++) {
      const res = await SELF.fetch("http://localhost/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.9",
        },
        body: JSON.stringify({ email: "ok@example.com", password: "nope" }),
      });
      expect(res.status).toBe(401);
    }
  });
});

describe("2FA", () => {
  const post = (path: string, body: object, ip = "192.0.2.7") =>
    SELF.fetch(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify(body),
    });

  async function seedTotpUser() {
    const user = await seedUser({ email: "totp@example.com", password: "correct-horse" });
    const { hashRecoveryCode } = await import("../src/worker/totp");
    const recovery = "abcd-1234";
    await testEnv()
      .DB.prepare(`UPDATE users SET totp_enabled = 1, totp_secret = 'JBSWY3DPEHPK3PXP', recovery_codes_json = ? WHERE id = ?`)
      .bind(JSON.stringify([await hashRecoveryCode(recovery)]), user.id)
      .run();
    return { user, recovery };
  }

  it("a successful 2FA login clears the login rate limits", async () => {
    const { user, recovery } = await seedTotpUser();
    for (let i = 0; i < 5; i++) await post("/auth/login", { email: user.email, password: "nope" });
    const gate = await post("/auth/login", { email: user.email, password: "correct-horse" });
    const { ticket } = await gate.json<{ ticket: string }>();
    expect(ticket).toBeTruthy();
    const ok = await post("/auth/login/2fa", { ticket, code: recovery });
    expect(ok.status).toBe(200);
    // Limits cleared: five more bad passwords still answer 401, not 429.
    for (let i = 0; i < 5; i++) {
      const r = await post("/auth/login", { email: user.email, password: "nope" });
      expect(r.status).toBe(401);
    }
  });

  it("the 7th wrong code is refused even while the ticket lives", async () => {
    const { user } = await seedTotpUser();
    const gate = await post("/auth/login", { email: user.email, password: "correct-horse" }, "192.0.2.8");
    const { ticket } = await gate.json<{ ticket: string }>();
    for (let i = 0; i < 6; i++) {
      const r = await post("/auth/login/2fa", { ticket, code: "000000" }, "192.0.2.8");
      expect(r.status).toBe(401);
    }
    const r = await post("/auth/login/2fa", { ticket, code: "000000" }, "192.0.2.8");
    expect(r.status).toBe(429);
    expect((await r.json<{ error: string }>()).error).toBe("mfa_too_many_attempts");
  });
});

describe("password change", () => {
  it("deletes the user's other sessions but keeps the current one", async () => {
    const user = await seedUser({ password: "correct-horse" });
    const current = await insertSession(user.id);
    const other = await insertSession(user.id);
    const r = await api(current, "/me/password", { method: "POST", body: JSON.stringify({ current: "correct-horse", next: "new-password-9" }) });
    expect(r.status).toBe(200);
    // The stale session is dead…
    expect((await api(other, "/counts")).status).toBe(401);
    // …and the session that changed the password stays logged in.
    expect((await api(current, "/counts")).status).toBe(200);
  });
});
