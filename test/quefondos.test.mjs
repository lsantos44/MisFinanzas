// Planes de pensiones: quefondos y Finect como fuentes extra del valor liquidativo (datos inventados).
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
// Finect: la cabecera y, en sus datos, primero el plan y luego uno parecido (que no se coge).
let finect = '<div><span>10,64</span><span>€</span></span></div></div><span class="x">Datos a <time dateTime="2026-12-16T00:00:00.000Z">16/12/2026</time></span></div>'
  + '<script>self.__next_f.push([1,"{\\"lastQuote\\":{\\"datetime\\":\\"2026-12-16T00:00:00.000Z\\",\\"price\\":10.6375,\\"change\\":0.2},'
  + '\\"otro\\":{\\"lastQuote\\":{\\"datetime\\":\\"2026-12-17T00:00:00.000Z\\",\\"price\\":55.1}}}"])</script>';
// Listado de planes de Finect: el que se llama igual y uno parecido.
let sitemap = '<urlset><url><loc>https://www.finect.com/planes-pensiones/N9998-Plan_inventado_global_mixto_pp</loc></url><url><loc>https://www.finect.com/planes-pensiones/N9999-Plan_inventado_global_pp</loc></url></urlset>';
const pedidas = [];
globalThis.fetch = async (url) => {
  const u = String(url);
  pedidas.push(u);
  if (u.includes("finect.com/v4/bff/sitemap/plans.xml")) return new Response(sitemap);
  if (u.includes("finance.yahoo.com/v8/finance/chart/")) return Response.json(yahoo(decodeURIComponent(u.split("/chart/")[1].split("?")[0])));
  if (u.includes("quefondos.com/es/planes/buscador/resumen.html")) return new Response('<table><tr><td><a href="/es/planes/ficha/index.html?isin=N9998">PLAN INVENTADO GLOBAL MIXTO</a></td></tr><tr><td><a href="/es/planes/ficha/index.html?isin=N9999">PLAN INVENTADO GLOBAL</a></td></tr></table>');
  if (u.includes("quefondos.com/es/planes/ficha/index.html?isin=N9999")) return new Response(ficha);
  if (u.includes("finect.com/planes-pensiones/N9999-")) return new Response(finect);
  return new Response("no", { status: 404 });
};

test("un plan de pensiones se completa con el último valor de Finect y quefondos; un fondo normal no", async () => {
  const env = { PROXY_TOKEN: DUENO, DB: d1() };
  assert.equal((await pide(env, "/inversiones/seguir", { method: "POST", body: { simbolos: ["0PPLAN.F", "0PFONDO.F"] } })).status, 200);
  pedidas.length = 0;
  await worker.scheduled({ cron: "0 21 * * *", scheduledTime: Date.parse("2026-12-16T21:00:00Z") }, env, { waitUntil: () => {} });
  await new Promise((r) => setTimeout(r, 50));
  let d = await (await pide(env, "/inversiones/precios")).json();
  // quefondos trae el martes 15 y Finect, un día por delante, el miércoles 16.
  assert.deepEqual(d.series["0PPLAN.F"].slice(-2), [["2026-12-15", 10.412345], ["2026-12-16", 10.6375]]);
  assert.deepEqual(d.series["0PFONDO.F"].at(-1), ["2026-12-14", 10.1]);
  // El código sale del listado de Finect (el que se llama igual, no el parecido): no hace falta
  // el buscador de quefondos.
  assert.ok(!pedidas.some((u) => u.includes("buscador")));
  assert.ok(pedidas.some((u) => u.includes("isin=N9999")));
  assert.ok(!pedidas.some((u) => u.includes("N9998")));
  assert.equal(d.meta["0PPLAN.F"].extra.dgs, "N9999");
  assert.equal(d.meta["0PPLAN.F"].extra.error, null);
  assert.equal(d.meta["0PFONDO.F"].extra, undefined);

  // Un valor que no cuadra (lectura errónea) no entra; el código ya no se vuelve a buscar.
  // Y si la cabecera de Finect no coincide con sus datos, tampoco.
  ficha = ficha.replace("10,412345", "99,000000").replace("15/12/2026", "17/12/2026");
  finect = finect.replace("10,64", "10,99").replace(/2026-12-16/g, "2026-12-17").replace("16/12/2026", "17/12/2026");
  pedidas.length = 0;
  await (await pide(env, "/inversiones/actualizar", { method: "POST" })).json();
  d = await (await pide(env, "/inversiones/precios")).json();
  assert.deepEqual(d.series["0PPLAN.F"].at(-1), ["2026-12-16", 10.6375]);
  assert.ok(!pedidas.some((u) => u.includes("buscador")));
  assert.match(d.meta["0PPLAN.F"].extra.error, /Finect: no se ha podido leer.*quefondos: valor que no cuadra/);
});

test("si el listado de Finect no lo tiene, se busca en quefondos", async () => {
  const env = { PROXY_TOKEN: DUENO, DB: d1() };
  const guardado = sitemap;
  sitemap = "<urlset></urlset>";
  try {
    await pide(env, "/inversiones/seguir", { method: "POST", body: { simbolos: ["0PPLAN.F"] } });
    pedidas.length = 0;
    await (await pide(env, "/inversiones/actualizar", { method: "POST" })).json();
    const d = await (await pide(env, "/inversiones/precios")).json();
    assert.ok(pedidas.some((u) => u.includes("nfondoSpell=Plan%20Inventado%20Global")));
    assert.equal(d.meta["0PPLAN.F"].extra.dgs, "N9999");
  } finally { sitemap = guardado; }
});

test("si no se puede buscar el código (bloqueo, página inesperada), se reintenta en la siguiente pasada", async () => {
  const env = { PROXY_TOKEN: DUENO, DB: d1() };
  await pide(env, "/inversiones/seguir", { method: "POST", body: { simbolos: ["0PPLAN.F"] } });
  const antes = globalThis.fetch;
  // Finect da un error y quefondos devuelve un aviso en vez de resultados.
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("sitemap")) return new Response("error", { status: 503 });
    if (u.includes("buscador")) return new Response("<p>Comprobando que no eres un robot</p>");
    return antes(url);
  };
  await (await pide(env, "/inversiones/actualizar", { method: "POST" })).json();
  let d = await (await pide(env, "/inversiones/precios")).json();
  assert.match(d.meta["0PPLAN.F"].extra.error, /buscando el código en Finect: Finect respondió 503 · buscando el código en quefondos: la página de búsqueda no trae planes/);
  globalThis.fetch = antes;
  // En la siguiente pasada vuelve a buscar y ya funciona.
  await (await pide(env, "/inversiones/actualizar", { method: "POST" })).json();
  d = await (await pide(env, "/inversiones/precios")).json();
  assert.equal(d.meta["0PPLAN.F"].extra.dgs, "N9999");
  assert.doesNotMatch(d.meta["0PPLAN.F"].extra.error || "", /buscando el código/);
});
