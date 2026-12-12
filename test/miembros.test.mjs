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
const pide = (env, ruta, { token, method = "GET", body, ip = "203.0.113.1" } = {}) => worker.fetch(new Request("https://w.test" + ruta, {
  method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}), Origin: "https://app.test", "CF-Connecting-IP": ip },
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
  assert.equal((await pide(env, "/v1/chat/completions", { token, method: "POST", body: {} })).status, 403); // sin permiso del dueño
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

test("una conexión bancaria es de quien la usó primero: la invitada no lee ni revoca la del dueño", async () => {
  const env = { ...entorno(), EB_APP_ID: "x", EB_PRIVATE_KEY: "no-es-una-clave" };
  const { token } = await (await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } })).json();
  await pide(env, "/bank/accounts?session=sesion-del-dueno", { token: DUENO }); // la reclama (luego falla al ir al banco: da igual)
  for (const ruta of ["/bank/accounts", "/bank/transactions", "/bank/balance", "/bank/revoke"]) {
    assert.equal((await pide(env, ruta + "?session=sesion-del-dueno", { token })).status, 403, ruta);
  }
  // La suya sí, y el dueño no puede quedársela.
  assert.notEqual((await pide(env, "/bank/accounts?session=sesion-de-ana", { token })).status, 403);
  assert.equal((await pide(env, "/bank/accounts?session=sesion-de-ana", { token: DUENO })).status, 403);
  // Si el dueño cambia su contraseña, sigue siendo dueño de sus conexiones.
  const env2 = { ...env, PROXY_TOKEN: "otra-contrasena-del-dueno-larga-99" };
  assert.notEqual((await pide(env2, "/bank/accounts?session=sesion-del-dueno", { token: env2.PROXY_TOKEN })).status, 403);
});

test("freno a contraseñas: tras 30 fallos en una hora esa IP no entra (aunque acierte); otra IP sí", async () => {
  const env = entorno();
  for (let i = 0; i < 30; i++) await pide(env, "/store", { token: "contrasena-equivocada-" + i, ip: "198.51.100.7" });
  assert.equal((await pide(env, "/store", { token: DUENO, ip: "198.51.100.7" })).status, 401);
  assert.equal((await pide(env, "/store", { token: DUENO, ip: "198.51.100.8" })).status, 200);
});

test("cambiar la contraseña del servidor no pierde nada (con PROXY_TOKEN_ANTERIOR)", async () => {
  const env = entorno();
  await guarda(env, DUENO, { cfg: { de: "antes" } });
  await guarda(env, DUENO, { cfg: { de: "antes2" } }, 1);
  const nueva = "contrasena-nueva-del-dueno-muy-larga-0001";
  const env2 = { ...env, PROXY_TOKEN: nueva, PROXY_TOKEN_ANTERIOR: DUENO };
  const r = await (await pide(env2, "/store", { token: nueva })).json();
  assert.equal(r.payload.cfg.de, "antes2");
  const h = await (await pide(env2, "/store/history", { token: nueva })).json();
  assert.equal(h.versions.length, 2);
  assert.equal((await pide(env2, "/store", { token: DUENO })).status, 401); // la vieja ya no abre nada
});

test("una invitación sin abrir caduca a las 72 horas", async () => {
  const env = entorno();
  const { token, id } = await (await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } })).json();
  env.DB._db.prepare("UPDATE miembros SET creado = ? WHERE id = ?").run(Date.now() - 73 * 3600000, id);
  assert.equal((await pide(env, "/miembros/renovar", { token, method: "POST" })).status, 401);
  const lista = await (await pide(env, "/miembros", { token: DUENO })).json();
  assert.equal(lista.miembros[0].caducada, true);
});

test("el banco solo se puede empezar con un código registrado por la app, una sola vez", async () => {
  const env = { ...entorno(), EB_APP_ID: "x", EB_PRIVATE_KEY: "no-es-una-clave", ALLOW_ORIGIN: "https://app.test" };
  assert.equal((await pide(env, "/bank/auth?aspsp=Banco&country=ES")).status, 403);
  assert.equal((await pide(env, "/bank/auth?aspsp=Banco&country=ES&nonce=codigo-inventado-123456")).status, 403);
  assert.equal((await pide(env, "/bank/inicio", { method: "POST", body: { nonce: "codigo-de-la-app-1234567" } })).status, 401);
  assert.equal((await pide(env, "/bank/inicio", { token: DUENO, method: "POST", body: { nonce: "codigo-de-la-app-1234567" } })).status, 200);
  assert.notEqual((await pide(env, "/bank/auth?aspsp=Banco&country=ES&nonce=codigo-de-la-app-1234567")).status, 403); // sigue hacia el banco
  assert.equal((await pide(env, "/bank/auth?aspsp=Banco&country=ES&nonce=codigo-de-la-app-1234567")).status, 403); // segunda vez, no
});

test("IA compartida: solo si el dueño lo permite, con tope al mes y gasto a la vista", async () => {
  const env = { ...entorno(), UPSTREAM_BASE: "https://ia.test/api/v1" };
  const fetchReal = globalThis.fetch;
  globalThis.fetch = async (u, init) => (String(u).startsWith("https://ia.test/") ? new Response(JSON.stringify({ choices: [{ message: { content: "hola" } }], usage: { cost: 0.01 } }), { status: 200, headers: { "Content-Type": "application/json" } }) : fetchReal(u, init));
  try {
    const { token, id } = await (await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } })).json();
    const preguntar = () => pide(env, "/v1/chat/completions", { token, method: "POST", body: { model: "x", messages: [] } });
    assert.equal((await preguntar()).status, 403);
    assert.equal((await pide(env, "/miembros?id=" + id, { token, method: "PATCH", body: { ia: true } })).status, 403); // ella no puede dárselo
    assert.equal((await pide(env, "/miembros?id=" + id, { token: DUENO, method: "PATCH", body: { ia: true, iaTope: 10 } })).status, 200);
    for (let i = 0; i < 10; i++) assert.equal((await preguntar()).status, 200);
    assert.equal((await preguntar()).status, 429);
    const lista = await (await pide(env, "/miembros", { token: DUENO })).json();
    assert.equal(lista.miembros[0].iaUso.n, 10);
    assert.ok(Math.abs(lista.miembros[0].iaUso.coste - 0.1) < 1e-9);
    assert.equal(lista.iaServidor, true);
    // El dueño sigue pudiendo y su gasto se ve aparte.
    assert.equal((await pide(env, "/v1/chat/completions", { token: DUENO, method: "POST", body: { model: "x", messages: [] } })).status, 200);
    assert.equal((await (await pide(env, "/miembros", { token: DUENO })).json()).usoDueno.n, 1);
  } finally { globalThis.fetch = fetchReal; }
});

test("la invitada sabe si tiene la IA de casa; al quitarla, sus conexiones bancarias quedan libres", async () => {
  const env = { ...entorno(), EB_APP_ID: "x", EB_PRIVATE_KEY: "no-es-una-clave" };
  const { token, id } = await (await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } })).json();
  assert.deepEqual((await (await pide(env, "/miembros/yo", { token })).json()).ia, false);
  await pide(env, "/miembros?id=" + id, { token: DUENO, method: "PATCH", body: { ia: true, iaTope: 100 } });
  const yo = await (await pide(env, "/miembros/yo", { token })).json();
  assert.equal(yo.ia, true); assert.equal(yo.iaTope, 100);
  await pide(env, "/bank/accounts?session=sesion-de-ana", { token }); // la reclama
  await pide(env, "/miembros?id=" + id, { token: DUENO, method: "DELETE" });
  const otra = await (await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } })).json();
  assert.notEqual((await pide(env, "/bank/accounts?session=sesion-de-ana", { token: otra.token })).status, 403);
});

test("la IA de casa usa el mismo modelo que el dueño", async () => {
  const env = { ...entorno(), UPSTREAM_BASE: "https://ia.test/api/v1" };
  const fetchReal = globalThis.fetch;
  const modelos = [];
  globalThis.fetch = async (u, init) => {
    if (!String(u).startsWith("https://ia.test/")) return fetchReal(u, init);
    modelos.push(JSON.parse(init.body).model);
    return new Response(JSON.stringify({ choices: [{ message: { content: "hola" } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const { token, id } = await (await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } })).json();
    await pide(env, "/miembros?id=" + id, { token: DUENO, method: "PATCH", body: { ia: true } });
    const preguntar = () => pide(env, "/v1/chat/completions", { token, method: "POST", body: { model: "modelo/de-ella", messages: [] } });
    await preguntar();
    assert.equal(modelos.at(-1), "modelo/de-ella"); // sin modelo del dueño, el suyo
    assert.equal((await pide(env, "/miembros/ia-modelo", { token, method: "PUT", body: { modelo: "otro/x" } })).status, 403); // ella no lo fija
    assert.equal((await pide(env, "/miembros/ia-modelo", { token: DUENO, method: "PUT", body: { modelo: "nada válido" } })).status, 400);
    assert.equal((await pide(env, "/miembros/ia-modelo", { token: DUENO, method: "PUT", body: { modelo: "proveedor/modelo-del-dueno" } })).status, 200);
    await preguntar();
    assert.equal(modelos.at(-1), "proveedor/modelo-del-dueno");
    assert.equal((await (await pide(env, "/miembros/yo", { token })).json()).iaModelo, "proveedor/modelo-del-dueno");
    assert.equal((await (await pide(env, "/miembros", { token: DUENO })).json()).iaModelo, "proveedor/modelo-del-dueno");
    // El económico del dueño para las tareas automáticas: ella puede pedir ese; otro cualquiera, no.
    assert.equal((await pide(env, "/miembros/ia-modelo", { token: DUENO, method: "PUT", body: { modelo: "proveedor/modelo-del-dueno", modeloAuto: "barato/auto" } })).status, 200);
    assert.equal((await (await pide(env, "/miembros/yo", { token })).json()).iaModeloAuto, "barato/auto");
    await pide(env, "/v1/chat/completions", { token, method: "POST", body: { model: "barato/auto", messages: [] } });
    assert.equal(modelos.at(-1), "barato/auto");
    await preguntar();
    assert.equal(modelos.at(-1), "proveedor/modelo-del-dueno");
    // Sin `modeloAuto` (apps de antes) se queda como estaba; con "" se quita.
    await pide(env, "/miembros/ia-modelo", { token: DUENO, method: "PUT", body: { modelo: "proveedor/modelo-del-dueno" } });
    assert.equal((await (await pide(env, "/miembros/yo", { token })).json()).iaModeloAuto, "barato/auto");
    await pide(env, "/miembros/ia-modelo", { token: DUENO, method: "PUT", body: { modelo: "proveedor/modelo-del-dueno", modeloAuto: "" } });
    assert.equal((await (await pide(env, "/miembros/yo", { token })).json()).iaModeloAuto, "");
    await pide(env, "/v1/chat/completions", { token, method: "POST", body: { model: "barato/auto", messages: [] } });
    assert.equal(modelos.at(-1), "proveedor/modelo-del-dueno");
    // IA_MODELO_CASA, si está, manda.
    await pide({ ...env, IA_MODELO_CASA: "fijo/casa" }, "/v1/chat/completions", { token, method: "POST", body: { model: "x", messages: [] } });
    assert.equal(modelos.at(-1), "fijo/casa");
  } finally { globalThis.fetch = fetchReal; }
});

test("saldo de OpenRouter de la clave del servidor: solo para el dueño", async () => {
  const env = { ...entorno(), UPSTREAM_BASE: "https://openrouter.ai/api/v1" };
  const fetchReal = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    const s = String(u);
    if (s.endsWith("/credits")) return new Response(JSON.stringify({ data: { total_credits: 20, total_usage: 11.5 } }), { status: 200 });
    if (s.endsWith("/key")) return new Response(JSON.stringify({ data: { usage: 11.5, usage_daily: 0.1, usage_weekly: 0.4, usage_monthly: 1.2, limit: null } }), { status: 200 });
    return fetchReal(u, init);
  };
  try {
    const r = await pide(env, "/ia/saldo", { token: DUENO });
    assert.equal(r.status, 200);
    const d = await r.json();
    assert.equal(d.saldo, 8.5); assert.equal(d.mes, 1.2);
    const { token } = await (await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } })).json();
    assert.equal((await pide(env, "/ia/saldo", { token })).status, 403);
    assert.equal((await pide(env, "/ia/saldo")).status, 401);
  } finally { globalThis.fetch = fetchReal; }
});
