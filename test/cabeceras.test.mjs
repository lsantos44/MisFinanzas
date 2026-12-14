// Cabeceras de seguridad en todas las respuestas del servidor (datos inventados).
// Ejecutar: node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";

const env = { PROXY_TOKEN: "contrasena-de-prueba-larga-1234", ALLOW_ORIGIN: "https://app.test" };
const pide = (ruta, init = {}) => worker.fetch(new Request("https://w.test" + ruta, init), env);
const seguras = (r) => {
  assert.equal(r.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(r.headers.get("X-Frame-Options"), "DENY");
  assert.equal(r.headers.get("Referrer-Policy"), "no-referrer");
  assert.match(r.headers.get("Content-Security-Policy") || "", /default-src 'none'/);
};

test("JSON, páginas de error del banco y respuestas sin permiso llevan las cabeceras", async () => {
  const v = await pide("/version");
  assert.equal(v.status, 200);
  seguras(v);
  assert.equal(v.headers.get("Access-Control-Allow-Origin"), "https://app.test"); // CORS intacto
  assert.ok((await v.json()).rasgos.length);

  const banco = await pide("/bank/auth?aspsp=Banco%20Inventado&nonce=noexiste12345678");
  assert.equal(banco.status, 403);
  assert.match(banco.headers.get("Content-Type"), /text\/html/);
  seguras(banco);

  const sin = await pide("/store", { headers: { Authorization: "Bearer mal" } });
  assert.equal(sin.status, 401);
  seguras(sin);
});

test("la vuelta del banco con error sigue mostrando la página, con cabeceras", async () => {
  const r = await pide("/bank/callback?error=access_denied&state=xx");
  assert.equal(r.status, 200);
  seguras(r);
  assert.match(await r.text(), /access_denied/);
});
