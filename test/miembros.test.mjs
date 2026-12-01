// Personas de casa: cada una con su espacio, aislado del dueño y de las demás.
// Ejecutar: node --test   (Node 22+, usa node:sqlite como D1 de mentira; datos inventados)
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.js";

function d1() {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: r.changes } }; },
  });
  return { prepare: (sql) => stmt(sql), batch: async (list) => Promise.all(list.map((s) => s.run())), _db: db };
}

const DUENO = "contrasena-del-dueno-larga-1234";
const entorno = () => ({ PROXY_TOKEN: DUENO, DB: d1(), UPSTREAM_KEY: "x", UPSTREAM_BASE: "http://127.0.0.1:9" });
const pide = (env, ruta, { token, method = "GET", body } = {}) => worker.fetch(new Request("https://w.test" + ruta, {
  method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}), Origin: "https://app.test" },
  body: body ? JSON.stringify(body) : undefined,
}), env);
const guarda = (env, token, datos, version = 0) => pide(env, "/store", { token, method: "PUT", body: { payload: datos, baseVersion: version } });

test("el dueño invita; la invitada tiene su propio espacio y no ve el del dueño", async () => {
  const env = entorno();
  assert.equal((await guarda(env, DUENO, { cfg: { quien: "dueño" } })).status, 200);

  const r = await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } });
  assert.equal(r.status, 200);
  const { token, id } = await r.json();
  assert.ok(token.length >= 40 && /^[0-9a-f]{16}$/.test(id));

  // Recién llegada: su espacio está vacío (no el del dueño).
  const vacio = await (await pide(env, "/store", { token })).json();
  assert.equal(vacio.payload ?? null, null);

  assert.equal((await guarda(env, token, { cifrado: { iv: "aa", datos: "bb" } })).status, 200);
  const suyo = await (await pide(env, "/store", { token })).json();
  assert.deepEqual(suyo.payload.cifrado, { iv: "aa", datos: "bb" });
  const delDueno = await (await pide(env, "/store", { token: DUENO })).json();
  assert.equal(delDueno.payload.cfg.quien, "dueño");

  // La contraseña no se guarda en claro.
  const fila = env.DB._db.prepare("SELECT * FROM miembros").get();
  assert.ok(!JSON.stringify(fila).includes(token));
});

test("la invitada no gestiona personas ni usa la IA del dueño", async () => {
  const env = entorno();
  const { token } = await (await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } })).json();
  assert.equal((await pide(env, "/miembros", { token })).status, 403);
  assert.equal((await pide(env, "/miembros", { token, method: "POST", body: { nombre: "Otra" } })).status, 403);
  assert.equal((await pide(env, "/v1/chat/completions", { token, method: "POST", body: {} })).status, 401);
  const st = await (await pide(env, "/store/status", { token })).json();
  assert.equal(st.rol, "miembro");
});

test("contraseñas falsas o cortas no entran", async () => {
  const env = entorno();
  await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } });
  assert.equal((await pide(env, "/store", { token: "corta" })).status, 401);
  assert.equal((await pide(env, "/store", { token: "x".repeat(43) })).status, 401);
  assert.equal((await pide(env, "/miembros", { token: "x".repeat(43) })).status, 401);
});

test("quitar a una persona le cierra la puerta y borra todo lo suyo, sin tocar lo del dueño", async () => {
  const env = entorno();
  await guarda(env, DUENO, { cfg: { a: 1 } });
  const { token, id } = await (await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } })).json();
  await guarda(env, token, { cifrado: { iv: "1", datos: "2" } });
  await guarda(env, token, { cifrado: { iv: "3", datos: "4" } }, 1);

  const lista = await (await pide(env, "/miembros", { token: DUENO })).json();
  assert.deepEqual(lista.miembros.map((m) => m.nombre), ["Ana"]);
  assert.ok(!JSON.stringify(lista).includes("token_hash"));

  assert.equal((await pide(env, "/miembros?id=" + id, { token: DUENO, method: "DELETE" })).status, 200);
  assert.equal((await pide(env, "/store", { token })).status, 401);
  const k = "m-" + id;
  for (const t of ["store", "store_history"]) assert.equal(env.DB._db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE k = ?`).get(k).n, 0, t);
  const delDueno = await (await pide(env, "/store", { token: DUENO })).json();
  assert.equal(delDueno.payload.cfg.a, 1);
});

test("la invitación es de un solo uso: al abrirla se cambia la contraseña", async () => {
  const env = entorno();
  const { token } = await (await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } })).json();
  await guarda(env, token, { cifrado: { iv: "1", datos: "2" } });
  const r = await pide(env, "/miembros/renovar", { token, method: "POST" });
  assert.equal(r.status, 200);
  const nuevo = (await r.json()).token;
  assert.notEqual(nuevo, token);
  assert.equal((await pide(env, "/store", { token })).status, 401);
  const suyo = await (await pide(env, "/store", { token: nuevo })).json();
  assert.equal(suyo.payload.cifrado.datos, "2");
  assert.equal((await pide(env, "/miembros/renovar", { token: DUENO, method: "POST" })).status, 400);
});

test("la versión anuncia el rasgo «miembros»", async () => {
  const v = await (await pide(entorno(), "/version")).json();
  assert.ok(v.rasgos.includes("miembros"));
});
