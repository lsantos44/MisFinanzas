// ============================================================
//  Backend de la app de finanzas — Cloudflare Worker
//   · Proxy de IA (oculta la clave, añade CORS) → rutas normales (POST /chat/completions)
//   · Enable Banking (firma JWT, conecta el banco)  → rutas /bank/*
// ============================================================
//  Variables (Cloudflare → tu Worker → Settings → Variables and Secrets):
//   -- IA --
//   UPSTREAM_KEY   (Secret)    clave del proveedor (OpenRouter "sk-or-…")
//   UPSTREAM_BASE  (Text, opc) URL del proveedor; por defecto OpenRouter
//   ALLOW_ORIGIN   (Text)      tu web; admite varios separados por comas
//   DB             (D1)        base de datos del almacenamiento (binding, no variable)
//   PROXY_TOKEN    (Secret,opc) token que la app manda como "clave" para autorizar
//   -- Enable Banking --
//   EB_APP_ID      (Text)      tu Application ID de Enable Banking
//   EB_PRIVATE_KEY (Secret)    contenido completo del .pem (con las líneas BEGIN/END)
// ============================================================

const EB_BASE = "https://api.enablebanking.com";

/* ---------- Firma JWT (RS256) para Enable Banking ---------- */
function b64urlStr(str) {
  return btoa(unescape(encodeURIComponent(str))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlBuf(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function pemToBuf(pem) {
  const b64 = String(pem || "").replace(/-----BEGIN [^-]+-----/, "").replace(/-----END [^-]+-----/, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}
async function ebJwt(env) {
  if (!env.EB_APP_ID) throw new Error("Falta EB_APP_ID");
  if (!env.EB_PRIVATE_KEY) throw new Error("Falta EB_PRIVATE_KEY");
  const header = { typ: "JWT", alg: "RS256", kid: env.EB_APP_ID };
  const now = Math.floor(Date.now() / 1000);
  const payload = { iss: "enablebanking.com", aud: "api.enablebanking.com", iat: now, exp: now + 3600 };
  const data = b64urlStr(JSON.stringify(header)) + "." + b64urlStr(JSON.stringify(payload));
  const key = await crypto.subtle.importKey("pkcs8", pemToBuf(env.EB_PRIVATE_KEY), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(data));
  return data + "." + b64urlBuf(sig);
}
async function ebFetch(env, path, init = {}) {
  const jwt = await ebJwt(env);
  return fetch(EB_BASE + path, { ...init, headers: { ...(init.headers || {}), Authorization: "Bearer " + jwt } });
}

// Cabeceras del usuario final. Varios bancos exigen saber desde qué IP pide sus datos la persona
// (ING lo declara en `required_psu_headers`) y rechazan la petición si no llegan. No las
// mandábamos nunca. Se desactivan con ?psu_headers=0 para poder comparar.
function psuHeaders(request, url) {
  if (url.searchParams.get("psu_headers") === "0") return {};
  const h = {};
  const ip = request.headers.get("CF-Connecting-IP") || "";
  const ua = request.headers.get("User-Agent") || "";
  if (ip) h["psu-ip-address"] = ip;
  if (ua) h["psu-user-agent"] = ua.slice(0, 200);
  return h;
}

// Ficha del banco en Enable Banking: nos dice cuánto puede durar el consentimiento
// (`maximum_consent_validity`, en segundos) y qué tipos de usuario admite. Pedir a ciegas
// se paga caro: si te pasas del máximo, /auth falla; si te quedas corto, el permiso muere
// a los pocos días y la sincronización se apaga en silencio.
async function ebFindAspsp(env, name, country) {
  try {
    const r = await ebFetch(env, "/aspsps?country=" + encodeURIComponent(country));
    if (!r.ok) return null;
    const list = (await r.json()).aspsps || [];
    return list.find((a) => a.name === name && a.country === country) || list.find((a) => a.name === name) || null;
  } catch { return null; }
}

/* ---------- Rutas /bank/* (Enable Banking) ---------- */
function jsonResp(text, status) { return new Response(text, { status, headers: { "Content-Type": "application/json; charset=utf-8" } }); }
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

// Página de error legible CON vuelta a la app. /bank/auth y /bank/callback escupían JSON crudo
// o HTML sin enlace: al fallar la autorización te quedabas tirado en el dominio del Worker,
// sin saber qué había pasado y sin camino de vuelta.
// Autorización por token, CERRADA por defecto: sin PROXY_TOKEN no se autoriza nada. Antes cada
// ruta comprobaba «si hay token, que coincida», así que un Worker recién instalado (o con el
// secreto borrado por error) quedaba abierto a cualquiera que adivinara su dirección.
// La comparación es de tiempo constante sobre los hashes: no deja medir cuántos caracteres
// acierta un atacante.
/* Quién llama: el dueño (la contraseña del Worker, PROXY_TOKEN) o una persona de casa que el
   dueño ha invitado (su propia contraseña, guardada aquí solo como hash). Cada una tiene su
   espacio `k`: su copia, su historial, su bandeja y sus precios, sin ver los de los demás.
   El dueño conserva el espacio de siempre (nada que migrar). */
async function miembrosInit(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS miembros (id TEXT PRIMARY KEY, nombre TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, creado INTEGER NOT NULL, usado INTEGER)").run();
  // Columnas añadidas después: la IA compartida (permiso y tope de peticiones al mes).
  for (const col of ["ia INTEGER NOT NULL DEFAULT 0", "ia_tope INTEGER"]) { try { await db.prepare(`ALTER TABLE miembros ADD COLUMN ${col}`).run(); } catch { /* ya está */ } }
  await db.prepare("CREATE TABLE IF NOT EXISTS casa_ajustes (clave TEXT PRIMARY KEY, valor TEXT NOT NULL)").run();
}
/* El modelo de IA que usan las personas de casa con tu IA: el que fijes en IA_MODELO_CASA o, si
   no, el mismo que usas tú (la app del dueño lo manda al servidor cuando lo cambia). */
const MODELO_VALIDO = /^[A-Za-z0-9][A-Za-z0-9._\-/:]{1,99}$/;
async function modeloCasa(env) {
  if (env.IA_MODELO_CASA) return env.IA_MODELO_CASA;
  if (!env.DB) return null;
  try {
    await miembrosInit(env.DB);
    const r = await env.DB.prepare("SELECT valor FROM casa_ajustes WHERE clave = 'ia_modelo'").first();
    return r && MODELO_VALIDO.test(r.valor) ? r.valor : null;
  } catch { return null; }
}
/* El modelo económico del dueño para las tareas automáticas (clasificar, explicar el cierre). Una
   invitada puede pedir ese o el principal; cualquier otro se cambia por el principal. */
async function modeloAutoCasa(env) {
  if (!env.DB) return null;
  try {
    await miembrosInit(env.DB);
    const r = await env.DB.prepare("SELECT valor FROM casa_ajustes WHERE clave = 'ia_modelo_auto'").first();
    return r && MODELO_VALIDO.test(r.valor) ? r.valor : null;
  } catch { return null; }
}
/* Uso de la IA del dueño por cada persona, por mes: peticiones y coste (si el proveedor lo da). */
const mesActual = () => new Date().toISOString().slice(0, 7);
async function iaUsoInit(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS ia_uso (k TEXT NOT NULL, mes TEXT NOT NULL, n INTEGER NOT NULL, coste REAL NOT NULL DEFAULT 0, PRIMARY KEY (k, mes))").run();
}
const hexDe = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function hashToken(t) { return hexDe(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("miembro:" + t))); }
// Una petición puede preguntar varias veces quién es (las rutas del banco lo hacen): se resuelve una.
const quienes = new WeakMap();
function quien(request, env) {
  if (!quienes.has(request)) quienes.set(request, quienDe(request, env));
  return quienes.get(request);
}
async function quienDe(request, env) {
  if (!env.PROXY_TOKEN) return null;
  if (await bloqueada(request, env)) return null;
  if (await esDueno(request, env)) {
    const k = await storeKey(env); await migrarDueno(env, k);
    const yo = { rol: "dueno", k };
    await anotarAcceso(request, env, yo);
    return yo;
  }
  const m = /^Bearer\s+(.+)$/.exec(request.headers.get("Authorization") || "");
  if (!m || !env.DB || m[1].length < 20) { await anotarFallo(request, env); return null; }
  if (m[1].startsWith("d1.")) return dispositivoDe(request, env, m[1]);
  await miembrosInit(env.DB);
  const row = await env.DB.prepare("SELECT id, creado, usado FROM miembros WHERE token_hash = ?").bind(await hashToken(m[1])).first();
  if (!row) { await anotarFallo(request, env); return null; }
  // Una invitación que nadie ha abierto en 72 horas caduca: si el enlace se quedó en un chat o un
  // correo, ya no sirve. Quien invitó la ve como caducada y puede crear otra.
  if (row.usado == null && Date.now() - row.creado > INVITACION_MS) return null;
  // Último uso, como mucho una vez por hora (para enseñarlo al dueño sin escribir en cada petición).
  try { await env.DB.prepare("UPDATE miembros SET usado = ? WHERE id = ? AND (usado IS NULL OR usado < ?)").bind(Date.now(), row.id, Date.now() - 3600000).run(); } catch { /* no importa */ }
  const yo = { rol: "miembro", id: row.id, k: "m-" + row.id };
  await anotarAcceso(request, env, yo);
  return yo;
}
const INVITACION_MS = 72 * 3600000;
async function autorizado(request, env) { return !!(await quien(request, env)); }

/* ---------- Dispositivos y registro de accesos ----------
   Cada dispositivo de la app tiene su propia llave (d1.…), que consigue UNA vez con la contraseña
   del servidor. Desde ahí la app ya no usa la contraseña: si pierdes un móvil, retiras solo su
   llave y los demás siguen igual. La contraseña solo sirve para dar de alta dispositivos nuevos, y
   cada alta aparece en «Accesos» de tus otros dispositivos.

   La app guarda la contraseña cifrada con una llave que solo le da este servidor (`llave`): al
   retirar un dispositivo esa llave se borra aquí, y lo que quede en él ya no se puede descifrar.

   Los accesos con la contraseña directamente (una app antigua, un script, alguien que la tenga)
   también se apuntan: qué equipo, desde qué país y ciudad (lo que dice Cloudflare) y cuándo. */
const TOQUE_MS = 5 * 60000; // como mucho una escritura cada 5 minutos por dispositivo
const MAX_DISPOSITIVOS = 30;
async function accesosInit(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS accesos (id TEXT PRIMARY KEY, k TEXT NOT NULL, tipo TEXT NOT NULL,
    token_hash TEXT UNIQUE, llave TEXT, miembro TEXT, nombre TEXT, pais TEXT, ciudad TEXT,
    creado INTEGER NOT NULL, ultimo INTEGER NOT NULL, revocado INTEGER NOT NULL DEFAULT 0)`).run();
  await db.prepare("CREATE INDEX IF NOT EXISTS accesos_k ON accesos (k)").run();
}
const hashDisp = async (t) => hexDe(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("dispositivo:" + t)));
const lugar = (request) => ({ pais: String(request.cf?.country || "").slice(0, 8), ciudad: String(request.cf?.city || "").slice(0, 60) });
// Nombre legible del equipo a partir del navegador (el mismo criterio que la app).
function equipoDe(ua) {
  ua = String(ua || "");
  if (!/Mozilla\//.test(ua)) return "Programa (" + (ua.split(/[\s/]/)[0] || "sin nombre").slice(0, 30) + ")";
  const equipo = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "Ordenador";
  const nav = /Edg\//.test(ua) ? "Edge" : /CriOS|Chrome/.test(ua) ? "Chrome" : /FxiOS|Firefox/.test(ua) ? "Firefox" : /Safari/.test(ua) ? "Safari" : "navegador";
  return `${equipo} · ${nav}`;
}
// Por qué no vale una llave: la app lo distingue (retirada → borra lo de ese dispositivo;
// caducada → hay que volver a entrar, sin borrar nada).
const motivos = new WeakMap();
async function dispositivoDe(request, env, token) {
  await accesosInit(env.DB);
  const row = await env.DB.prepare("SELECT id, k, miembro, revocado, ultimo, pais FROM accesos WHERE token_hash = ? AND tipo = 'dispositivo'").bind(await hashDisp(token)).first();
  if (!row) { await anotarFallo(request, env); return null; }
  if (row.revocado) { motivos.set(request, "retirado"); return null; }
  let yo;
  if (row.miembro) {
    await miembrosInit(env.DB);
    if (!(await env.DB.prepare("SELECT id FROM miembros WHERE id = ?").bind(row.miembro).first())) { motivos.set(request, "retirado"); return null; }
    yo = { rol: "miembro", id: row.miembro, k: "m-" + row.miembro };
  } else {
    // Con la contraseña del servidor cambiada, las llaves de antes dejan de valer (como antes).
    const k = await storeKey(env);
    if (row.k !== k) { motivos.set(request, "caducado"); return null; }
    yo = { rol: "dueno", k };
  }
  yo.disp = row.id;
  const { pais, ciudad } = lugar(request);
  if (Date.now() - row.ultimo > TOQUE_MS || (pais && pais !== row.pais)) {
    try { await env.DB.prepare("UPDATE accesos SET ultimo = ?, pais = ?, ciudad = ? WHERE id = ?").bind(Date.now(), pais || row.pais, ciudad, row.id).run(); } catch { /* no importa */ }
  }
  return yo;
}
async function idContrasena(request, yo) {
  const { pais } = lugar(request);
  return "c" + hexDe(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${yo.k}|${equipoDe(request.headers.get("User-Agent"))}|${pais}`))).slice(0, 15);
}
const tocados = new Map(); // por instancia del Worker: no escribir en cada petición
async function anotarAcceso(request, env, yo) {
  if (!env.DB) return;
  try {
    const id = await idContrasena(request, yo);
    const ahora = Date.now();
    if (ahora - (tocados.get(id) || 0) < TOQUE_MS) return;
    tocados.set(id, ahora);
    if (tocados.size > 500) tocados.clear();
    const { pais, ciudad } = lugar(request);
    await accesosInit(env.DB);
    await env.DB.prepare(`INSERT INTO accesos (id, k, tipo, nombre, pais, ciudad, creado, ultimo) VALUES (?, ?, 'contrasena', ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET ultimo = excluded.ultimo, ciudad = excluded.ciudad`)
      .bind(id, yo.k, equipoDe(request.headers.get("User-Agent")), pais, ciudad, ahora, ahora).run();
  } catch { /* el registro no debe tumbar nada */ }
}

async function handleAccesos(request, env, url) {
  const cors = corsFor(request, env, "GET, POST, DELETE, OPTIONS");
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const yo = await quien(request, env);
  if (!yo) return json({ error: "No autorizado" }, 401);
  if (!env.DB) return json({ error: "Falta el binding D1 llamado DB." }, 503);
  const db = env.DB;
  await accesosInit(db);

  // Alta de este dispositivo: con la contraseña (no con otra llave: una llave robada no fabrica más).
  if (url.pathname === "/dispositivos/alta" && request.method === "POST") {
    if (yo.disp) return json({ error: "Para añadir un dispositivo hace falta la contraseña del servidor." }, 403);
    const body = await request.json().catch(() => ({}));
    const nombre = String(body.nombre || "").trim().slice(0, 60) || equipoDe(request.headers.get("User-Agent"));
    const n = await db.prepare("SELECT COUNT(*) AS n FROM accesos WHERE k = ? AND tipo = 'dispositivo' AND revocado = 0").bind(yo.k).first();
    if (n && n.n >= MAX_DISPOSITIVOS) return json({ error: `Ya tienes ${MAX_DISPOSITIVOS} dispositivos: retira alguno en Ajustes → Accesos.` }, 400);
    const id = hexDe(crypto.getRandomValues(new Uint8Array(8)));
    const token = "d1." + b64urlBuf(crypto.getRandomValues(new Uint8Array(32)));
    const llave = b64urlBuf(crypto.getRandomValues(new Uint8Array(32)));
    const { pais, ciudad } = lugar(request);
    const ahora = Date.now();
    const cid = await idContrasena(request, yo);
    tocados.delete(cid);
    await db.batch([
      db.prepare("INSERT INTO accesos (id, k, tipo, token_hash, llave, miembro, nombre, pais, ciudad, creado, ultimo) VALUES (?, ?, 'dispositivo', ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(id, yo.k, await hashDisp(token), llave, yo.rol === "miembro" ? yo.id : null, nombre, pais, ciudad, ahora, ahora),
      // La entrada con contraseña que acaba de hacer era este mismo dispositivo: no se lista aparte.
      db.prepare("DELETE FROM accesos WHERE id = ? AND tipo = 'contrasena' AND creado > ?").bind(cid, ahora - 3600000),
    ]);
    return json({ id, token, llave });
  }
  // La llave con la que este dispositivo guarda cifrada tu contraseña (solo mientras no se retire).
  if (url.pathname === "/dispositivos/llave" && request.method === "GET") {
    if (!yo.disp) return json({ error: "Solo para dispositivos dados de alta." }, 400);
    const r = await db.prepare("SELECT llave FROM accesos WHERE id = ?").bind(yo.disp).first();
    return r && r.llave ? json({ llave: r.llave }) : json({ error: "Este dispositivo ya no tiene llave." }, 404);
  }
  if (url.pathname === "/accesos" && request.method === "GET") {
    const viejo = Date.now() - 90 * 86400000;
    await db.prepare("DELETE FROM accesos WHERE k = ? AND ultimo < ? AND (tipo = 'contrasena' OR revocado = 1)").bind(yo.k, viejo).run();
    const rs = await db.prepare("SELECT id, tipo, nombre, pais, ciudad, creado, ultimo, revocado FROM accesos WHERE k = ? ORDER BY revocado, ultimo DESC LIMIT 60").bind(yo.k).all();
    return json({ accesos: (rs.results || []).map((r) => ({ ...r, revocado: !!r.revocado, actual: r.id === yo.disp })) });
  }
  // Retirar un dispositivo (también este mismo) u olvidar un acceso con contraseña.
  if (url.pathname === "/accesos" && request.method === "DELETE") {
    const id = String(url.searchParams.get("id") || "");
    const r = await db.prepare("SELECT tipo FROM accesos WHERE id = ? AND k = ?").bind(id, yo.k).first();
    if (!r) return json({ error: "No encuentro ese acceso." }, 404);
    if (r.tipo === "dispositivo") await db.prepare("UPDATE accesos SET revocado = 1, llave = NULL, ultimo = ? WHERE id = ?").bind(Date.now(), id).run();
    else await db.prepare("DELETE FROM accesos WHERE id = ?").bind(id).run();
    return json({ ok: true });
  }
  return json({ error: "Ruta no encontrada" }, 404);
}

/* Freno a quien intenta adivinar contraseñas: más de 30 fallos en una hora desde la misma IP y esa
   IP deja de poder probar hasta la hora siguiente (aunque acierte). Una persona que se equivoca
   no llega nunca; un script que prueba miles, sí. */
const FALLOS_MAX = 30;
async function fallosInit(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS auth_fallos (ip TEXT NOT NULL, hora INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (ip, hora))").run();
}
const horaActual = () => Math.floor(Date.now() / 3600000);
async function bloqueada(request, env) {
  if (!env.DB) return false;
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!ip) return false;
  try {
    await fallosInit(env.DB);
    const r = await env.DB.prepare("SELECT n FROM auth_fallos WHERE ip = ? AND hora = ?").bind(ip, horaActual()).first();
    return !!(r && r.n >= FALLOS_MAX);
  } catch { return false; }
}
async function anotarFallo(request, env) {
  if (!env.DB || !request.headers.get("Authorization")) return;
  const ip = request.headers.get("CF-Connecting-IP") || "";
  if (!ip) return;
  try {
    await fallosInit(env.DB);
    const h = horaActual();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO auth_fallos (ip, hora, n) VALUES (?, ?, 1) ON CONFLICT(ip, hora) DO UPDATE SET n = n + 1").bind(ip, h),
      env.DB.prepare("DELETE FROM auth_fallos WHERE hora < ?").bind(h - 24),
    ]);
  } catch { /* el freno no debe tumbar nada */ }
}

/* Cada conexión bancaria es de quien la usó primero (su espacio k). Con personas de casa en el
   mismo servidor, sin esto bastaba conocer el identificador de una sesión ajena para leer sus
   movimientos o revocarla. El dueño puede recuperar las suyas aunque cambie su contraseña (su k
   cambia con ella); una invitada nunca toca las de otro. */
async function sesionDe(env, sid, yo) {
  if (!env.DB || !sid) return true;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS bank_owner (session TEXT PRIMARY KEY, k TEXT NOT NULL, at INTEGER NOT NULL)").run();
  const row = await env.DB.prepare("SELECT k FROM bank_owner WHERE session = ?").bind(sid).first();
  if (row && row.k === yo.k) return true;
  if (row && !(yo.rol === "dueno" && !String(row.k).startsWith("m-"))) return false;
  await env.DB.prepare("INSERT INTO bank_owner (session, k, at) VALUES (?, ?, ?) ON CONFLICT(session) DO UPDATE SET k = excluded.k, at = excluded.at").bind(sid, yo.k, Date.now()).run();
  return true;
}

async function esDueno(request, env) {
  if (!env.PROXY_TOKEN) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(request.headers.get("Authorization") || "")),
    crypto.subtle.digest("SHA-256", enc.encode("Bearer " + env.PROXY_TOKEN)),
  ]);
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(a, b);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

function errorPage(env, titulo, detalle, status) {
  const app = allowedOrigins(env)[0] || "";
  const volver = app ? `<p><a href="${escapeHtml(app)}">&larr; Volver a la app</a></p>` : "";
  return new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<body style="font:15px/1.5 system-ui,sans-serif;max-width:44rem;margin:3rem auto;padding:0 1rem;color:#1e293b">' +
    `<h2>${escapeHtml(titulo)}</h2>` +
    `<pre style="white-space:pre-wrap;word-break:break-word;background:#f1f5f9;padding:1rem;border-radius:8px;font-size:13px">${escapeHtml(detalle)}</pre>` +
    volver + "</body>",
    { status: status || 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// Hash corto y determinista (FNV-1a). Solo para fabricar una clave cuando el banco no da ninguna.
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

/* Huella estable de cada cuenta. El uid de una cuenta cambia en cada conexión (sesión); la huella
   (`identification_hash` de Enable Banking) es la misma siempre. Con ella la app sabe que los
   movimientos de una conexión nueva son de la misma cuenta y no los mete otra vez. */
function huellasCuentas(sess) {
  const m = new Map();
  const poner = (uid, h) => { if (uid && h && !m.has(uid)) m.set(uid, String(h).slice(0, 40)); };
  for (const a of (Array.isArray(sess && sess.accounts_data) ? sess.accounts_data : [])) if (a) poner(a.uid, a.identification_hash);
  for (const a of (Array.isArray(sess && sess.accounts) ? sess.accounts : [])) if (a && typeof a === "object") poner(a.uid, a.identification_hash);
  return m;
}

// Convierte una transacción de Enable Banking al esquema de la app.
function mapEbTransaction(tx, uid) {
  const amt = parseFloat((tx.transaction_amount && tx.transaction_amount.amount) || "0") || 0;
  const sign = tx.credit_debit_indicator === "DBIT" ? -1 : 1; // DBIT = sale (gasto); CRDT = entra (ingreso)
  const amount = Math.round(sign * Math.abs(amt) * 100) / 100;
  const date = tx.booking_date || tx.value_date || tx.transaction_date || null;
  const cp = tx.credit_debit_indicator === "DBIT" ? tx.creditor : tx.debtor; // la contraparte útil
  const cpName = (cp && cp.name) || "";
  const remit = Array.isArray(tx.remittance_information) ? tx.remittance_information.join(" ") : (tx.remittance_information || "");
  const concept = (cpName || remit || "Movimiento").toString().replace(/\s+/g, " ").trim().slice(0, 140);
  const ref = tx.entry_reference || tx.transaction_id || null;
  // Sin referencia del banco no hay deduplicación posible: el mismo movimiento entraba en cada
  // sincronización. Se fabrica una clave determinista con lo que sí es estable (cuenta, fecha,
  // importe, concepto), legible para poder depurarla. `hasId:false` deja constancia.
  const bankId = ref || `h:${String(uid || "").slice(0, 8)}:${date || "?"}:${Math.round(amount * 100)}:${fnv1a(concept.toLowerCase())}`;
  // Saldo tras el movimiento, si el banco lo da: permite saber el saldo al día sin pedir /balances.
  const bat = tx.balance_after_transaction && tx.balance_after_transaction.balance_amount;
  const saldo = bat && bat.amount != null && isFinite(Number(bat.amount)) ? Number(bat.amount) : undefined;
  // La cuenta de la contraparte (IBAN) dice a dónde va el dinero mejor que el nombre: tus
  // traspasos y lo que mandas al bróker llevan tu propio nombre. Y el concepto que escribiste
  // en la transferencia («aportación fondos») se perdía si el banco daba nombre.
  const cpAcc = tx.credit_debit_indicator === "DBIT" ? tx.creditor_account : tx.debtor_account;
  const cpIban = cpAcc && typeof cpAcc.iban === "string" ? cpAcc.iban.replace(/\s+/g, "").toUpperCase().slice(0, 34) : "";
  const detalle = cpName && remit ? remit.toString().replace(/\s+/g, " ").trim().slice(0, 140) : "";
  return { bankId, hasId: !!ref, date, amount, currency: tx.transaction_amount && tx.transaction_amount.currency, concept, ...(saldo !== undefined ? { saldo } : {}), ...(cpIban ? { cpIban } : {}), ...(detalle && detalle !== concept ? { detalle } : {}) };
}

// Baja los movimientos de una cuenta para UNA ventana de fechas (paginando con continuation_key).
// `budget` limita el nº total de peticiones (Cloudflare free = 50 subrequests por invocación).
async function ebAccountTransactions(env, uid, from, to, budget, psuH, txStatus) {
  let all = [], cont = null, pages = 0;
  do {
    if (budget && budget.left <= 0) break;
    let path = `/accounts/${uid}/transactions?date_from=${from}&date_to=${to}`;
    // No pedíamos estado y luego descartábamos lo que no fuera BOOK. Muchos bancos exigen que el
    // filtro venga en la petición y rechazan con 400 el valor por defecto que ponga el proveedor.
    if (txStatus) path += `&transaction_status=${encodeURIComponent(txStatus)}`;
    if (cont) path += `&continuation_key=${encodeURIComponent(cont)}`;
    const r = await ebFetch(env, path, { headers: psuH || {} });
    if (budget) budget.left--;
    // El rango va en el mensaje: sin él, un 400 del banco no dice qué ventana lo ha provocado
    // y no se puede distinguir "no llega tan atrás" de "la petición está mal formada".
    if (!r.ok) throw new Error(`transactions ${from}..${to} HTTP ` + r.status + ": " + (await r.text()).slice(0, 200));
    const j = await r.json();
    all = all.concat(j.transactions || []);
    cont = j.continuation_key || null;
    pages++;
  } while (cont && pages < 25);
  return all;
}

// Baja el histórico troceando en ventanas de 90 días (muchos bancos, p. ej. CaixaBank, rechazan
// rangos largos con 422 "Wrong transactions period"). Camina hacia atrás desde `to` hasta `from`,
// y para si el banco rechaza una ventana (4xx = ya no deja ir más atrás) o se agota el presupuesto.
async function ebAccountHistory(env, uid, fromISO, toISO, budget, psuH, txStatus) {
  const DAY = 86400000, WIN = 90 * DAY;
  const start = Date.parse(fromISO + "T00:00:00Z");
  let winEnd = Date.parse(toISO + "T00:00:00Z");
  let all = [], guard = 0;
  while (winEnd > start && guard < 20 && (!budget || budget.left > 0)) {
    guard++;
    let winStart = Math.max(start, winEnd - WIN);
    try {
      all = all.concat(await ebAccountTransactions(env, uid, new Date(winStart).toISOString().slice(0, 10), new Date(winEnd).toISOString().slice(0, 10), budget, psuH, txStatus));
    } catch (e) {
      const msg = String((e && e.message) || e);
      // Consentimiento muerto (401/403) o límite de accesos agotado (429): reintentar no arregla
      // nada y, en el 429, gasta otra de las pocas consultas diarias que deja el banco.
      const auth = /HTTP (401|403|429)/.test(msg);
      // Hay bancos que rechazan la ventana de 90 días aunque el consentimiento esté vivo. Antes
      // de dar la sincronización por perdida, se reintenta la ventana más reciente con 30 días:
      // así se distingue "el rango es demasiado ancho" de "la conexión está rota".
      if (guard === 1 && !auth && /HTTP 4\d\d/.test(msg) && winEnd - winStart > 30 * DAY && (!budget || budget.left > 0)) {
        winStart = Math.max(start, winEnd - 30 * DAY);
        all = all.concat(await ebAccountTransactions(env, uid, new Date(winStart).toISOString().slice(0, 10), new Date(winEnd).toISOString().slice(0, 10), budget, psuH, txStatus));
      } else {
        // Un 4xx en la PRIMERA ventana (la más reciente) NO es "ya no hay más histórico": es la
        // conexión rota. Tragárselo aquí era lo que hacía que la app devolviese 0 movimientos
        // con un 200 y cantase "sin novedades" durante meses.
        if (guard === 1) throw e;
        if (/HTTP 4\d\d/.test(msg)) break; // el banco no deja ir más atrás
        throw e;
      }
    }
    winEnd = winStart - DAY; // siguiente ventana, un día antes para no solapar
  }
  return all;
}
function allowedOrigins(env) {
  return String(env.ALLOW_ORIGIN || "").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter(Boolean);
}
function corsFor(request, env, methods = "GET, OPTIONS") {
  const list = allowedOrigins(env);
  const origin = (request.headers.get("Origin") || "").replace(/\/+$/, "");
  const ok = list.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : (list[0] || "*"),
    "Access-Control-Allow-Methods": methods,
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin",
  };
}
function bankCors(request, env) { return corsFor(request, env); }

async function handleBank(request, env, url) {
  const callback = url.origin + "/bank/callback";
  const psuH = psuHeaders(request, url); // van en todas las llamadas de datos al banco
  if (!env.PROXY_TOKEN) return errorPage(env, "Este Worker aún no tiene contraseña", "Ponle una contraseña (secreto PROXY_TOKEN en Cloudflare) antes de conectar ningún banco.", 503);

  // Endpoint que llama la APP: devuelve los movimientos ya mapeados de la sesión.
  if (url.pathname === "/bank/transactions") {
    const cors = bankCors(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!(await autorizado(request, env))) return new Response(JSON.stringify({ error: "No autorizado" }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
    const sid = url.searchParams.get("session");
    if (!sid) return new Response(JSON.stringify({ error: "falta ?session=" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
    if (!(await sesionDe(env, sid, await quien(request, env)))) return new Response(JSON.stringify({ error: "Esta conexión bancaria es de otra persona de este servidor." }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
    // `date_to` iba dos días en el FUTURO. Varios bancos españoles rechazan de plano un rango
    // que pide movimientos que aún no existen, y CaixaBank contesta 400 ASPSP_ERROR "Unknown
    // error", que no dice nada. Se recorta a hoy salvo que se pida otra cosa a mano.
    const to = url.searchParams.get("to") || new Date().toISOString().slice(0, 10);
    // Por defecto NO se manda filtro de estado: así sincronizaba correctamente el 2026-09-07 con
    // una sesión válida, y no se mete una variable nueva en un camino que ya funciona. Queda
    // disponible para diagnóstico: ?tx_status=BOOK / PDNG / ALL.
    const txStatus = url.searchParams.get("tx_status") === "none" ? "" : (url.searchParams.get("tx_status") || "");
    const from = url.searchParams.get("from") || new Date(Date.now() - 730 * 86400000).toISOString().slice(0, 10);
    const sr = await ebFetch(env, `/sessions/${encodeURIComponent(sid)}`);
    if (!sr.ok) return new Response(await sr.text(), { status: sr.status, headers: { ...cors, "Content-Type": "application/json" } });
    const sess = await sr.json();
    // Filtro opcional por cuenta: ?account=<uid> trae SOLO esa cuenta (para no mezclar cuentas).
    const wantUid = url.searchParams.get("account") || null;
    const uids = (sess.accounts || []).map((a) => (typeof a === "string" ? a : (a && a.uid))).filter(Boolean).filter((u) => !wantUid || u === wantUid);
    const huellas = huellasCuentas(sess);
    const movements = [];
    const errors = [];
    let noId = 0; // movimientos a los que el banco no ha dado referencia (clave fabricada)
    const budget = { left: 44 }; // margen bajo el límite de 50 subrequests de Cloudflare
    for (const uid of uids) {
      try {
        const txs = await ebAccountHistory(env, uid, from, to, budget, psuH, txStatus);
        // Dos movimientos idénticos el mismo día (dos cafés iguales) sin referencia del banco
        // compartirían clave fabricada y el segundo se perdería. Se numeran dentro de la
        // respuesta (#2, #3…): el conjunto de claves es el mismo aunque el banco cambie el orden.
        const seen = new Map();
        for (const t of txs) if (t.status === "BOOK") {
          const m = mapEbTransaction(t, uid); m.accountUid = uid;
          if (huellas.has(uid)) m.cuenta = huellas.get(uid);
          if (!m.hasId) { const n = (seen.get(m.bankId) || 0) + 1; seen.set(m.bankId, n); if (n > 1) m.bankId += "#" + n; noId++; }
          movements.push(m);
        }
      } catch (e) {
        // Un fallo en una cuenta no debe tumbar toda la sincronización: lo registramos y seguimos.
        errors.push({ uid, error: String((e && e.message) || e).slice(0, 200) });
      }
    }
    if (movements.length || !errors.length) await markSeen(env, sid);
    // Éxito parcial (una cuenta falla, otra no) sigue siendo 200: hay datos que ingerir.
    // Pero "ninguna cuenta ha respondido" es un fallo, y devolverlo como 200 con la lista vacía
    // es exactamente lo que hacía invisible el permiso caducado. Se propaga el estado real.
    if (!movements.length && (errors.length || !uids.length)) {
      // Si el filtro de cuenta no casa, decir CUÁLES hay: los uid cambian al renovar la sesión,
      // y un "no contiene esa cuenta" a secas no deja claro que solo hay que reelegirla.
      const todos = (sess.accounts || []).map((a) => (typeof a === "string" ? a : (a && a.uid))).filter(Boolean);
      const first = errors.length ? errors[0].error
        : (wantUid ? `la sesión no contiene la cuenta ${wantUid}. Las de esta sesión son: ${todos.join(", ") || "(ninguna)"}. Vuelve a elegir la cuenta en Ajustes.`
          : "la sesión no tiene ninguna cuenta");
      const m = /HTTP (\d{3})/.exec(first);
      const status = m ? Number(m[1]) : 502;
      return new Response(JSON.stringify({ movements, errors, error: first }), { status, headers: { ...cors, "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ movements, errors, noId }), { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
  }

  // Lista las cuentas de la sesión (uid, nombre, IBAN) para que la app deje elegir cuál seguir.
  if (url.pathname === "/bank/accounts") {
    const cors = bankCors(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!(await autorizado(request, env))) return new Response(JSON.stringify({ error: "No autorizado" }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
    const sid = url.searchParams.get("session");
    if (!sid) return new Response(JSON.stringify({ error: "falta ?session=" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
    if (!(await sesionDe(env, sid, await quien(request, env)))) return new Response(JSON.stringify({ error: "Esta conexión bancaria es de otra persona de este servidor." }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
    const sr = await ebFetch(env, `/sessions/${encodeURIComponent(sid)}`);
    if (!sr.ok) return new Response(await sr.text(), { status: sr.status, headers: { ...cors, "Content-Type": "application/json" } });
    const sess = await sr.json();
    const accounts = [];
    for (const a of (sess.accounts || [])) {
      const uid = typeof a === "string" ? a : (a && a.uid);
      if (!uid) continue;
      let name = typeof a === "object" ? (a.name || a.product || "") : "";
      let iban = typeof a === "object" ? (a.account_id && a.account_id.iban) : null;
      let type = typeof a === "object" ? a.cash_account_type : null;
      // El fallo de `details` se tragaba en silencio y la cuenta salía llamándose como su uid.
      // Es la llamada de datos más simple que hay (sin fechas ni filtros): si ESTA falla, el
      // problema no es la ventana de transacciones sino el acceso al banco entero.
      let detailsError = null;
      if (!name || !iban) {
        try {
          const dr = await ebFetch(env, `/accounts/${uid}/details`, { headers: psuH });
          if (dr.ok) { const d = await dr.json(); name = name || d.name || d.product || ""; iban = iban || (d.account_id && d.account_id.iban) || null; type = type || d.cash_account_type || null; }
          else detailsError = "HTTP " + dr.status + ": " + (await dr.text()).slice(0, 200);
        } catch (e) { detailsError = String((e && e.message) || e).slice(0, 200); }
      }
      // Saldo por cuenta. Cuando el banco no da nombre ni IBAN (details falla), el saldo es lo
      // único que permite distinguir una cuenta de otra en el desplegable: sin esto, elegir
      // "la buena" entre dos uid hexadecimales es adivinar.
      let balance = null, currency = null;
      try {
        const br = await ebFetch(env, `/accounts/${uid}/balances`, { headers: psuH });
        if (br.ok) {
          const list = (await br.json()).balances || [];
          const pick = list.find((x) => /ITAV|available/i.test(x.balance_type || "")) || list.find((x) => /CLBD|booked/i.test(x.balance_type || "")) || list[0];
          if (pick && pick.balance_amount) { balance = Number(pick.balance_amount.amount); currency = pick.balance_amount.currency || null; }
        }
      } catch { /* el saldo es orientativo */ }
      accounts.push({ uid, name: name || uid.slice(0, 8), iban, type, balance, currency, ...(detailsError ? { detailsError } : {}) });
    }
    return new Response(JSON.stringify({ accounts }), { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
  }

  // Saldo REAL actual de la cuenta (lo que ves en tu banco). Enable Banking lo da en /balances.
  if (url.pathname === "/bank/balance") {
    const cors = bankCors(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!(await autorizado(request, env))) return new Response(JSON.stringify({ error: "No autorizado" }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
    const sid = url.searchParams.get("session");
    if (!sid) return new Response(JSON.stringify({ error: "falta ?session=" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
    if (!(await sesionDe(env, sid, await quien(request, env)))) return new Response(JSON.stringify({ error: "Esta conexión bancaria es de otra persona de este servidor." }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
    const wantUid = url.searchParams.get("account") || null;
    const sr = await ebFetch(env, `/sessions/${encodeURIComponent(sid)}`);
    if (!sr.ok) return new Response(await sr.text(), { status: sr.status, headers: { ...cors, "Content-Type": "application/json" } });
    const sess = await sr.json();
    const uids = (sess.accounts || []).map((a) => (typeof a === "string" ? a : (a && a.uid))).filter(Boolean).filter((u) => !wantUid || u === wantUid);
    const balances = [];
    for (const uid of uids) {
      try {
        const br = await ebFetch(env, `/accounts/${uid}/balances`, { headers: psuH });
        if (!br.ok) { balances.push({ uid, error: "HTTP " + br.status }); continue; }
        const list = (await br.json()).balances || [];
        // Preferimos el saldo "disponible" (ITAV); si no, el "contable" (CLBD); si no, el primero.
        const pick = list.find((b) => /ITAV|available/i.test(b.balance_type || "")) ||
                     list.find((b) => /CLBD|booked/i.test(b.balance_type || "")) || list[0];
        const amt = pick && pick.balance_amount;
        // El contable (CLBD) y su fecha van aparte: con él y los movimientos ya contabilizados
        // que lleguen después, la app mantiene el saldo al día sin volver a preguntar al banco.
        const bk = list.find((b) => /CLBD|booked/i.test(b.balance_type || ""));
        balances.push({ uid, amount: amt ? Number(amt.amount) : null, currency: amt ? amt.currency : null,
          type: pick ? pick.balance_type : null, at: pick ? (pick.reference_date || pick.last_change_date_time || null) : null,
          ...(bk && bk.balance_amount ? { booked: Number(bk.balance_amount.amount), bookedAt: bk.reference_date || null } : {}) });
      } catch (e) { balances.push({ uid, error: String((e && e.message) || e).slice(0, 120) }); }
    }
    return new Response(JSON.stringify({ balances }), { status: 200, headers: { ...cors, "Content-Type": "application/json" } });
  }

  // Diagnóstico: confirma que la firma JWT y la clave funcionan. Devuelve los datos de tu app.
  // Iba sin autorizar: cualquiera con la URL del Worker veía los datos de tu aplicación de
  // Enable Banking. Ahora pide el mismo token que el resto, así que se llama desde la app
  // (Ajustes → Probar backend), no escribiendo la URL en el navegador.
  if (url.pathname === "/bank/ping") {
    const cors = bankCors(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!(await autorizado(request, env))) return new Response(JSON.stringify({ error: "No autorizado" }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
    const r = await ebFetch(env, "/application");
    return new Response(await r.text(), { status: r.status, headers: { ...cors, "Content-Type": "application/json" } });
  }

  // Listar bancos disponibles del país. La APP lo llama para el selector de banco (CORS + token).
  if (url.pathname === "/bank/aspsps") {
    const cors = bankCors(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!(await autorizado(request, env))) return new Response(JSON.stringify({ error: "No autorizado" }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
    const country = url.searchParams.get("country") || "ES";
    const r = await ebFetch(env, "/aspsps?country=" + encodeURIComponent(country));
    return new Response(await r.text(), { status: r.status, headers: { ...cors, "Content-Type": "application/json" } });
  }

  // Revocar una sesión en Enable Banking. Al quitar un banco la app solo borraba su copia local:
  // la sesión seguía viva en EB y el consentimiento colgado en el banco. Con bancos que solo
  // admiten un consentimiento activo por proveedor, esa basura bloquea las reconexiones.
  if (url.pathname === "/bank/revoke") {
    const cors = bankCors(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!(await autorizado(request, env))) return new Response(JSON.stringify({ error: "No autorizado" }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
    const sid = url.searchParams.get("session");
    if (!sid) return new Response(JSON.stringify({ error: "falta ?session=" }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } });
    if (!(await sesionDe(env, sid, await quien(request, env)))) return new Response(JSON.stringify({ error: "Esta conexión bancaria es de otra persona de este servidor." }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
    const r = await ebFetch(env, `/sessions/${encodeURIComponent(sid)}`, { method: "DELETE" });
    return new Response(await r.text() || JSON.stringify({ ok: r.ok, status: r.status }), { status: r.status, headers: { ...cors, "Content-Type": "application/json" } });
  }

  // Ficha completa de UN banco: validez máxima del consentimiento, tipos de usuario y métodos
  // de autorización. Es lo que hay que mirar cuando el banco contesta "invalid_request".
  if (url.pathname === "/bank/aspsp") {
    const cors = bankCors(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!(await autorizado(request, env))) return new Response(JSON.stringify({ error: "No autorizado" }), { status: 401, headers: { ...cors, "Content-Type": "application/json" } });
    const info = await ebFindAspsp(env, url.searchParams.get("name") || "", url.searchParams.get("country") || "ES");
    return new Response(JSON.stringify(info || { error: "banco no encontrado" }), { status: info ? 200 : 404, headers: { ...cors, "Content-Type": "application/json" } });
  }

  // La app registra aquí, con tu contraseña, el código de un solo uso con el que va a ir al banco.
  // Así /bank/auth (que es una navegación y no puede llevar contraseña) solo arranca conexiones
  // que tu app ha pedido: nadie puede usar tu cuenta de Enable Banking con solo saber la dirección.
  if (url.pathname === "/bank/inicio") {
    const cors = corsFor(request, env, "POST, OPTIONS");
    const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { ...cors, "Content-Type": "application/json" } });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return json({ error: "método no permitido" }, 405);
    const yo = await quien(request, env);
    if (!yo) return json({ error: "No autorizado" }, 401);
    if (!env.DB) return json({ error: "Falta el binding D1 llamado DB." }, 503);
    const body = await request.json().catch(() => ({}));
    const n = String(body.nonce || "");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(n)) return json({ error: "código no válido" }, 400);
    await inicioInit(env.DB);
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO bank_inicio (nonce, k, at, usado) VALUES (?, ?, ?, 0)").bind(n, yo.k, Date.now()),
      env.DB.prepare("DELETE FROM bank_inicio WHERE at < ?").bind(Date.now() - 86400000),
    ]);
    return json({ ok: true });
  }

  // Iniciar la conexión: abre sesión y te redirige al banco para el login/SCA.
  if (url.pathname === "/bank/auth") {
    const name = url.searchParams.get("aspsp");
    const country = url.searchParams.get("country") || "ES";
    if (!name) return errorPage(env, "Falta el banco", "Llama a /bank/auth?aspsp=NOMBRE&country=CC (los nombres válidos están en /bank/aspsps).", 400);
    // Pedíamos 10 días de consentimiento: la conexión se moría sola cada semana y media y la app
    // seguía diciendo que todo iba bien. Desde julio de 2023 PSD2 permite hasta 180 días sin
    // repetir la autenticación (Reglamento Delegado UE 2022/2360); algunos bancos admiten menos,
    // así que pedimos lo máximo que declare ESTE banco sin pasarnos (pasarse hace que /auth falle).
    // Si el banco no declara nada, 90 días, como hasta ahora.
    const info = await ebFindAspsp(env, name, country);
    const maxSecs = Number(info && info.maximum_consent_validity) || 90 * 86400;
    // Los tres parámetros se pueden forzar por query (?days= ?psu= ?auth_method=) para poder
    // bisecar un "invalid_request" del banco sin tocar el código ni volver a desplegar.
    const qDays = Number(url.searchParams.get("days")) || 0;
    const secs = qDays ? qDays * 86400 : Math.max(86400, Math.min(180 * 86400, maxSecs) - 600); // 10 min de margen
    // Hay bancos que solo existen como "business" en Enable Banking; mandarles "personal" a
    // ciegas era un error garantizado al conectar.
    const psuTypes = (info && Array.isArray(info.psu_types)) ? info.psu_types : [];
    const psu = url.searchParams.get("psu") || (psuTypes.length ? (psuTypes.includes("personal") ? "personal" : psuTypes[0]) : "personal");
    // Bancos con varios métodos de autorización: si no eliges, Enable Banking coge uno por
    // defecto que el banco puede rechazar. Permitimos fijarlo a mano.
    const authMethod = url.searchParams.get("auth_method") || "";
    // `state` vuelve del banco tal cual, también cuando la cosa falla. Metemos ahí lo que hemos
    // pedido para que la página de error pueda enseñarlo: sin esto, un "invalid_request" pelado
    // no dice contra qué parámetros se ha estrellado.
    // Con ?state=uuid se manda un UUID pelado, como antes de meterle datos dentro. Sirve para
    // reproducir byte a byte la petición que sí funcionaba en julio y poder afirmar, sin
    // suposiciones, si algo de NUESTRO lado cambió el resultado.
    // Código de un solo uso que pone la app: vuelve con la sesión (&n=) y la app solo acepta la
    // vuelta que ella misma inició. Un ?bank_session= fabricado no lo lleva.
    const nonce = /^[A-Za-z0-9_-]{8,64}$/.test(url.searchParams.get("nonce") || "") ? url.searchParams.get("nonce") : "";
    // Solo con un código que la app registró antes (con tu contraseña), sin usar y de hace menos
    // de media hora.
    const ini = nonce && env.DB ? (await inicioInit(env.DB), await env.DB.prepare("SELECT k, at, usado FROM bank_inicio WHERE nonce = ?").bind(nonce).first()) : null;
    if (!ini || ini.usado || Date.now() - ini.at > 30 * 60000) {
      return errorPage(env, "Empieza la conexión desde la app", "Por seguridad, la conexión con tu banco solo se puede empezar desde Mis Finanzas: «Conectar tu banco» o Ajustes → Banco. Si venías de ahí, vuelve a la app e inténtalo otra vez (el código caduca a la media hora y vale una sola vez).", 403);
    }
    await env.DB.prepare("UPDATE bank_inicio SET usado = 1 WHERE nonce = ?").bind(nonce).run();
    const state = url.searchParams.get("state") === "uuid"
      ? crypto.randomUUID()
      : b64urlStr(JSON.stringify({ n: name, c: country, p: psu, d: Math.round(secs / 86400), m: authMethod, r: Math.random().toString(36).slice(2, 8), ...(nonce ? { k: nonce } : {}) }));
    // `access` va con solo `valid_until`, que es lo que el banco viene aceptando: llega a mostrar
    // su login y admite la firma. Declarar balances/transactions (?access=full) queda como
    // variante a mano; ponerlo por defecto sería mover una variable que sabemos que no falla.
    const access = { valid_until: new Date(Date.now() + secs * 1000).toISOString() };
    if (url.searchParams.get("access") === "full") { access.balances = true; access.transactions = true; }
    const body = {
      access,
      aspsp: { name, country },
      state,
      redirect_url: callback,
      psu_type: psu,
      ...(authMethod ? { auth_method: authMethod } : {}),
    };
    const r = await ebFetch(env, "/auth", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const raw = await r.text();
    // ?debug=1 enseña la petición y la respuesta enteras en vez de redirigir. Es la única
    // manera de ver qué acepta Enable Banking sin pasar por el login del banco.
    if (url.searchParams.get("debug")) {
      return errorPage(env, `Diagnóstico de /auth — Enable Banking respondió ${r.status}`,
        "PETICIÓN enviada a POST /auth:\n" + JSON.stringify(body, null, 2) + "\n\nRESPUESTA:\n" + raw.slice(0, 1500), 200);
    }
    if (!r.ok) {
      return errorPage(env, "El banco no ha aceptado la conexión",
        `Banco: ${name} (${country})\nTipo de usuario: ${psu}\nConsentimiento pedido: ${Math.round(secs / 86400)} días\nEnable Banking respondió ${r.status}:\n\n` + raw.slice(0, 1200), 200);
    }
    let data = {};
    try { data = JSON.parse(raw); } catch { /* respuesta no JSON */ }
    if (data.url) return Response.redirect(data.url, 302);
    return errorPage(env, "Enable Banking no ha devuelto URL de login", raw.slice(0, 1200), 200);
  }

  // Vuelta del banco: crea la sesión con el "code" y REDIRIGE a la app con el session_id.
  if (url.pathname === "/bank/callback") {
    const code = url.searchParams.get("code");
    // Cuando el usuario cancela el SCA o el banco rechaza, vuelve con ?error= en vez de ?code=.
    // Antes eso caía en el mismo mensaje seco de "no devolvió code" y parecía un fallo nuestro.
    const bankErr = url.searchParams.get("error");
    // Un "invalid_request" sin descripción no permite arreglar nada. Enseñamos TODO lo que ha
    // vuelto y, desde `state`, contra qué parámetros se ha estrellado la petición.
    if (bankErr || !code) {
      const params = [...url.searchParams.entries()].map(([k, v]) => `  ${k} = ${v}`).join("\n") || "  (ninguno)";
      let pedido = "  (no se ha podido leer el state)";
      try {
        const s = JSON.parse(atob(String(url.searchParams.get("state") || "").replace(/-/g, "+").replace(/_/g, "/")));
        pedido = `  banco = ${s.n} (${s.c})\n  psu_type = ${s.p}\n  consentimiento = ${s.d} días\n  auth_method = ${s.m || "(por defecto)"}`;
      } catch { /* state ajeno o ilegible */ }
      return errorPage(env,
        bankErr ? "El banco no ha autorizado la conexión" : "El banco no ha devuelto el código de autorización",
        `Lo que respondió Enable Banking:\n${params}\n\nLo que le habíamos pedido:\n${pedido}\n\n` +
        "Vuelve a la app e inténtalo otra vez desde «Conectar tu banco». Para ver la ficha del banco (métodos de autorización, validez máxima): Ajustes → Banco → Probar servidor.", 200);
    }
    const sr = await ebFetch(env, "/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
    if (!sr.ok) return errorPage(env, "Error creando la sesión", `Enable Banking respondió ${sr.status}:\n\n` + (await sr.text()).slice(0, 1200), 200);
    const sess = await sr.json();
    // ALLOW_ORIGIN admite varias webs separadas por comas: se vuelve a la primera.
    const app = allowedOrigins(env)[0] || "";
    // Sin session_id no hay conexión posible: redirigir con el parámetro vacío dejaba a la app
    // sin hacer nada y sin decir nada, que es la peor de las salidas.
    if (!sess.session_id) return errorPage(env, "Enable Banking no ha devuelto session_id", JSON.stringify(sess, null, 2).slice(0, 1200), 200);
    if (!app) return errorPage(env, "Falta ALLOW_ORIGIN en el Worker", "No sé a qué URL devolverte. Tu sesión se ha creado igualmente:\n\nsession_id = " + sess.session_id, 200);
    let nonce = "";
    try { const st = JSON.parse(atob(String(url.searchParams.get("state") || "").replace(/-/g, "+").replace(/_/g, "/"))); if (/^[A-Za-z0-9_-]{8,64}$/.test(st.k || "")) nonce = st.k; } catch { /* state sin código */ }
    // La conexión es de quien la empezó: su espacio queda como dueño desde ya.
    if (nonce && env.DB) {
      try {
        await inicioInit(env.DB);
        const ini = await env.DB.prepare("SELECT k FROM bank_inicio WHERE nonce = ?").bind(nonce).first();
        if (ini) {
          await env.DB.prepare("CREATE TABLE IF NOT EXISTS bank_owner (session TEXT PRIMARY KEY, k TEXT NOT NULL, at INTEGER NOT NULL)").run();
          await env.DB.prepare("INSERT OR REPLACE INTO bank_owner (session, k, at) VALUES (?, ?, ?)").bind(sess.session_id, ini.k, Date.now()).run();
        }
      } catch { /* si falla, la primera persona que la use quedará como dueña */ }
    }
    return Response.redirect(app + "/?bank_session=" + encodeURIComponent(sess.session_id) + (nonce ? "&n=" + nonce : ""), 302);
  }

  return new Response("Ruta de banco no encontrada", { status: 404 });
}

/* ============================================================
   ALMACENAMIENTO (Cloudflare D1) — sustituye a Google Drive
   ------------------------------------------------------------
   Por qué D1 y no KV: KV es de consistencia eventual, así que una escritura desde el móvil
   podía no verse al leer desde el PC y se volvía a abrir la misma carrera que ya nos borró
   datos con Drive. D1 es de consistencia fuerte y su plan gratuito permite dos órdenes de
   magnitud más de escrituras.

   Requiere un binding D1 llamado DB (Cloudflare → Worker → Settings → Bindings → D1).
   Si no está, las rutas responden con un mensaje claro en vez de romperse.
   ============================================================ */
// D1 no admite filas de más de ~2 MB: por encima, el guardado fallaba con un 500 genérico.
const STORE_MAX_BYTES = 1900000;
const BACKEND_VERSION = "2026-12-14";
// Capacidades que la app comprueba para avisar de que conviene actualizar el servidor.
const BACKEND_RASGOS = ["nonce-banco", "borrar-servidor", "historial-30-dias", "saldo-contable", "saldo-por-movimiento", "permiso-180-dias", "inversiones", "inversiones-intradia", "miembros", "banco-por-persona", "freno-contrasenas", "banco-inicio", "cambio-contrasena", "invitacion-caduca", "ia-compartida", "miembro-yo", "contraparte", "ia-modelo-casa", "huella-cuenta", "ia-saldo", "ia-modelo-auto", "dispositivos"];
const STORE_HISTORY = 10;                // versiones recientes que se conservan siempre
const STORE_HISTORY_DAYS = 30;           // y, además, la última de cada día durante este tiempo

// La clave se DERIVA del token en vez de ser fija: si algún día dos personas comparten un
// Worker, sus datos quedan separados sin tener que construir un sistema de usuarios.
async function storeKeyDe(token) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("finz:" + (token || "sin-token")));
  return [...new Uint8Array(buf)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function storeKey(env) { return storeKeyDe(env.PROXY_TOKEN); }

/* Cambiar la contraseña del servidor sin perder nada. Tus datos van ligados a ella (su resumen es
   tu espacio k), así que al cambiarla empezarías de cero. Si pones la de antes en el secreto
   PROXY_TOKEN_ANTERIOR, la primera vez que entras con la nueva se trasladan tu copia, su historial,
   tu bandeja, los precios que sigues y tus conexiones bancarias. La de antes ya no abre nada. */
const migrados = new Set();
async function migrarDueno(env, kNueva) {
  if (!env.PROXY_TOKEN_ANTERIOR || !env.DB || migrados.has(kNueva)) return;
  const kVieja = await storeKeyDe(env.PROXY_TOKEN_ANTERIOR);
  if (kVieja === kNueva) { migrados.add(kNueva); return; }
  const db = env.DB;
  await storeInit(db); await inboxInit(db); await preciosInit(db);
  await db.prepare("CREATE TABLE IF NOT EXISTS bank_owner (session TEXT PRIMARY KEY, k TEXT NOT NULL, at INTEGER NOT NULL)").run();
  const vieja = await db.prepare("SELECT 1 AS x FROM store WHERE k = ?").bind(kVieja).first();
  const nueva = await db.prepare("SELECT 1 AS x FROM store WHERE k = ?").bind(kNueva).first();
  if (vieja && !nueva) {
    await db.batch([
      db.prepare("UPDATE store SET k = ? WHERE k = ?").bind(kNueva, kVieja),
      db.prepare("UPDATE store_history SET k = ? WHERE k = ?").bind(kNueva, kVieja),
      db.prepare("UPDATE inbox SET k = ? WHERE k = ?").bind(kNueva, kVieja),
      db.prepare("UPDATE OR IGNORE inbox_log SET k = ? WHERE k = ?").bind(kNueva, kVieja),
      db.prepare("UPDATE OR IGNORE precios_seguir SET k = ? WHERE k = ?").bind(kNueva, kVieja),
      db.prepare("UPDATE bank_owner SET k = ? WHERE k = ?").bind(kNueva, kVieja),
    ]);
  }
  migrados.add(kNueva);
}

async function inicioInit(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS bank_inicio (nonce TEXT PRIMARY KEY, k TEXT NOT NULL, at INTEGER NOT NULL, usado INTEGER NOT NULL DEFAULT 0)").run();
}

// Las tablas se crean al vuelo: desplegar el Worker no debe exigir ejecutar migraciones a
// mano, que es justo donde se atasca quien lo instala por primera vez.
async function storeInit(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS store (k TEXT PRIMARY KEY, payload TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL)").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS store_history (k TEXT NOT NULL, version INTEGER NOT NULL, payload TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (k, version))").run();
}

// Bandeja de entrada: lo que el disparador programado baja del banco mientras la app está
// cerrada. NO se clasifica aquí a propósito — las reglas, la memoria de activos y la
// deduplicación contra tu histórico viven en la app, y duplicar esa lógica en el Worker sería
// la receta para que las dos versiones se separen con el tiempo. El Worker captura; la app
// clasifica al abrir. Así no se pierde nada aunque pases semanas sin entrar.
// La normativa (PSD2) deja al banco limitar a 4 al día las consultas hechas SIN el usuario
// delante, por consentimiento; CaixaBank lo aplica (error HUB046, HTTP 429). Al agotarlas, el
// banco bloquea también las consultas desde la app. Por eso el cron cuenta lo que hace la app:
// si acaba de consultar el banco, el cron no repite.
async function seenInit(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS bank_seen (session TEXT PRIMARY KEY, at INTEGER NOT NULL)").run();
}
async function markSeen(env, sid) {
  if (!env.DB || !sid) return;
  try { await seenInit(env.DB); await env.DB.prepare("INSERT OR REPLACE INTO bank_seen (session, at) VALUES (?, ?)").bind(sid, Date.now()).run(); } catch { /* best-effort */ }
}

async function inboxInit(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS inbox (k TEXT NOT NULL, bank_id TEXT NOT NULL, mov TEXT NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (k, bank_id))").run();
  // Resultado de la última captura, por usuario. Sin esto el cron fallaba en silencio: la app
  // no tenía forma de saber si llevaba días sin bajar nada o si funcionaba.
  await db.prepare("CREATE TABLE IF NOT EXISTS inbox_log (k TEXT PRIMARY KEY, at INTEGER NOT NULL, result TEXT NOT NULL)").run();
}

// Baja lo reciente de todas las conexiones guardadas y lo deja en la bandeja.
// Se llama desde el cron (sin petición HTTP) y desde /store/refresh para poder probarlo.
async function refreshInbox(env, origen = "cron", soloK = null) {
  if (!env.DB) return { error: "sin binding DB" };
  const db = env.DB;
  await storeInit(db); await inboxInit(db); await seenInit(db);
  // Forzado a mano: solo el espacio de quien lo pide. El cron, todos.
  const rows = soloK ? await db.prepare("SELECT k, payload FROM store WHERE k = ?").bind(soloK).all() : await db.prepare("SELECT k, payload FROM store").all();
  const hoy = new Date().toISOString().slice(0, 10);
  const out = { cuentas: 0, nuevos: 0, errores: [] };
  for (const row of rows.results || []) {
    let bank;
    try { bank = JSON.parse(row.payload).bank || {}; } catch { continue; }
    const mio = { origen, cuentas: 0, nuevos: 0, errores: [], omitidas: [] };
    // Si hoy el banco ya dijo «límite agotado», el cron no insiste hasta mañana (UTC): cada
    // intento fallido también cuenta. Lo forzado a mano (/store/refresh) sí lo intenta.
    let previo = null;
    try { const pr = await db.prepare("SELECT at, result FROM inbox_log WHERE k = ?").bind(row.k).first(); if (pr) previo = { at: pr.at, ...JSON.parse(pr.result) }; } catch { /* sin registro */ }
    const limiteHoy = origen === "cron" && previo && new Date(previo.at).toISOString().slice(0, 10) === hoy
      && (previo.limite || (previo.errores || []).some((e) => /HTTP 429|HUB046/.test(e)));
    const conns = bank.connections || [];
    // 10 días basta con 3 pasadas al día; una ventana corta también pide menos páginas, y cada
    // página es otra consulta al banco.
    const desde = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
    const hasta = new Date().toISOString().slice(0, 10);
    for (const c of conns) {
      if (!c.sessionId) continue;
      // Solo las conexiones de este espacio: una copia no puede apuntar a la sesión de otra persona.
      if (!(await sesionDe(env, c.sessionId, { k: row.k, rol: String(row.k).startsWith("m-") ? "miembro" : "dueno" }))) { mio.omitidas.push(`${c.aspsp}: conexión de otra persona`); continue; }
      if (limiteHoy) { mio.omitidas.push(`${c.aspsp}: límite diario del banco alcanzado, se reanuda mañana`); mio.limite = true; continue; }
      if (origen === "cron") {
        const vis = await db.prepare("SELECT at FROM bank_seen WHERE session = ?").bind(c.sessionId).first();
        if (vis && Date.now() - vis.at < 4 * 3600000) { mio.omitidas.push(`${c.aspsp}: la app lo consultó hace poco`); continue; }
      }
      try {
        const sr = await ebFetch(env, `/sessions/${encodeURIComponent(c.sessionId)}`);
        if (!sr.ok) { mio.errores.push(`${c.aspsp}: sesión ${sr.status}`); continue; }
        const sess = await sr.json();
        const uids = (sess.accounts || []).map((a) => (typeof a === "string" ? a : (a && a.uid))).filter(Boolean)
          .filter((u) => !c.accountUid || u === c.accountUid);
        const huellas = huellasCuentas(sess);
        const budget = { left: 20 };
        for (const uid of uids) {
          mio.cuentas++;
          const txs = await ebAccountHistory(env, uid, desde, hasta, budget, {}, "");
          const stmts = [];
          for (const t of txs) {
            if (t.status !== "BOOK") continue;
            const m = mapEbTransaction(t, uid); m.accountUid = uid;
            if (huellas.has(uid)) m.cuenta = huellas.get(uid);
            // La clave primaria (k, bank_id) hace que reejecutar el cron no duplique nada.
            stmts.push(db.prepare("INSERT OR IGNORE INTO inbox (k, bank_id, mov, fetched_at) VALUES (?, ?, ?, ?)")
              .bind(row.k, String(m.bankId), JSON.stringify({ ...m, _origen: c.aspsp || "Banco" }), Date.now()));
          }
          // Nuevos de verdad: INSERT OR IGNORE no cuenta lo que ya estaba en la bandeja.
          if (stmts.length) { const rs = await db.batch(stmts); mio.nuevos += rs.reduce((n, r) => n + ((r.meta && r.meta.changes) || 0), 0); }
        }
        await db.prepare("INSERT OR REPLACE INTO bank_seen (session, at) VALUES (?, ?)").bind(c.sessionId, Date.now()).run();
      } catch (e) {
        const m = String((e && e.message) || e);
        if (/HTTP 429|HUB046/.test(m)) mio.limite = true;
        mio.errores.push(`${c.aspsp}: ${m.slice(0, 120)}`);
      }
    }
    if (!conns.length) mio.errores.push("no hay bancos conectados en la copia del servidor");
    await db.prepare("INSERT OR REPLACE INTO inbox_log (k, at, result) VALUES (?, ?, ?)").bind(row.k, Date.now(), JSON.stringify(mio)).run();
    out.cuentas += mio.cuentas; out.nuevos += mio.nuevos; out.errores.push(...mio.errores);
  }
  return out;
}

async function handleStore(request, env, url) {
  const cors = corsFor(request, env, "GET, PUT, DELETE, OPTIONS");
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  // /store/status sin token solo mientras el Worker no tiene contraseña: el asistente lo usa para
  // comprobar la instalación antes de ponerla. Solo devuelve booleanos y recuentos.
  const abiertoStatus = url.pathname === "/store/status" && !env.PROXY_TOKEN;
  const yo = abiertoStatus ? null : await quien(request, env);
  if (!abiertoStatus && !yo) return json({ error: env.PROXY_TOKEN ? "No autorizado" : "Este Worker aún no tiene contraseña (PROXY_TOKEN): no acepta peticiones hasta que se la pongas." }, 401);

  // Estado de la configuracion: que ve el Worker realmente. Sin esto, "no se guarda el binding"
  // es indistinguible de "el binding esta pero falla la base", y se depura a ciegas desde el
  // panel. Solo booleanos: no expone ningun secreto.
  if (url.pathname === "/store/status") {
    const out = {
      bindingDB: !!env.DB,
      tieneToken: !!env.PROXY_TOKEN,
      allowOrigin: env.ALLOW_ORIGIN || "(sin definir)",
      enableBanking: !!env.EB_APP_ID && !!env.EB_PRIVATE_KEY,
      proxyIA: !!env.UPSTREAM_KEY,
      ...(yo ? { rol: yo.rol } : {}),
    };
    if (env.DB) {
      try { await storeInit(env.DB); const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM store").first(); out.baseDatos = "responde"; out.filas = r ? r.n : 0; }
      catch (e) { out.baseDatos = "ERROR: " + ((e && e.message) || e); }
    } else {
      out.baseDatos = "sin binding";
    }
    return json(out);
  }

  if (!env.DB) return json({ error: "Falta el binding D1 llamado DB. Cloudflare → tu Worker → Settings → Bindings → D1 database. Comprueba con /store/status que el Worker lo ve." }, 503);

  const db = env.DB;
  await storeInit(db);
  const k = yo.k;

  // Historial: lista de versiones guardadas, o una versión concreta para recuperarla.
  if (url.pathname === "/store/history") {
    const want = url.searchParams.get("version");
    if (want) {
      const row = await db.prepare("SELECT payload, version, updated_at FROM store_history WHERE k = ? AND version = ?").bind(k, Number(want)).first();
      if (!row) return json({ error: "esa versión ya no está guardada" }, 404);
      return json({ payload: JSON.parse(row.payload), version: row.version, updatedAt: row.updated_at });
    }
    const rs = await db.prepare("SELECT version, updated_at, length(payload) AS bytes FROM store_history WHERE k = ? ORDER BY version DESC").bind(k).all();
    return json({ versions: (rs.results || []).map((r) => ({ version: r.version, updatedAt: r.updated_at, bytes: r.bytes })) });
  }

  // Lo que el cron ha ido capturando. La app lo ingiere y luego lo vacía.
  if (url.pathname === "/store/inbox") {
    await inboxInit(db);
    if (request.method === "GET") {
      const rs = await db.prepare("SELECT mov, fetched_at FROM inbox WHERE k = ? ORDER BY fetched_at").bind(k).all();
      const movements = (rs.results || []).map((r) => { try { return JSON.parse(r.mov); } catch { return null; } }).filter(Boolean);
      return json({ movements, count: movements.length });
    }
    if (request.method === "PUT") {
      // Vaciar: la app ya los tiene. Se borra solo lo que había al leer, por si el cron ha
      // metido algo nuevo entre medias.
      const body = await request.json().catch(() => ({}));
      const ids = Array.isArray(body.bankIds) ? body.bankIds.slice(0, 5000) : null;
      if (ids && ids.length) {
        // D1 admite unos 100 parámetros por consulta: con más, el borrado fallaba y la bandeja
        // crecía para siempre. Se borra por lotes.
        const lotes = [];
        for (let i = 0; i < ids.length; i += 90) {
          const lote = ids.slice(i, i + 90).map(String);
          lotes.push(db.prepare(`DELETE FROM inbox WHERE k = ? AND bank_id IN (${lote.map(() => "?").join(",")})`).bind(k, ...lote));
        }
        await db.batch(lotes);
      } else if (!ids) {
        await db.prepare("DELETE FROM inbox WHERE k = ?").bind(k).run();
      }
      return json({ ok: true });
    }
    return json({ error: "método no permitido" }, 405);
  }

  // Forzar una captura ahora, para probar sin esperar al cron.
  if (url.pathname === "/store/refresh") return json(await refreshInbox(env, "manual", k));

  // Cómo fue la última captura (del cron o forzada). La app lo enseña en Ajustes → Banco.
  if (url.pathname === "/store/cron") {
    await inboxInit(db);
    const row = await db.prepare("SELECT at, result FROM inbox_log WHERE k = ?").bind(k).first();
    if (!row) return json({ at: null });
    let r = {}; try { r = JSON.parse(row.result); } catch { /* noop */ }
    return json({ at: row.at, ...r });
  }

  // Borrar todo lo tuyo de este servidor: la copia, su historial, la bandeja y su registro.
  // Lo pide «Borrar todo» de la app; sin esto, borrar en la app dejaba aquí tus datos.
  if (request.method === "DELETE" && url.pathname === "/store") {
    await inboxInit(db); await seenInit(db); await preciosInit(db);
    await db.batch([
      db.prepare("DELETE FROM precios_seguir WHERE k = ?").bind(k),
      db.prepare("DELETE FROM store WHERE k = ?").bind(k),
      db.prepare("DELETE FROM store_history WHERE k = ?").bind(k),
      db.prepare("DELETE FROM inbox WHERE k = ?").bind(k),
      db.prepare("DELETE FROM inbox_log WHERE k = ?").bind(k),
    ]);
    return json({ ok: true, borrado: true });
  }

  if (request.method === "GET") {
    const row = await db.prepare("SELECT payload, version, updated_at FROM store WHERE k = ?").bind(k).first();
    if (!row) return json({ empty: true, version: 0 });
    return json({ payload: JSON.parse(row.payload), version: row.version, updatedAt: row.updated_at });
  }

  if (request.method === "PUT") {
    const raw = await request.text();
    const bytes = new TextEncoder().encode(raw).length;
    if (bytes > STORE_MAX_BYTES) return json({ error: `la copia pesa ${Math.round(bytes / 1024)} KB y el máximo es ${Math.round(STORE_MAX_BYTES / 1024)} KB` }, 413);
    let body;
    try { body = JSON.parse(raw); } catch { return json({ error: "cuerpo no es JSON válido" }, 400); }
    if (!body || typeof body.payload !== "object" || body.payload === null) return json({ error: "falta payload" }, 400);

    const cur = await db.prepare("SELECT version, updated_at FROM store WHERE k = ?").bind(k).first();
    const curVersion = cur ? cur.version : 0;
    // Rechazo de escritura obsoleta. Es la pieza que impide que un dispositivo con datos
    // viejos pise lo que otro acaba de guardar: exactamente lo que nos pasó con Drive.
    // El cliente recibe 409 con la versión real y decide (ya tiene pantalla de conflicto).
    if (Number(body.baseVersion) !== curVersion) {
      return json({ error: "conflicto", conflict: true, version: curVersion, updatedAt: cur ? cur.updated_at : null }, 409);
    }
    const next = curVersion + 1, now = Date.now();
    const payloadStr = JSON.stringify(body.payload);
    await db.batch([
      db.prepare("INSERT INTO store (k, payload, version, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET payload = excluded.payload, version = excluded.version, updated_at = excluded.updated_at").bind(k, payloadStr, next, now),
      db.prepare("INSERT OR REPLACE INTO store_history (k, version, payload, updated_at) VALUES (?, ?, ?, ?)").bind(k, next, payloadStr, now),
      // Poda. Con guardados cada pocos segundos, «las 10 últimas» eran minutos de uso: de un
      // error de ayer no quedaba nada. Se conservan las 10 últimas y la última de cada día
      // de los últimos 30 días; el resto se borra.
      db.prepare(`DELETE FROM store_history WHERE k = ?1 AND version <= ?2 AND version NOT IN (
        SELECT MAX(version) FROM store_history WHERE k = ?1 AND updated_at >= ?3 GROUP BY updated_at / 86400000)`)
        .bind(k, next - STORE_HISTORY, now - STORE_HISTORY_DAYS * 86400000),
    ]);
    return json({ ok: true, version: next, updatedAt: now });
  }

  return json({ error: "método no permitido" }, 405);
}

/* ---------- Proxy de IA (rutas normales) ---------- */
const AI_MAX_TOKENS = 8000;
/* Saldo de OpenRouter de la clave del servidor (UPSTREAM_KEY). La clave no sale nunca del
   servidor, así que la app no podía enseñar cuánto te queda si usas la IA a través de él.
   Solo para el dueño: es su dinero. */
async function handleIaSaldo(request, env) {
  const cors = corsFor(request, env, "GET, OPTIONS");
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "GET") return json({ error: "Solo GET" }, 405);
  const yo = await quien(request, env);
  if (!yo) return json({ error: "No autorizado" }, 401);
  if (yo.rol !== "dueno") return json({ error: "Solo quien instaló el servidor ve su saldo." }, 403);
  if (!env.UPSTREAM_KEY) return json({ error: "El servidor no tiene clave de IA (secreto UPSTREAM_KEY)." }, 503);
  const base = (env.UPSTREAM_BASE || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  if (!/openrouter\.ai/.test(base)) return json({ error: "El saldo solo se puede leer con OpenRouter." }, 400);
  const h = { Authorization: "Bearer " + env.UPSTREAM_KEY };
  const n = (x) => (typeof x === "number" && isFinite(x) ? x : null);
  const out = {};
  try {
    const r = await fetch(base + "/credits", { headers: h });
    if (r.ok) { const d = (await r.json())?.data || {}; if (n(d.total_credits) != null && n(d.total_usage) != null) { out.saldo = d.total_credits - d.total_usage; out.comprado = d.total_credits; } }
  } catch { /* sin permiso para el saldo: queda el gasto de la clave */ }
  try {
    const r = await fetch(base + "/key", { headers: h });
    if (r.ok) { const d = (await r.json())?.data || {}; Object.assign(out, { usado: n(d.usage), hoy: n(d.usage_daily), semana: n(d.usage_weekly), mes: n(d.usage_monthly), limite: n(d.limit), restante: n(d.limit_remaining) }); }
    else if (out.saldo == null) return json({ error: r.status === 401 ? "OpenRouter no acepta la clave del servidor." : `OpenRouter respondió ${r.status}.` }, 502);
  } catch (e) { if (out.saldo == null) return json({ error: "No se pudo contactar con OpenRouter: " + (e && e.message ? e.message : e) }, 502); }
  return json(out);
}

async function handleAI(request, env) {
  const list = allowedOrigins(env);
  const origin = (request.headers.get("Origin") || "").replace(/\/+$/, "");
  const okOrigin = list.includes(origin);
  const cors = { ...corsFor(request, env, "POST, OPTIONS"), "Access-Control-Max-Age": "86400" };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return new Response("Solo POST", { status: 405, headers: cors });
  if (list.length && origin && !okOrigin) return new Response("Origen no permitido", { status: 403, headers: cors });
  // La IA del servidor gasta el crédito del dueño: para él y para quien él deje, con su tope.
  const yo = await quien(request, env);
  if (!yo) return new Response("No autorizado", { status: 401, headers: cors });
  let socio = null;
  if (yo.rol === "miembro") {
    const m = env.DB && await env.DB.prepare("SELECT ia, ia_tope FROM miembros WHERE id = ?").bind(yo.id).first();
    if (!m || !m.ia) return new Response(JSON.stringify({ error: { message: "Quien te invitó no te ha dejado usar su IA. Puedes poner tu propia clave en Ajustes → IA." } }), { status: 403, headers: { ...cors, "Content-Type": "application/json" } });
    await iaUsoInit(env.DB);
    const u = await env.DB.prepare("SELECT n FROM ia_uso WHERE k = ? AND mes = ?").bind(yo.k, mesActual()).first();
    const tope = m.ia_tope || 300;
    if (u && u.n >= tope) return new Response(JSON.stringify({ error: { message: `Has usado las ${tope} consultas de IA de este mes que te deja quien te invitó. Se renuevan el día 1.` } }), { status: 429, headers: { ...cors, "Content-Type": "application/json" } });
    socio = yo;
  }
  if (!env.UPSTREAM_KEY) return new Response(JSON.stringify({ error: { message: "El servidor no tiene clave de IA (secreto UPSTREAM_KEY)." } }), { status: 503, headers: { ...cors, "Content-Type": "application/json" } });
  const base = (env.UPSTREAM_BASE || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const path = new URL(request.url).pathname.replace(/^\/v1(?=\/)/, "");
  // Solo lo que usa la app, y con tope de respuesta: con el token se podía llamar a cualquier
  // ruta del proveedor y pedir respuestas enormes a cuenta de tu crédito.
  if (path !== "/chat/completions") return new Response(JSON.stringify({ error: { message: "Ruta no permitida" } }), { status: 404, headers: { ...cors, "Content-Type": "application/json" } });
  let peticion;
  try { peticion = JSON.parse(await request.text()); } catch { return new Response(JSON.stringify({ error: { message: "JSON no válido" } }), { status: 400, headers: { ...cors, "Content-Type": "application/json" } }); }
  for (const campo of ["max_tokens", "max_completion_tokens"]) if (typeof peticion[campo] !== "number" || peticion[campo] > AI_MAX_TOKENS) peticion[campo] = AI_MAX_TOKENS;
  // OpenRouter devuelve el coste de cada respuesta si se le pide: así se puede enseñar el gasto.
  if (/openrouter\.ai/.test(base)) peticion.usage = { ...(peticion.usage || {}), include: true };
  // A una invitada, el modelo lo elige el dueño (IA_MODELO_CASA o el suyo propio): paga él.
  if (socio) {
    const modelo = await modeloCasa(env);
    const auto = await modeloAutoCasa(env);
    if (modelo && !(auto && peticion.model === auto)) peticion.model = modelo;
  }
  delete peticion.max_completion_tokens;
  let upstream;
  try {
    upstream = await fetch(base + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + (env.UPSTREAM_KEY || "") },
      body: JSON.stringify(peticion),
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: { message: "El proxy no pudo contactar con el proveedor: " + e.message } }), { status: 502, headers: { ...cors, "Content-Type": "application/json" } });
  }
  const body = await upstream.text();
  // Lo que gasta cada uno, para enseñárselo al dueño (y para el tope de las invitadas).
  if (env.DB && upstream.ok) {
    try {
      let coste = 0;
      try { const c = JSON.parse(body)?.usage?.cost; if (typeof c === "number" && isFinite(c)) coste = c; } catch { /* respuesta sin uso */ }
      await iaUsoInit(env.DB);
      await env.DB.prepare("INSERT INTO ia_uso (k, mes, n, coste) VALUES (?, ?, 1, ?) ON CONFLICT(k, mes) DO UPDATE SET n = n + 1, coste = coste + excluded.coste").bind((socio || yo).k, mesActual(), coste).run();
    } catch { /* contar no debe romper la respuesta */ }
  }
  return new Response(body, { status: upstream.status, headers: { ...cors, "Content-Type": upstream.headers.get("Content-Type") || "application/json" } });
}

/* ============================================================
   INVERSIONES: precios diarios de acciones y fondos
   ============================================================
   Solo datos públicos (cotizaciones de cierre y valores liquidativos), de Yahoo Finance y, para
   los planes de pensiones, también de quefondos.com. Solo ven qué productos pide este Worker,
   desde una dirección de Cloudflare: nunca quién eres ni cuánto tienes. Las participaciones viven en la app, no aquí.
   Las tablas son de precios (comunes) y de qué símbolos sigue cada clave. */
const YAHOO_CABECERAS = { "User-Agent": "Mozilla/5.0 (compatible; MisFinanzas/1.0)", "Accept": "application/json" };
const PRECIOS_MAX_POR_PASADA = 30; // margen bajo el límite de peticiones salientes por ejecución

async function preciosInit(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS precios (simbolo TEXT NOT NULL, fecha TEXT NOT NULL, cierre REAL NOT NULL, PRIMARY KEY (simbolo, fecha))").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS precios_meta (simbolo TEXT PRIMARY KEY, divisa TEXT, nombre TEXT, actualizado INTEGER, error TEXT)").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS precios_seguir (k TEXT NOT NULL, simbolo TEXT NOT NULL, PRIMARY KEY (k, simbolo))").run();
  // Columnas añadidas después (tipo de instrumento y hora del último precio): si ya existen, el
  // ALTER falla y no pasa nada.
  for (const col of ["tipo TEXT", "mercado INTEGER"]) { try { await db.prepare(`ALTER TABLE precios_meta ADD COLUMN ${col}`).run(); } catch { /* ya está */ } }
  // Planes de pensiones: su código DGS en quefondos (segunda fuente, ver más abajo).
  await db.prepare("CREATE TABLE IF NOT EXISTS precios_qf (simbolo TEXT PRIMARY KEY, dgs TEXT, error TEXT, actualizado INTEGER)").run();
}

// Cierres diarios de un símbolo. range: "5d" para el día a día, "2y" al empezar a seguirlo.
async function yahooSerie(simbolo, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(simbolo)}?range=${range}&interval=1d&includePrePost=false`;
  const r = await fetch(url, { headers: YAHOO_CABECERAS });
  if (!r.ok) throw new Error(`Yahoo respondió ${r.status}`);
  const d = await r.json();
  const res = d && d.chart && d.chart.result && d.chart.result[0];
  if (!res) throw new Error((d && d.chart && d.chart.error && d.chart.error.description) || "símbolo no encontrado");
  const meta = res.meta || {};
  const ts = res.timestamp || [];
  const cierres = (res.indicators && res.indicators.quote && res.indicators.quote[0] && res.indicators.quote[0].close) || [];
  const off = (meta.gmtoffset || 0) * 1000;
  const puntos = [];
  for (let i = 0; i < ts.length; i++) {
    const c = cierres[i];
    if (typeof c !== "number" || !isFinite(c) || c <= 0) continue;
    puntos.push([new Date(ts[i] * 1000 + off).toISOString().slice(0, 10), c]);
  }
  // El último precio de la cabecera es el más reciente (durante la sesión, el de ahora mismo con
  // el retraso de Yahoo): sustituye o completa el del día. Algunos fondos solo traen este.
  if (typeof meta.regularMarketPrice === "number" && meta.regularMarketPrice > 0 && meta.regularMarketTime) {
    const f = new Date(meta.regularMarketTime * 1000 + off).toISOString().slice(0, 10);
    const ult = puntos[puntos.length - 1];
    if (!ult || f > ult[0]) puntos.push([f, meta.regularMarketPrice]);
    else if (f === ult[0]) ult[1] = meta.regularMarketPrice;
  }
  return { puntos, divisa: meta.currency || null, nombre: meta.longName || meta.shortName || null, tipo: meta.instrumentType || null, mercado: meta.regularMarketTime ? meta.regularMarketTime * 1000 : null };
}

async function guardarSerie(db, simbolo, serie) {
  const stmts = serie.puntos.map(([f, c]) => db.prepare("INSERT OR REPLACE INTO precios (simbolo, fecha, cierre) VALUES (?, ?, ?)").bind(simbolo, f, c));
  stmts.push(db.prepare("INSERT OR REPLACE INTO precios_meta (simbolo, divisa, nombre, actualizado, error, tipo, mercado) VALUES (?, ?, ?, ?, NULL, ?, ?)").bind(simbolo, serie.divisa, serie.nombre, Date.now(), serie.tipo, serie.mercado));
  for (let i = 0; i < stmts.length; i += 90) await db.batch(stmts.slice(i, i + 90));
}

async function actualizarSimbolo(db, simbolo, range) {
  try {
    const serie = await yahooSerie(simbolo, range);
    await guardarSerie(db, simbolo, serie);
    return { simbolo, ok: true, puntos: serie.puntos.length, divisa: serie.divisa };
  } catch (e) {
    const msg = String((e && e.message) || e).slice(0, 200);
    await db.prepare("INSERT INTO precios_meta (simbolo, error, actualizado) VALUES (?, ?, ?) ON CONFLICT(simbolo) DO UPDATE SET error = excluded.error").bind(simbolo, msg, Date.now()).run();
    return { simbolo, ok: false, error: msg };
  }
}

// Divisas de lo que se sigue que no sean euros: se sigue también su cambio (EURUSD=X…).
function simbolosDivisa(divisas) {
  return [...new Set(divisas.filter((d) => d && d !== "EUR" && /^[A-Z]{3}$/.test(d)).map((d) => `EUR${d}=X`))];
}

// Pasada del cron: últimos días de lo que se sigue, lo más antiguo primero. La de cada media hora
// (intradia) solo toca lo que cotiza durante el día (acciones, ETF y divisas): un fondo publica un
// único valor liquidativo diario y pedirlo cada media hora no aporta nada.
async function refreshPrecios(env, { intradia = false } = {}) {
  if (!env.DB) return;
  const db = env.DB;
  await preciosInit(db);
  const rs = await db.prepare("SELECT DISTINCT s.simbolo, m.actualizado, m.divisa, m.tipo, m.nombre FROM precios_seguir s LEFT JOIN precios_meta m ON m.simbolo = s.simbolo").all();
  const filas = (rs.results || []).filter((f) => !intradia || f.tipo !== "MUTUALFUND");
  const divisas = simbolosDivisa(filas.map((f) => f.divisa));
  const todos = [...filas.map((f) => ({ simbolo: f.simbolo, actualizado: f.actualizado || 0 })), ...divisas.map((s) => ({ simbolo: s, actualizado: 0 }))];
  todos.sort((a, b) => a.actualizado - b.actualizado);
  const planes = intradia ? [] : filas.filter((f) => esPlanDePensiones(f.nombre, f.tipo));
  const reserva = Math.min(QF_MAX_PETICIONES, planes.length * 4);
  for (const f of todos.slice(0, PRECIOS_MAX_POR_PASADA - reserva)) await actualizarSimbolo(db, f.simbolo, "5d");
  if (planes.length) await completarConQuefondos(db, planes, reserva);
}

/* ---------- Planes de pensiones: segunda fuente ----------
   Yahoo tiene el valor liquidativo de los planes españoles (los datos de Morningstar), pero a
   veces con varios días de retraso. quefondos.com (VDOS) y Finect publican el último valor de
   cada plan en su ficha pública, por su código DGS (N1234), y suelen ir uno o dos días por
   delante. Después de Yahoo, para cada plan se busca su código (una vez, por el nombre: en el
   listado de planes de Finect y, si no sale, en el buscador de quefondos) y se leen las dos
   fichas: cada una añade su día si es más reciente que el último. Nunca pisa un precio de Yahoo y descarta valores que no cuadran con el último
   (más de un 15 % de diferencia: sería un error al leer la página). Solo se envía el nombre
   público del plan: nada tuyo. */
const QF_BASE = "https://www.quefondos.com";
const QF_MAX_PETICIONES = 10;
const QF_SIN_RESULTADO = "sin resultado claro en quefondos";
const QF_DESDE = Date.parse("2026-12-22T19:00:00Z"); // lo anotado antes, con la versión anterior, se vuelve a probar
const QF_CABECERAS = { "User-Agent": "Mozilla/5.0 (compatible; MisFinanzas/1.0)", "Accept": "text/html" };
const esPlanDePensiones = (nombre, tipo) => tipo === "MUTUALFUND" && /\bP\.?P\.?$/i.test(String(nombre || "").trim());
const sinPP = (nombre) => String(nombre || "").trim().replace(/[\s,]*\bP\.?P\.?$/i, "");
const textoPlano = (html) => String(html || "").replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");

// Del resultado de buscar por nombre: el código del plan que se llama igual (o el único que sale).
function quefondosCodigo(html, nombre) {
  const objetivo = palabras(sinPP(nombre)).join(" ");
  const cands = new Map();
  for (const m of String(html || "").matchAll(/ficha[^"']*\?isin=(N\d{3,6})["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const n = palabras(sinPP(textoPlano(m[2]))).join(" ");
    if (n && !cands.has(m[1])) cands.set(m[1], n);
  }
  for (const [codigo, n] of cands) if (n === objetivo) return codigo;
  return cands.size === 1 ? [...cands.keys()][0] : null;
}
// De la ficha: «Valor liquidativo: 16,537514 EUR … Fecha: 16/12/2026».
function quefondosUltimo(html) {
  const m = textoPlano(html).match(/Valor liquidativo:\s*([\d.]+,\d+)\s*EUR[^]{0,200}?Fecha:\s*(\d{2})\/(\d{2})\/(\d{4})/);
  if (!m) return null;
  const valor = Number(m[1].replace(/\./g, "").replace(",", "."));
  return valor > 0 ? { fecha: `${m[4]}-${m[3]}-${m[2]}`, valor } : null;
}
// De la ficha de Finect (datos de Morningstar): el último valor del plan de la página. Se toma
// el primer «lastQuote» (los siguientes son de planes parecidos) y solo si coincide con el que
// enseña la cabecera («17,11 € · Datos a 17/12/2026»).
function finectUltimo(html) {
  const t = String(html || "");
  const q = t.match(/\\?"lastQuote\\?":\{\\?"datetime\\?":\\?"(\d{4}-\d{2}-\d{2})T[^"\\]*\\?",\\?"price\\?":([\d.]+)/);
  const c = t.match(/>(\d+(?:\.\d{3})*,\d{2})<\/span><span>€<\/span>[\s\S]{0,300}?Datos a <time dateTime="(\d{4}-\d{2}-\d{2})/);
  if (!q || !c) return null;
  const valor = Number(q[2]);
  const cabecera = Number(c[1].replace(/\./g, "").replace(",", "."));
  if (!(valor > 0) || q[1] !== c[2] || Math.abs(valor - cabecera) > 0.006) return null;
  return { fecha: q[1], valor };
}
// Del listado de planes de Finect (su sitemap): el código del plan cuyo enlace se llama igual
// («/planes-pensiones/N1767-Cabk_rv_internacional_pp» ↔ «CABK RV Internacional PP»).
function finectCodigo(xml, nombre) {
  const objetivo = palabras(sinPP(nombre)).join(" ");
  const hallados = new Set();
  for (const m of String(xml || "").matchAll(/planes-pensiones\/(N\d{3,6})-([A-Za-z0-9_]+)/g)) {
    if (palabras(sinPP(m[2].replace(/_/g, " "))).join(" ") === objetivo) hallados.add(m[1]);
  }
  return hallados.size === 1 ? [...hallados][0] : null;
}
async function finectPagina(ruta) {
  const r = await fetch("https://www.finect.com" + ruta, { headers: QF_CABECERAS });
  if (!r.ok) throw new Error(`Finect respondió ${r.status}`);
  return r.text();
}
async function qfPagina(ruta) {
  const r = await fetch(QF_BASE + ruta, { headers: QF_CABECERAS });
  if (!r.ok) throw new Error(`quefondos respondió ${r.status}`);
  return r.text();
}
async function completarConQuefondos(db, planes, presupuesto = QF_MAX_PETICIONES) {
  let usadas = 0;
  for (const f of planes) {
    if (usadas >= presupuesto) break;
    try {
      let fila = await db.prepare("SELECT dgs, error, actualizado FROM precios_qf WHERE simbolo = ?").bind(f.simbolo).first();
      // Sin código: se busca. Si la búsqueda no da un resultado claro, se vuelve a probar a la
      // semana; si falló la conexión, en la siguiente pasada.
      const espera = fila && fila.error === QF_SIN_RESULTADO && (fila.actualizado || 0) > QF_DESDE ? 7 * 86400000 : 0;
      if (!fila || (!fila.dgs && Date.now() - (fila.actualizado || 0) > espera)) {
        usadas++;
        const q = sinPP(f.nombre).normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        let dgs = null, error = null;
        // Primero en el listado de planes de Finect; si no sale, en el buscador de quefondos (que
        // a algunos servidores les devuelve otra página).
        try { dgs = finectCodigo(await finectPagina("/v4/bff/sitemap/plans.xml"), f.nombre); }
        catch (e) { error = `buscando el código en Finect: ${String((e && e.message) || e)}`.slice(0, 200); }
        if (!dgs && usadas < presupuesto) {
          usadas++;
          try {
            const html = await qfPagina(`/es/planes/buscador/resumen.html?nfondoSpell=${encodeURIComponent(q)}`);
            // Sin ningún plan en la página no es una búsqueda sin resultado claro: es otra página
            // (un bloqueo, un aviso…). Se reintenta pronto.
            if (!/\?isin=N\d{3,6}/i.test(html)) throw new Error("la página de búsqueda no trae planes");
            dgs = quefondosCodigo(html, f.nombre);
            if (!dgs && !error) error = QF_SIN_RESULTADO;
          } catch (e) { error = [error, `buscando el código en quefondos: ${String((e && e.message) || e)}`].filter(Boolean).join(" · ").slice(0, 200); }
        }
        if (dgs) error = null;
        await db.prepare("INSERT OR REPLACE INTO precios_qf (simbolo, dgs, error, actualizado) VALUES (?, ?, ?, ?)").bind(f.simbolo, dgs, error, Date.now()).run();
        fila = { dgs };
      }
      if (!fila.dgs) continue;
      // Las dos fichas (quefondos y Finect): cada una añade su día si es más reciente.
      const errores = [];
      const fuentes = [
        ["Finect", () => finectPagina(`/planes-pensiones/${encodeURIComponent(fila.dgs)}-plan`), finectUltimo],
        ["quefondos", () => qfPagina(`/es/planes/ficha/index.html?isin=${encodeURIComponent(fila.dgs)}`), quefondosUltimo],
      ];
      let leidas = 0;
      // Lo último que había antes de mirar (normalmente, de Yahoo): cada fuente añade su día si es
      // posterior, así entran los dos (el de quefondos y, uno más tarde, el de Finect).
      const ultimo = await db.prepare("SELECT fecha, cierre FROM precios WHERE simbolo = ? ORDER BY fecha DESC LIMIT 1").bind(f.simbolo).first();
      for (const [nombre, pedir, leer] of fuentes) {
        if (usadas >= presupuesto) break;
        usadas++;
        try {
          const ult = leer(await pedir());
          if (!ult) throw new Error("no se ha podido leer el valor liquidativo");
          if (ultimo && ult.fecha <= ultimo.fecha) { leidas++; continue; }
          if (ultimo && Math.abs(ult.valor / ultimo.cierre - 1) > 0.15) throw new Error(`valor que no cuadra (${ult.valor} frente a ${ultimo.cierre})`);
          await db.prepare("INSERT OR IGNORE INTO precios (simbolo, fecha, cierre) VALUES (?, ?, ?)").bind(f.simbolo, ult.fecha, ult.valor).run();
          leidas++;
        } catch (e) { errores.push(`${nombre}: ${String((e && e.message) || e)}`); }
      }
      // Con que una de las dos se lea, no hay nada que avisar.
      await db.prepare("UPDATE precios_qf SET error = ?, actualizado = ? WHERE simbolo = ?").bind(leidas || !errores.length ? null : errores.join(" · ").slice(0, 200), Date.now(), f.simbolo).run();
    } catch (e) {
      await db.prepare("UPDATE precios_qf SET error = ?, actualizado = ? WHERE simbolo = ?").bind(String((e && e.message) || e).slice(0, 200), Date.now(), f.simbolo).run().catch(() => {});
    }
  }
}

async function yahooBuscar(q) {
  const r = await fetch(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=10&newsCount=0&listsCount=0`, { headers: YAHOO_CABECERAS });
  if (!r.ok) return [];
  const d = await r.json().catch(() => ({}));
  return (d.quotes || []).filter((x) => x.symbol).map((x) => ({ simbolo: x.symbol, nombre: x.longname || x.shortname || x.symbol, tipo: x.quoteType || null, bolsa: x.exchDisp || x.exchange || null }));
}
async function puntosRecientes(simbolo) {
  try { const s = await yahooSerie(simbolo, "1mo"); return s.puntos.length; } catch { return 0; }
}
const palabras = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
function parecido(nombre, candidato) {
  const a = palabras(nombre), b = palabras(candidato);
  let n = 0;
  for (const x of b) if (a.some((y) => y === x || (x.length >= 3 && y.length >= 3 && (y.startsWith(x) || x.startsWith(y))))) n++;
  const tiene = (l, w) => l.some((x) => w.includes(x));
  // Contradicciones de clase: penalizan más que lo que suma una palabra.
  if (tiene(b, ["hdg", "hedged", "h"]) && !tiene(a, ["hdg", "hedged", "cubierto", "h"])) n -= 2;
  if (tiene(b, ["inc", "dist"]) !== tiene(a, ["inc", "dist"])) n -= 2;
  return n;
}
async function resolverCotizacion({ isin, nombre, tipo, ticker = "", bolsa = "" }) {
  const vistos = new Map();
  const anotar = (lista) => { for (const c of lista) if (!vistos.has(c.simbolo)) vistos.set(c.simbolo, c); };
  const elegir = async (cands) => {
    for (const c of cands) if (c.puntos == null) c.puntos = await puntosRecientes(c.simbolo);
    const buenos = cands.filter((c) => c.puntos >= 10);
    buenos.sort((x, y) => (y.puntaje ?? 0) - (x.puntaje ?? 0) || (y.tipo === tipo) - (x.tipo === tipo) || y.puntos - x.puntos);
    return buenos[0] || null;
  };
  if (isin) {
    const porIsin = await yahooBuscar(isin);
    anotar(porIsin);
    const r = await elegir(porIsin.slice(0, 5));
    if (r) return { simbolo: r.simbolo, nombre: r.nombre, via: "isin", puntos: r.puntos };
  }
  // Con el ticker que se ve en el bróker (VRT, SOI…): sus cotizaciones (VRT, SOI.PA…), y entre
  // ellas la que más se parece al nombre (SOI en París es Soitec; en Nueva York, otra empresa).
  if (ticker) {
    const t = ticker.split(".")[0];
    const porTicker = (await yahooBuscar(ticker)).filter((c) => (c.simbolo === t || c.simbolo.startsWith(t + ".")) && (c.tipo === "EQUITY" || c.tipo === "ETF"));
    anotar(porTicker);
    // La bolsa que muestra el bróker (Euronext Amsterdam, Nasdaq…) desempata entre cotizaciones
    // de la misma empresa (ASML en Ámsterdam o en Nasdaq).
    const pb = palabras(bolsa).filter((x) => !["euronext", "stock", "exchange", "the", "de", "bolsa"].includes(x));
    for (const c of porTicker) c.puntaje = (nombre ? parecido(nombre, c.nombre) : 0) + (pb.length && palabras(c.bolsa).some((x) => pb.includes(x)) ? 3 : 0);
    const r = await elegir(porTicker.filter((c) => !nombre || c.puntaje >= 1).slice(0, 4));
    if (r) return { simbolo: r.simbolo, nombre: r.nombre, via: "ticker", puntos: r.puntos };
  }
  if (nombre) {
    const w = nombre.split(/\s+/);
    for (const q of [nombre, w.slice(0, 4).join(" "), w.slice(0, 3).join(" ")]) {
      if (!q || q.split(" ").length < 2) continue;
      anotar(await yahooBuscar(q));
      if (vistos.size >= 6) break;
    }
    const cands = [...vistos.values()].filter((c) => c.tipo === tipo || c.tipo === "ETF");
    for (const c of cands) c.puntaje = parecido(nombre, c.nombre);
    cands.sort((x, y) => y.puntaje - x.puntaje);
    const minimo = Math.max(2, Math.ceil(palabras(nombre).length / 2));
    const r = await elegir(cands.filter((c) => c.puntaje >= minimo).slice(0, 4));
    if (r) return { simbolo: r.simbolo, nombre: r.nombre, via: "nombre", puntos: r.puntos };
  }
  return { simbolo: null };
}

/* Personas de casa. Solo el dueño invita, ve la lista y quita. Al invitar se crea una contraseña
   aleatoria que se devuelve UNA vez (aquí solo se guarda su hash). Quitar a alguien borra todo lo
   suyo de este servidor: copia, historial, bandeja, registro y precios que seguía. */
async function handleMiembros(request, env, url) {
  const cors = corsFor(request, env, "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const yo = await quien(request, env);
  if (!yo) return json({ error: "No autorizado" }, 401);
  if (!env.DB) return json({ error: "Falta el binding D1 llamado DB." }, 503);
  const db = env.DB;
  await miembrosInit(db);
  // La invitación es de un solo uso: al abrirla, el dispositivo de la invitada cambia su
  // contraseña por una nueva que solo conoce ella. El enlace que circuló (WhatsApp, correo)
  // deja de valer, y quien invitó tampoco puede entrar en su espacio.
  if (url.pathname === "/miembros/renovar" && request.method === "POST") {
    if (yo.rol !== "miembro") return json({ error: "Solo para personas invitadas." }, 400);
    if (yo.disp) return json({ error: "Hace falta la contraseña de la invitación." }, 403);
    const token = b64urlBuf(crypto.getRandomValues(new Uint8Array(32)));
    await db.prepare("UPDATE miembros SET token_hash = ?, usado = ? WHERE id = ?").bind(await hashToken(token), Date.now(), yo.id).run();
    return json({ token });
  }
  // Lo suyo: si le han dejado la IA de casa, con qué tope y cuánto lleva (para activarla sola).
  if (url.pathname === "/miembros/yo" && request.method === "GET") {
    if (yo.rol !== "miembro") return json({ rol: "dueno" });
    const m = await db.prepare("SELECT nombre, ia, ia_tope FROM miembros WHERE id = ?").bind(yo.id).first();
    await iaUsoInit(db);
    const u = await db.prepare("SELECT n, coste FROM ia_uso WHERE k = ? AND mes = ?").bind(yo.k, mesActual()).first();
    return json({ rol: "miembro", nombre: m?.nombre || "", ia: !!m?.ia, iaTope: m?.ia_tope || 300, iaUso: u || { n: 0, coste: 0 }, iaServidor: !!env.UPSTREAM_KEY, iaModelo: await modeloCasa(env), iaModeloAuto: (await modeloAutoCasa(env)) || "" });
  }
  if (yo.rol !== "dueno") return json({ error: "Solo quien instaló el servidor puede gestionar las personas." }, 403);
  // El dueño dice qué modelo usa él, para que las personas de casa usen el mismo.
  if (url.pathname === "/miembros/ia-modelo" && request.method === "PUT") {
    const body = await request.json().catch(() => ({}));
    const modelo = String(body.modelo || "").trim();
    if (!modelo) await db.prepare("DELETE FROM casa_ajustes WHERE clave = 'ia_modelo'").run();
    else if (!MODELO_VALIDO.test(modelo)) return json({ error: "Modelo no válido." }, 400);
    else await db.prepare("INSERT INTO casa_ajustes (clave, valor) VALUES ('ia_modelo', ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor").bind(modelo).run();
    // El económico, solo si viene (las apps de antes no lo mandan): "" lo quita.
    if (typeof body.modeloAuto === "string") {
      const auto = body.modeloAuto.trim();
      if (!auto) await db.prepare("DELETE FROM casa_ajustes WHERE clave = 'ia_modelo_auto'").run();
      else if (!MODELO_VALIDO.test(auto)) return json({ error: "Modelo no válido." }, 400);
      else await db.prepare("INSERT INTO casa_ajustes (clave, valor) VALUES ('ia_modelo_auto', ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor").bind(auto).run();
    }
    return json({ ok: true, iaModelo: await modeloCasa(env), iaModeloAuto: (await modeloAutoCasa(env)) || "" });
  }
  if (request.method === "GET") {
    const rs = await db.prepare("SELECT id, nombre, creado, usado, ia, ia_tope FROM miembros ORDER BY creado").all();
    await iaUsoInit(db);
    const uso = await db.prepare("SELECT k, n, coste FROM ia_uso WHERE mes = ?").bind(mesActual()).all();
    const usoDe = Object.fromEntries((uso.results || []).map((u) => [u.k, u]));
    return json({ iaServidor: !!env.UPSTREAM_KEY, iaModelo: await modeloCasa(env), usoDueno: usoDe[yo.k] || null, miembros: (rs.results || []).map((x) => ({ id: x.id, nombre: x.nombre, creado: x.creado, usado: x.usado, caducada: x.usado == null && Date.now() - x.creado > INVITACION_MS, ia: !!x.ia, iaTope: x.ia_tope || 300, iaUso: usoDe["m-" + x.id] || { n: 0, coste: 0 } })) });
  }
  if (request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const nombre = String(body.nombre || "").trim().slice(0, 40);
    if (!nombre) return json({ error: "Falta el nombre." }, 400);
    const n = await db.prepare("SELECT COUNT(*) AS n FROM miembros").first();
    if (n && n.n >= 10) return json({ error: "Como mucho 10 personas por servidor." }, 400);
    const id = hexDe(crypto.getRandomValues(new Uint8Array(8)));
    const token = b64urlBuf(crypto.getRandomValues(new Uint8Array(32)));
    await db.prepare("INSERT INTO miembros (id, nombre, token_hash, creado) VALUES (?, ?, ?, ?)").bind(id, nombre, await hashToken(token), Date.now()).run();
    return json({ id, nombre, token });
  }
  // Dejar (o no) tu IA a una persona, con su tope de consultas al mes.
  if (request.method === "PATCH") {
    const id = String(url.searchParams.get("id") || "");
    if (!/^[0-9a-f]{16}$/.test(id)) return json({ error: "Falta la persona." }, 400);
    const body = await request.json().catch(() => ({}));
    const tope = Math.max(10, Math.min(5000, Math.round(Number(body.iaTope) || 300)));
    await db.prepare("UPDATE miembros SET ia = ?, ia_tope = ? WHERE id = ?").bind(body.ia ? 1 : 0, tope, id).run();
    return json({ ok: true });
  }
  if (request.method === "DELETE") {
    const id = String(url.searchParams.get("id") || "");
    if (!/^[0-9a-f]{16}$/.test(id)) return json({ error: "Falta la persona." }, 400);
    const k = "m-" + id;
    await storeInit(db); await inboxInit(db); await preciosInit(db); await iaUsoInit(db);
    await db.prepare("CREATE TABLE IF NOT EXISTS bank_owner (session TEXT PRIMARY KEY, k TEXT NOT NULL, at INTEGER NOT NULL)").run();
    await db.batch([
      db.prepare("DELETE FROM miembros WHERE id = ?").bind(id),
      db.prepare("DELETE FROM ia_uso WHERE k = ?").bind(k),
      // Sus conexiones bancarias quedan libres: si vuelve con otra invitación, las recupera.
      db.prepare("DELETE FROM bank_owner WHERE k = ?").bind(k),
      db.prepare("DELETE FROM store WHERE k = ?").bind(k),
      db.prepare("DELETE FROM store_history WHERE k = ?").bind(k),
      db.prepare("DELETE FROM inbox WHERE k = ?").bind(k),
      db.prepare("DELETE FROM inbox_log WHERE k = ?").bind(k),
      db.prepare("DELETE FROM precios_seguir WHERE k = ?").bind(k),
    ]);
    // Sus dispositivos quedan retirados: al abrir la app, borran lo que tengan de ella.
    try { await accesosInit(db); await db.prepare("UPDATE accesos SET revocado = 1, llave = NULL WHERE k = ?").bind(k).run(); } catch { /* sigue */ }
    return json({ ok: true });
  }
  return json({ error: "método no permitido" }, 405);
}

async function handleInversiones(request, env, url) {
  const cors = corsFor(request, env, "GET, POST, OPTIONS");
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const yo = await quien(request, env);
  if (!yo) return json({ error: "No autorizado" }, 401);
  if (!env.DB) return json({ error: "Falta el binding D1 llamado DB." }, 503);
  const db = env.DB;
  await preciosInit(db);
  const k = yo.k;

  // Buscar por ISIN, ticker o nombre: candidatos con su tipo y bolsa, para elegir el bueno.
  if (url.pathname === "/inversiones/buscar") {
    const q = (url.searchParams.get("q") || "").trim().slice(0, 80);
    if (!q) return json({ resultados: [] });
    const r = await fetch(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=8&newsCount=0&listsCount=0`, { headers: YAHOO_CABECERAS });
    if (!r.ok) return json({ error: `Yahoo respondió ${r.status}` }, 502);
    const d = await r.json().catch(() => ({}));
    const resultados = (d.quotes || []).filter((x) => x.symbol).map((x) => ({
      simbolo: x.symbol, nombre: x.longname || x.shortname || x.symbol, tipo: x.quoteType || null, bolsa: x.exchDisp || x.exchange || null,
    }));
    // Cuántos días de precio tiene cada uno en el último mes: una cotización con un solo dato
    // (un listado de bolsa sin negociación) no sirve para seguir un fondo.
    await Promise.all(resultados.slice(0, 6).map(async (r) => { r.puntos = await puntosRecientes(r.simbolo); }));
    resultados.sort((a, b) => (b.puntos ?? -1) - (a.puntos ?? -1));
    return json({ resultados });
  }

  // Elegir sola la mejor cotización para un producto: por ISIN y, si no hay una con historial,
  // por nombre, puntuando el parecido (clase R/I, Acc/Inc, cubierto o no).
  if (url.pathname === "/inversiones/resolver") {
    const isin = (url.searchParams.get("isin") || "").trim().toUpperCase().slice(0, 12);
    const nombre = (url.searchParams.get("nombre") || "").trim().slice(0, 80);
    const tipo = url.searchParams.get("tipo") === "accion" ? "EQUITY" : "MUTUALFUND";
    const ticker = (url.searchParams.get("ticker") || "").trim().toUpperCase().replace(/[^A-Z0-9.-]/g, "").slice(0, 12);
    const bolsa = (url.searchParams.get("bolsa") || "").trim().slice(0, 60);
    return json(await resolverCotizacion({ isin, nombre, tipo, ticker, bolsa }));
  }

  // Qué símbolos sigue esta instalación. Los nuevos se descargan ya con dos años de historia.
  if (url.pathname === "/inversiones/seguir" && request.method === "POST") {
    const body = await request.json().catch(() => ({}));
    const lista = [...new Set((Array.isArray(body.simbolos) ? body.simbolos : []).map((x) => String(x).trim()).filter((x) => x && x.length <= 40))].slice(0, 60);
    const antes = new Set(((await db.prepare("SELECT simbolo FROM precios_seguir WHERE k = ?").bind(k).all()).results || []).map((x) => x.simbolo));
    const stmts = [db.prepare("DELETE FROM precios_seguir WHERE k = ?").bind(k), ...lista.map((s) => db.prepare("INSERT OR IGNORE INTO precios_seguir (k, simbolo) VALUES (?, ?)").bind(k, s))];
    await db.batch(stmts);
    const conHistoria = new Set(((await db.prepare("SELECT simbolo FROM precios_meta WHERE actualizado IS NOT NULL AND error IS NULL").all()).results || []).map((x) => x.simbolo));
    const nuevos = lista.filter((s) => !antes.has(s) || !conHistoria.has(s));
    const estado = [];
    for (const s of nuevos.slice(0, PRECIOS_MAX_POR_PASADA)) estado.push(await actualizarSimbolo(db, s, "2y"));
    // Y el cambio de divisa de lo que no cotiza en euros.
    const divs = ((await db.prepare(`SELECT divisa FROM precios_meta WHERE simbolo IN (${lista.map(() => "?").join(",") || "''"})`).bind(...lista).all()).results || []).map((x) => x.divisa);
    for (const fx of simbolosDivisa(divs)) if (!conHistoria.has(fx)) estado.push(await actualizarSimbolo(db, fx, "2y"));
    return json({ ok: true, siguiendo: lista.length, estado });
  }

  // Forzar la actualización ahora (botón «Actualizar precios»).
  if (url.pathname === "/inversiones/actualizar" && request.method === "POST") {
    const lista = ((await db.prepare("SELECT s.simbolo, m.divisa, m.tipo, m.nombre FROM precios_seguir s LEFT JOIN precios_meta m ON m.simbolo = s.simbolo WHERE s.k = ?").bind(k).all()).results || []);
    const todos = [...lista.map((x) => x.simbolo), ...simbolosDivisa(lista.map((x) => x.divisa))];
    const planes = lista.filter((x) => esPlanDePensiones(x.nombre, x.tipo));
    const reserva = Math.min(QF_MAX_PETICIONES, planes.length * 4);
    const estado = [];
    for (const s of todos.slice(0, PRECIOS_MAX_POR_PASADA - reserva)) estado.push(await actualizarSimbolo(db, s, "5d"));
    if (planes.length) await completarConQuefondos(db, planes, reserva);
    return json({ ok: true, estado });
  }

  // Series de precios: lo que se sigue y sus divisas, desde una fecha.
  if (url.pathname === "/inversiones/precios") {
    const desde = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("desde") || "") ? url.searchParams.get("desde") : "2000-01-01";
    const seg = ((await db.prepare("SELECT s.simbolo, m.divisa, m.nombre, m.actualizado, m.error, m.tipo, m.mercado FROM precios_seguir s LEFT JOIN precios_meta m ON m.simbolo = s.simbolo WHERE s.k = ?").bind(k).all()).results || []);
    const simbolos = [...seg.map((x) => x.simbolo), ...simbolosDivisa(seg.map((x) => x.divisa))];
    const meta = {};
    for (const x of seg) meta[x.simbolo] = { divisa: x.divisa, nombre: x.nombre, actualizado: x.actualizado, error: x.error, tipo: x.tipo, mercado: x.mercado };
    // Planes de pensiones: qué tal van las fuentes extra (quefondos y Finect), para poder verlo.
    for (const x of seg) {
      if (!esPlanDePensiones(x.nombre, x.tipo)) continue;
      const q = await db.prepare("SELECT dgs, error, actualizado FROM precios_qf WHERE simbolo = ?").bind(x.simbolo).first();
      meta[x.simbolo].extra = q ? { dgs: q.dgs, error: q.error, revisado: q.actualizado } : { pendiente: true };
    }
    const series = {};
    if (simbolos.length) {
      const rs = await db.prepare(`SELECT simbolo, fecha, cierre FROM precios WHERE fecha >= ? AND simbolo IN (${simbolos.map(() => "?").join(",")}) ORDER BY fecha`).bind(desde, ...simbolos).all();
      for (const r of rs.results || []) (series[r.simbolo] = series[r.simbolo] || []).push([r.fecha, r.cierre]);
    }
    return json({ series, meta });
  }

  return json({ error: "Ruta no encontrada" }, 404);
}

export default {
  // Disparador programado (Cloudflare → Worker → Settings → Triggers → Cron Triggers).
  // Esto es lo que hace que los movimientos se bajen aunque no abras la app en semanas: el
  // navegador no puede ejecutarse con la pestaña cerrada, pero el Worker sí.
  async scheduled(event, env, ctx) {
    // Disparador de cada media hora en horario de bolsa: solo precios, nunca el banco (PSD2 limita
    // las consultas sin ti delante a 4 al día).
    if (String(event.cron || "").startsWith("*/")) { ctx.waitUntil(refreshPrecios(env, { intradia: true }).catch(() => {})); return; }
    ctx.waitUntil(refreshInbox(env));
    // Precios: en la pasada de la noche (tras el cierre de las bolsas) y en la de la mañana
    // (los fondos publican su valor liquidativo de madrugada). La de mediodía no hace falta.
    const hora = new Date(event.scheduledTime || Date.now()).getUTCHours();
    if (hora >= 20 || hora < 8) ctx.waitUntil(refreshPrecios(env).catch(() => {}));
  },
  async fetch(request, env) {
    return conCabeceras(await servidor.fetch(request, env), motivos.get(request));
  },
};

/* Cabeceras de seguridad en TODAS las respuestas del servidor. Las páginas de error del banco
   enseñan lo que respondió Enable Banking: sin esto se podían incrustar en otra web y el
   navegador podía tratar un JSON como si fuera otra cosa. Ninguna página del servidor necesita
   scripts, así que la CSP no deja ejecutar ninguno aunque algo se colara en el HTML. */
const CABECERAS_SEGURIDAD = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
function conCabeceras(resp, motivo) {
  // Response.redirect devuelve cabeceras inmutables: se copia la respuesta para poder tocarlas.
  const r = new Response(resp.body, resp);
  for (const [k, v] of Object.entries(CABECERAS_SEGURIDAD)) if (!r.headers.has(k)) r.headers.set(k, v);
  // Una llave de dispositivo retirada o caducada: la app lo lee para saber qué hacer.
  if (motivo) { r.headers.set("X-Finz-Acceso", motivo); r.headers.set("Access-Control-Expose-Headers", "X-Finz-Acceso"); }
  return r;
}

// Las rutas del servidor (las envuelve el fetch de arriba).
const servidor = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/bank/")) {
      try { return await handleBank(request, env, url); }
      catch (e) { return new Response("Error banco: " + (e && e.message ? e.message : e), { status: 500 }); }
    }
    // Versión del backend y qué sabe hacer: la app avisa si tu servidor está desactualizado
    // (cada usuario tiene el suyo y no se actualiza solo). No expone nada privado.
    if (url.pathname === "/version") {
      return new Response(JSON.stringify({ version: BACKEND_VERSION, rasgos: BACKEND_RASGOS }), { status: 200, headers: { ...corsFor(request, env, "GET, OPTIONS"), "Content-Type": "application/json" } });
    }
    if (url.pathname === "/miembros" || url.pathname === "/miembros/renovar" || url.pathname === "/miembros/yo" || url.pathname === "/miembros/ia-modelo") {
      try { return await handleMiembros(request, env, url); }
      catch (e) { return new Response(JSON.stringify({ error: "Error en personas: " + (e && e.message ? e.message : e) }), { status: 500, headers: { ...corsFor(request, env, "GET, POST, DELETE, OPTIONS"), "Content-Type": "application/json" } }); }
    }
    if (url.pathname === "/accesos" || url.pathname === "/dispositivos/alta" || url.pathname === "/dispositivos/llave") {
      try { return await handleAccesos(request, env, url); }
      catch (e) { return new Response(JSON.stringify({ error: "Error en accesos: " + (e && e.message ? e.message : e) }), { status: 500, headers: { ...corsFor(request, env, "GET, POST, DELETE, OPTIONS"), "Content-Type": "application/json" } }); }
    }
    if (url.pathname.startsWith("/inversiones/")) {
      try { return await handleInversiones(request, env, url); }
      catch (e) { return new Response(JSON.stringify({ error: "Error en inversiones: " + (e && e.message ? e.message : e) }), { status: 500, headers: { ...corsFor(request, env, "GET, POST, OPTIONS"), "Content-Type": "application/json" } }); }
    }
    if (url.pathname.startsWith("/store")) {
      try { return await handleStore(request, env, url); }
      catch (e) {
        // El motivo real importa: "no such table" o un binding mal puesto no se distinguen
        // de un fallo de red si solo devolvemos 500 sin cuerpo.
        return new Response(JSON.stringify({ error: "Error de almacenamiento: " + (e && e.message ? e.message : e) }), { status: 500, headers: { ...corsFor(request, env, "GET, PUT, DELETE, OPTIONS"), "Content-Type": "application/json" } });
      }
    }
    if (url.pathname === "/ia/saldo") return handleIaSaldo(request, env);
    return handleAI(request, env);
  },
};
