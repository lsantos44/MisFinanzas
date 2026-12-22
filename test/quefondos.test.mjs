// Planes de pensiones: quefondos como segunda fuente del valor liquidativo (datos inventados).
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
const pide = (env, ruta, { method = "GET", body } = {}) => worker.fetch(new Request("https://w.test" + ruta, {
  method, headers: { Authorization: "Bearer " + DUENO, ...(body ? { "Content-Type": "application/json" } : {}), "CF-Connecting-IP": "203.0.113.9" },
  body: body ? JSON.stringify(body) : undefined,
}), env);

// Yahoo: un plan inventado con valores hasta el lunes 14; quefondos ya tiene el martes 15.
const ts = (f) => Date.parse(f + "T16:00:00Z") / 1000;
const yahoo = (simbolo) => ({ chart: { result: [{
  meta: { currency: "EUR", longName: simbolo === "0PPLAN.F" ? "Plan Inventado Global PP" : "Fondo Inventado", instrumentType: "MUTUALFUND", gmtoffset: 0 },
  timestamp: [ts("2026-12-10"), ts("2026-12-11"), ts("2026-12-14")],
  indicators: { quote: [{ close: [10, 10.2, 10.1] }] } }] } });
let ficha = '<div>Última valoración <p>Valor liquidativo: <b>10,412345 EUR</b></p><p>Patrimonio (miles de euros): 1.234,5</p><p>Fecha: 15/12/2026</p></div>';
const pedidas = [];
globalThis.fetch = async (url) => {
  const u = String(url);
  pedidas.push(u);
  if (u.includes("finance.yahoo.com/v8/finance/chart/")) return Response.json(yahoo(decodeURIComponent(u.split("/chart/")[1].split("?")[0])));
  if (u.includes("quefondos.com/es/planes/buscador/resumen.html")) return new Response('<table><tr><td><a href="/es/planes/ficha/index.html?isin=N9998">PLAN INVENTADO GLOBAL MIXTO</a></td></tr><tr><td><a href="/es/planes/ficha/index.html?isin=N9999">PLAN INVENTADO GLOBAL</a></td></tr></table>');
  if (u.includes("quefondos.com/es/planes/ficha/index.html?isin=N9999")) return new Response(ficha);
  return new Response("no", { status: 404 });
};

test("un plan de pensiones se completa con el último valor de quefondos; un fondo normal no", async () => {
  const env = { PROXY_TOKEN: DUENO, DB: d1() };
  assert.equal((await pide(env, "/inversiones/seguir", { method: "POST", body: { simbolos: ["0PPLAN.F", "0PFONDO.F"] } })).status, 200);
  pedidas.length = 0;
  await worker.scheduled({ cron: "0 21 * * *", scheduledTime: Date.parse("2026-12-16T21:00:00Z") }, env, { waitUntil: () => {} });
  await new Promise((r) => setTimeout(r, 50));
  let d = await (await pide(env, "/inversiones/precios")).json();
  assert.deepEqual(d.series["0PPLAN.F"].at(-1), ["2026-12-15", 10.412345]);
  assert.deepEqual(d.series["0PFONDO.F"].at(-1), ["2026-12-14", 10.1]);
  // Busca por el nombre sin «PP» y elige el que se llama igual, no el parecido.
  assert.ok(pedidas.some((u) => u.includes("nfondoSpell=Plan%20Inventado%20Global")));
  assert.ok(pedidas.some((u) => u.includes("isin=N9999")));
  assert.ok(!pedidas.some((u) => u.includes("isin=N9998")));

  // Un valor que no cuadra (lectura errónea) no entra; el código ya no se vuelve a buscar.
  ficha = ficha.replace("10,412345", "99,000000").replace("15/12/2026", "16/12/2026");
  pedidas.length = 0;
  await (await pide(env, "/inversiones/actualizar", { method: "POST" })).json();
  d = await (await pide(env, "/inversiones/precios")).json();
  assert.deepEqual(d.series["0PPLAN.F"].at(-1), ["2026-12-15", 10.412345]);
  assert.ok(!pedidas.some((u) => u.includes("buscador")));
});
