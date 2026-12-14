// Llaves por dispositivo y registro de accesos (datos inventados).
// Ejecutar: node --test   (Node 22+, usa node:sqlite como D1 de mentira)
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
  return { prepare: (sql) => stmt(sql), batch: async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; } };
}
const DUENO = "contrasena-del-dueno-larga-1234";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/140.0 Safari/537.36";
const entorno = () => ({ PROXY_TOKEN: DUENO, DB: d1() });
let ipN = 1;
const pide = (env, ruta, { token, method = "GET", body, ua = IPHONE } = {}) => {
  const req = new Request("https://w.test" + ruta, {
    method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}), "User-Agent": ua, "CF-Connecting-IP": "203.0.113." + (ipN++ % 200) },
    body: body ? JSON.stringify(body) : undefined,
  });
  Object.defineProperty(req, "cf", { value: { country: "ES", city: "Madrid" } });
  return worker.fetch(req, env);
};
const alta = async (env, token, nombre = "iPhone · app instalada", ua = IPHONE) => (await pide(env, "/dispositivos/alta", { token, method: "POST", body: { nombre }, ua })).json();

test("un dispositivo con su llave ve lo mismo que con la contraseña y aparece en Accesos", async () => {
  const env = entorno();
  assert.equal((await pide(env, "/store", { token: DUENO, method: "PUT", body: { payload: { hola: 1 }, baseVersion: 0 } })).status, 200);
  const d = await alta(env, DUENO);
  assert.match(d.token, /^d1\./);
  assert.ok(d.llave.length >= 40);
  const copia = await (await pide(env, "/store", { token: d.token })).json();
  assert.deepEqual(copia.payload, { hola: 1 });

  const { accesos } = await (await pide(env, "/accesos", { token: d.token })).json();
  // La entrada con la contraseña de este mismo iPhone no aparece aparte: es el dispositivo.
  assert.equal(accesos.length, 1);
  assert.equal(accesos[0].tipo, "dispositivo");
  assert.equal(accesos[0].actual, true);
  assert.equal(accesos[0].nombre, "iPhone · app instalada");
  assert.equal(accesos[0].pais, "ES");
  assert.equal(accesos[0].ciudad, "Madrid");

  // Con la contraseña desde otro equipo: se apunta como acceso con contraseña.
  await pide(env, "/store", { token: DUENO, ua: MAC });
  const otra = await (await pide(env, "/accesos", { token: d.token })).json();
  const c = otra.accesos.find((a) => a.tipo === "contrasena");
  assert.equal(c.nombre, "Mac · Chrome");
});

test("una llave de dispositivo no sirve para dar de alta otras", async () => {
  const env = entorno();
  const d = await alta(env, DUENO);
  assert.equal((await pide(env, "/dispositivos/alta", { token: d.token, method: "POST", body: {} })).status, 403);
});

test("retirar un dispositivo: su llave deja de valer, se avisa del motivo y su llave de cifrado se borra", async () => {
  const env = entorno();
  const movil = await alta(env, DUENO);
  const pc = await alta(env, DUENO, "Mac · Chrome", MAC);
  assert.equal((await (await pide(env, "/dispositivos/llave", { token: movil.token })).json()).llave, movil.llave);

  assert.equal((await pide(env, "/accesos?id=" + movil.id, { token: pc.token, method: "DELETE" })).status, 200);
  const r = await pide(env, "/store", { token: movil.token });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("X-Finz-Acceso"), "retirado");
  assert.match(r.headers.get("Access-Control-Expose-Headers"), /X-Finz-Acceso/);
  assert.equal((await pide(env, "/dispositivos/llave", { token: movil.token })).status, 401);
  // El otro sigue funcionando.
  assert.equal((await pide(env, "/store", { token: pc.token })).status, 200);
  const { accesos } = await (await pide(env, "/accesos", { token: pc.token })).json();
  assert.equal(accesos.find((a) => a.id === movil.id).revocado, true);
});

test("si cambias la contraseña del servidor, las llaves de antes caducan (sin borrar nada)", async () => {
  const env = entorno();
  const d = await alta(env, DUENO);
  env.PROXY_TOKEN = "otra-contrasena-nueva-y-larga-5678";
  const r = await pide(env, "/store", { token: d.token });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("X-Finz-Acceso"), "caducado");
});

test("una llave inventada no entra y cuenta como intento fallido", async () => {
  const env = entorno();
  const r = await pide(env, "/store", { token: "d1." + "x".repeat(43) });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("X-Finz-Acceso"), null);
});

test("las personas de casa: sus dispositivos son suyos y se van con ella", async () => {
  const env = entorno();
  const yo = await alta(env, DUENO);
  const { token, id } = await (await pide(env, "/miembros", { token: DUENO, method: "POST", body: { nombre: "Ana" } })).json();
  const ana = await alta(env, token, "Android · Chrome");
  assert.equal((await pide(env, "/store", { token: ana.token, method: "PUT", body: { payload: { de: "ana" }, baseVersion: 0 } })).status, 200);
  assert.deepEqual((await (await pide(env, "/store", { token: ana.token })).json()).payload, { de: "ana" });
  // El dueño no ve los accesos de Ana ni puede retirar su dispositivo.
  const mios = await (await pide(env, "/accesos", { token: yo.token })).json();
  assert.ok(!mios.accesos.some((a) => a.id === ana.id));
  assert.equal((await pide(env, "/accesos?id=" + ana.id, { token: yo.token, method: "DELETE" })).status, 404);
  // Una llave de Ana no renueva su invitación.
  assert.equal((await pide(env, "/miembros/renovar", { token: ana.token, method: "POST" })).status, 403);
  // Si el dueño la quita de casa, su dispositivo queda fuera.
  assert.equal((await pide(env, "/miembros?id=" + id, { token: yo.token, method: "DELETE" })).status, 200);
  const r = await pide(env, "/store", { token: ana.token });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("X-Finz-Acceso"), "retirado");
});
