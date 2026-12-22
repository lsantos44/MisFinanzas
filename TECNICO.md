# Detalle técnico

Worker de Cloudflare. Tres responsabilidades: almacenamiento (D1), Enable Banking (AIS) y proxy de IA compatible con OpenAI.

## Configuración

| Nombre | Tipo | Obligatorio | Para qué |
|---|---|---|---|
| `DB` | Binding D1 | Para sincronizar | Base de datos del almacenamiento |
| `PROXY_TOKEN` | Secret | Sí | Autoriza las llamadas; también deriva la clave de almacenamiento |
| `IA_MODELO_CASA` | Text | No | Modelo que usan las personas invitadas con tu IA (si no, el mismo que usas tú en la app) |
| `PROXY_TOKEN_ANTERIOR` | Secret | No | Solo al cambiar `PROXY_TOKEN`: traslada tus datos de la contraseña de antes a la nueva |
| `ALLOW_ORIGIN` | Text | Sí | Orígenes permitidos (CORS). Admite lista separada por comas |
| `EB_APP_ID` | Text/Secret | Para el banco | Application ID de Enable Banking |
| `EB_PRIVATE_KEY` | Secret | Para el banco | Contenido del `.pem`, con las líneas BEGIN/END |
| `UPSTREAM_KEY` | Secret | Para el proxy de IA | Clave del proveedor |
| `UPSTREAM_BASE` | Text | No | Endpoint del proveedor (por defecto OpenRouter) |

`wrangler.toml` declara la base D1, de modo que el botón de despliegue la crea y la vincula sin pasar por el panel.

## Rutas

### Almacenamiento

| Ruta | Método | Devuelve |
|---|---|---|
| `/store` | GET | `{payload, version, updatedAt}` o `{empty:true, version:0}` |
| `/store` | PUT | `{ok, version, updatedAt}`; `409 {conflict:true, version}` si `baseVersion` no coincide |
| `/store/history` | GET | `{versions:[{version, updatedAt, bytes}]}` |
| `/store/history?version=N` | GET | `{payload, version, updatedAt}` |
| `/store/status` | GET | Qué configuración ve el Worker. Solo booleanos, sin secretos |

El cuerpo del PUT es `{baseVersion, payload}`. La escritura solo se acepta si `baseVersion` coincide con la versión actual: evita que un dispositivo con datos viejos pise lo que otro acaba de guardar. Se conservan las 10 últimas versiones. Máximo 4 MB por copia.

La clave de almacenamiento es `SHA-256("finz:" + PROXY_TOKEN)` truncado a 16 bytes. Dos tokens distintos sobre el mismo Worker no comparten datos.

### Personas de casa

Quien tiene `PROXY_TOKEN` es el **dueño** y conserva su espacio de siempre. Puede invitar a otras personas de casa, cada una con su propio espacio (copia, historial, bandeja del banco y precios) sin ver el de las demás:

| Ruta | Método | Quién | Respuesta |
|---|---|---|---|
| `/miembros` | POST `{nombre}` | dueño | `{id, nombre, token}` — la contraseña se ve **solo esta vez** |
| `/miembros` | GET | dueño | `{miembros:[{id, nombre, creado, usado}]}` |
| `/miembros?id=` | DELETE | dueño | Le quita el acceso y borra todo lo suyo del servidor |
| `/miembros/renovar` | POST | invitada | `{token}` nuevo; el anterior deja de valer (la invitación es de un solo uso) |

Aquí solo se guarda el hash de la contraseña de cada persona. Su espacio es `m-<id>`. La IA del servidor (que gasta la clave del dueño) es solo para el dueño. `/store/refresh` actualiza solo el espacio de quien lo pide; el cron, todos. La app cifra en el dispositivo la copia de cada invitada (AES-GCM) y solo deja en claro las sesiones del banco que necesita el cron. Pruebas: `node --test`.

**Conexiones bancarias por persona**: cada sesión de Enable Banking queda ligada al espacio que la usa primero (`bank_owner`). Otra persona del mismo servidor no puede leerla, revocarla ni meterla en su copia para que el cron la baje. El dueño conserva las suyas aunque cambie `PROXY_TOKEN`.

**Freno a contraseñas**: más de 30 intentos fallidos en una hora desde una IP bloquean esa IP hasta la hora siguiente (`auth_fallos`). Aun así, usa un `PROXY_TOKEN` largo y aleatorio (32 caracteres o más).

**Inicio de la conexión bancaria**: `/bank/auth` es una navegación y no puede llevar contraseña. Por eso la app registra antes, con su contraseña, un código de un solo uso (`POST /bank/inicio {nonce}`, tabla `bank_inicio`). `/bank/auth` solo arranca con un código registrado, sin usar y de menos de 30 minutos, y en la vuelta la sesión queda ligada a quien la empezó.

**Cambiar `PROXY_TOKEN` sin perder datos**: tus datos van ligados al resumen de la contraseña. Pon la de antes en el secreto `PROXY_TOKEN_ANTERIOR` y la nueva en `PROXY_TOKEN`: la primera vez que entras con la nueva se trasladan tu copia, su historial, tu bandeja, los precios que sigues y tus conexiones bancarias. La de antes deja de abrir nada; luego puedes borrar `PROXY_TOKEN_ANTERIOR`.

**Invitaciones**: caducan si nadie las abre en 72 horas.

**IA compartida**: el dueño puede dejar su IA (la de `UPSTREAM_KEY`) a una persona de casa, con un tope de consultas al mes (`PATCH /miembros?id= {ia, iaTope}`). `GET /miembros` enseña lo que lleva gastado cada una este mes (peticiones y coste, si el proveedor lo da; con OpenRouter, sí) y lo del dueño. Las invitadas usan el mismo modelo que el dueño: su app lo manda al servidor (`PUT /miembros/ia-modelo {modelo}`, solo el dueño) y el servidor lo pone en sus peticiones; `GET /miembros/yo` lo devuelve como `iaModelo`. Con `IA_MODELO_CASA` el dueño fija otro.

Las tablas se crean con `CREATE TABLE IF NOT EXISTS` en cada petición: desplegar no exige migraciones.

Cada movimiento del banco llega con `concept` (el nombre de la contraparte o, si no hay, el texto de la transferencia) y, cuando el banco los da, `cpIban` (la cuenta de la contraparte, sin espacios) y `detalle` (el texto de la transferencia cuando `concept` ya es el nombre). La app usa `cpIban` para reconocer tus traspasos entre cuentas y a dónde va cada transferencia aunque lleve tu propio nombre. También llevan `cuenta`, la huella estable de la cuenta (`identification_hash` de Enable Banking): el `accountUid` cambia en cada conexión y, sin una referencia fija del banco, la app no sabría que los movimientos de una conexión nueva ya los tenía.

Tablas: `store` y `store_history` (la copia y sus 10 versiones anteriores), `inbox` (movimientos que el cron baja con la app cerrada), `inbox_log` (resultado de la última pasada del cron, que la app muestra en Ajustes → Banco) y `bank_seen` (cuándo se consultó por última vez cada sesión del banco). Esta última existe por el límite de PSD2 de 4 consultas diarias sin el usuario presente: el cron no consulta si la app lo hizo hace menos de 4 horas, ni insiste el día que el banco ya respondió 429.

### Enable Banking

`/bank/aspsps`, `/bank/aspsp`, `/bank/auth`, `/bank/callback`, `/bank/accounts`, `/bank/transactions`, `/bank/balance`, `/bank/revoke`, `/bank/ping`.

Notas que cuesta caro redescubrir:

- El consentimiento se pide por el máximo que admita el banco, hasta 90 días, leyendo `maximum_consent_validity` de su ficha.
- `psu_type` se toma de los `psu_types` del banco. Un `personal` sobre cuentas de empresa deja firmar el consentimiento y luego falla **toda** petición de datos con `ASPSP_ERROR`.
- Los `uid` de cuenta son **por sesión**: cambian al renovar el permiso. Para identificar una cuenta entre sesiones hay que usar el IBAN.
- `date_to` nunca puede ir en el futuro: algunos bancos responden `400` genérico.
- El histórico se trocea en ventanas de 90 días, con reintento a 30 si el banco rechaza la más reciente.
- Un `4xx` en la primera ventana es conexión rota, no «no hay más histórico»: se propaga en vez de devolver una lista vacía con `200`.
- Los parámetros de `/bank/auth` se pueden forzar para diagnosticar: `?days=`, `?psu=`, `?auth_method=`, `?access=full`, `?state=uuid`, `?debug=1`.

### Proxy de IA

Cualquier otra ruta con `POST` se reenvía a `UPSTREAM_BASE` añadiendo `UPSTREAM_KEY`. Pensado para ocultar la clave y sortear CORS. Si vas a compartir tu Worker, considera que quien lo use gastará tu clave: la app permite que cada persona ponga la suya.

## Desarrollo

```bash
npm install -g wrangler
wrangler login
wrangler dev          # local
wrangler deploy       # publicar
wrangler secret put PROXY_TOKEN
```

### Inversiones (precios diarios)

Rutas con el mismo token que `/store`:

| Ruta | Para qué |
|---|---|
| `GET /inversiones/buscar?q=` | Busca un ISIN, ticker o nombre en Yahoo Finance y devuelve candidatos (`simbolo`, `nombre`, `tipo`, `bolsa` y `puntos`: días con precio en el último mes), los que tienen historial primero. |
| `GET /inversiones/resolver?isin=&nombre=&tipo=&ticker=&bolsa=` | Elige sola la mejor cotización: por ISIN; si no, por ticker (desempatando por parecido del nombre y por la bolsa que muestra el bróker); si no, por nombre, puntuando el parecido (clase, Acc/Inc, cubierto). |
| `POST /inversiones/seguir` `{simbolos:[…]}` | Fija la lista de símbolos que sigue tu instalación. Los nuevos se descargan con dos años de historia, y también el cambio de su divisa (`EURUSD=X`…). |
| `POST /inversiones/actualizar` | Fuerza la actualización de los últimos días. |
| `GET /inversiones/precios?desde=AAAA-MM-DD` | Series de cierres diarios de lo que sigues y de sus divisas. |

Tablas: `precios` (cierres por símbolo y fecha, datos públicos), `precios_meta` (divisa, nombre, última actualización y error) y `precios_seguir` (qué sigue cada clave). Hay un segundo disparador, `*/30 7-21 * * 1-5`, que cada media hora en horario de bolsa actualiza acciones, ETF y divisas (nunca el banco ni los fondos, que publican un valor al día). Además, el cron diario actualiza todo en sus pasadas de las 21:00 y las 05:00 UTC: la de la noche recoge los cierres del día y la de la mañana los valores liquidativos de los fondos, que se publican de madrugada. Yahoo solo ve los símbolos que se piden, nunca las participaciones, que viven en la app.

Planes de pensiones (fondos cuyo nombre en Yahoo acaba en «PP»): Yahoo a veces va varios días por detrás. Después de Yahoo, en las pasadas diarias y en `POST /inversiones/actualizar`, el Worker busca una vez el código DGS del plan por su nombre público (en el listado de planes de Finect y, si no sale, en el buscador de quefondos.com), lee el último valor liquidativo de su ficha en quefondos y en Finect (que suele ir un día por delante), y añade cada uno si es de un día más reciente que el último guardado. No pisa precios de Yahoo, descarta valores que difieran más de un 15 % del último y, como mucho, hace 10 peticiones por pasada. `GET /inversiones/precios` devuelve el estado en `meta[símbolo].extra` (`dgs`, `error`, `revisado`). Tabla: `precios_qf` (símbolo, código DGS, último error).
