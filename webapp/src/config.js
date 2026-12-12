import { doc, getDoc, getDocFromCache, getDocFromServer, serverTimestamp, Timestamp } from 'firebase/firestore';
import { setDoc } from './firestore_rapido.js';
import { fueEscritoPorRest, marcarEscritoPorRest } from './escritos_rest.js';
import { getCached, invalidateCache, setCacheValue, peekCacheValue, putCacheValue } from './cache.js';

// Default: 2026-04-18 — día que empezamos a usar el sistema en serio.
// Todo lo anterior a esta fecha se considera data de prueba y se oculta.
const DEFAULT_FECHA_INICIO = '2026-04-18';

// Cache clave para la config: TTL 15 min.
// fecha_inicio y demás settings cambian a lo sumo una vez al mes; saveControlConfig
// ya hace invalidateCache(CFG_KEY) explícito al guardar, así que el TTL solo
// importa para refrescar cambios hechos desde otra pestaña/PC. Con 2 min se
// re-fetcheaba cuando el SDK estaba saturado de listeners → picos de 14s.
const CFG_KEY = 'control_config:settings';

export async function loadControlConfig(db) {
  // Este doc GATEA el arranque: ventas_por_dia y ventas (dateBounded) esperan
  // la fecha_inicio de acá antes de abrir sus listeners. Cache local del SDK
  // si lo tiene; si no, REST (no hace cola: en una pestaña nueva el getDoc del
  // SDK tardaba 5-14 s). Si no se pudo leer, `{}` como siempre.
  return getCached(CFG_KEY, () => leerDocRapido(doc(db, 'control_config', 'settings'), {
    cacheKey: CFG_KEY, vacio: {}, etiqueta: 'control_config/settings',
  }), { ttl: 15 * 60 * 1000 });
}

export async function saveControlConfig(db, config) {
  await setDoc(doc(db, 'control_config', 'settings'), config, { merge: true });
  invalidateCache(CFG_KEY);
}

/**
 * Lee un doc de control_config priorizando el cache local del SDK.
 *
 * Un getDoc común va al server y queda encolado detrás de los listeners
 * grandes del store (catálogo 10k + ventas_por_dia 22k docs) y del backfill de
 * índices de Firestore. Medido en un arranque en frío real: **103 segundos
 * para UN documento**, con el Balance mostrando el spinner todo ese tiempo.
 *
 * Cache-first: se lee del IndexedDB del SDK (~50 ms) y se revalida contra el
 * server en segundo plano, refrescando la key cacheada cuando llega. Es el
 * mismo patrón que ya usaba loadControlConfig y que resolvió su cuello de
 * botella.
 *
 * @param {string} docId    id del doc dentro de control_config
 * @param {string} cacheKey key de cache.js a refrescar con el dato del server
 * @param {*} vacio         qué devolver si el doc no existe o falla
 */
async function leerConfigDoc(db, docId, cacheKey, vacio = null) {
  // Estricto: si no se pudo leer, falla en vez de devolver `vacio`. Un mes de
  // días que no se pudo leer NO es un mes vacío: el 05-12 se guardaron 25
  // meses como `null` y la Caja actual mostró $ 5 M con $ 10,4 M en la base.
  return leerDocRapido(doc(db, 'control_config', docId), { cacheKey, vacio, etiqueta: docId, estricto: true });
}

// Los Timestamp de la REST llegan como Date; el SDK los da como Timestamp.
// Se convierten para que quien lee no note por dónde vino el dato.
function comoSdk(v) {
  if (v instanceof Date) return Timestamp.fromDate(v);
  if (Array.isArray(v)) return v.map(comoSdk);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k in v) out[k] = comoSdk(v[k]);
    return out;
  }
  return v;
}

/**
 * Una consulta directa al servidor por REST, con la sesión: [{ id, datos }]
 * con las fechas como Timestamp del SDK. Si la REST no responde, `respaldoSdk()`
 * (que tiene que devolver la misma forma). Para las listas chicas que una
 * página lee al abrirse: el getDocs del SDK hace cola detrás de los listeners.
 */
export async function consultarRapido(opciones, respaldoSdk) {
  let filas = null;
  try {
    const { consultarRest } = await import('./tienda_espejo.js');
    filas = await consultarRest({ ...opciones, conSesion: true });
  } catch (_) { filas = null; }
  if (filas) return filas.map(f => ({ id: f.id, datos: comoSdk(f.datos) }));
  return respaldoSdk();
}

/**
 * Un doc directo del servidor por la API REST de Firestore, con la sesión.
 * No pasa por la cola del SDK (que espera detrás de los listeners grandes:
 * medido 7 s para el balance y 30-40 s para los listeners en una pestaña
 * nueva) y no mira ningún cache. Devuelve `{ existe, datos }`, o `null` si la
 * REST no respondió.
 */
export async function leerDocDelServidor(ref) {
  try {
    const { leerDocRest } = await import('./tienda_espejo.js');
    const r = await leerDocRest(ref.parent.id, ref.id, null, { conSesion: true });
    if (!r) return null;
    return { existe: r.existe, datos: r.existe ? comoSdk(r.datos) : null };
  } catch (_) {
    return null;
  }
}

/**
 * Lo que hay en el servidor ahora: REST, y si no responde el SDK desde el
 * servidor. Tira error si ninguno pudo: nunca inventa un "no existe".
 */
export async function leerDocFresco(ref) {
  const rest = await leerDocDelServidor(ref);
  if (rest) return rest;
  const snap = await getDocFromServer(ref);
  return { existe: snap.exists(), datos: snap.exists() ? snap.data() : null };
}

/**
 * La misma lectura cache-first, para cualquier documento suelto.
 *
 * Vale para todo doc de configuración que no tenga un listener del store
 * detrás: `tienda_config/settings`, `tienda_config/publicacion` y los de
 * `control_config`. Todos caían en el mismo pozo — un getDoc al server encolado
 * detrás de los listeners grandes— y todos gatean el pintado de su pantalla.
 *
 * Orden: el cache local del SDK (si tiene el doc), la REST (rápida, no hace
 * cola) y por último el getDoc del SDK. Un "no existe" del cache local no se
 * cree: puede ser de antes de que el doc se creara.
 *
 * `alRevalidar` es para el caso en que la copia del server llega distinta de la
 * del cache: quien llama decide si repinta o si avisa, porque en una pantalla de
 * edición pisar el formulario mientras alguien escribe es peor que quedarse con
 * un dato viejo un rato.
 *
 * `estricto`: si no se pudo leer de ningún lado, tira el error en vez de
 * devolver `vacio` (así getCached no guarda la falla como si fuera el dato).
 *
 * @param {import('firebase/firestore').DocumentReference} ref
 * @param {{cacheKey?: string, vacio?: *, etiqueta?: string,
 *          alRevalidar?: (datos: *) => void, estricto?: boolean}} opciones
 */
export async function leerDocRapido(ref, {
  cacheKey = null, vacio = null, etiqueta = null, alRevalidar = null, estricto = false,
} = {}) {
  const nombre = etiqueta || ref?.path || 'doc';
  const _t0 = performance.now();
  const ms = () => (performance.now() - _t0).toFixed(0);

  // 1. Cache local del SDK y REST a la vez; gana el primero que contesta.
  // El getDocFromCache también hace cola: mientras el SDK levanta de IndexedDB
  // ventas_por_dia (57 mil docs) y ventas (25 mil), cada doc tardaba 26 s en
  // este equipo y más en la notebook del local, con Control Total girando
  // (11-12). La REST contesta en ~0,1 s. Si el doc se escribió por REST en
  // esta sesión, el cache del SDK está atrasado y no se consulta.
  const pedidoRest = leerDocDelServidor(ref);
  const desdeCache = fueEscritoPorRest(ref?.path)
    ? Promise.reject(new Error('cache atrasado'))
    : getDocFromCache(ref).then(s => {
      if (!s.exists()) throw new Error('no está en cache');
      return s;
    });
  const desdeRest = pedidoRest.then(r => {
    if (!r) throw new Error('rest no respondió');
    return r;
  });
  let ganador = null;
  try {
    ganador = await Promise.any([
      desdeCache.then(snap => ({ via: 'cache', snap })),
      desdeRest.then(rest => ({ via: 'rest', rest })),
    ]);
  } catch (_) { ganador = null; }

  if (ganador?.via === 'cache') {
    console.log(`[config] ✓ ${nombre} (cache) en ${ms()}ms`);
    // Revalida con la REST que ya estaba en camino; si no respondió, el SDK.
    pedidoRest
      .then(r => r || leerDocFresco(ref))
      .then(fresh => {
        if (!fresh.existe) return;
        if (cacheKey) setCacheValue(cacheKey, fresh.datos);
        alRevalidar?.(fresh.datos);
      })
      .catch(() => {});
    return ganador.snap.data();
  }

  // 2. REST: no hace cola detrás de los listeners.
  const rest = ganador?.via === 'rest' ? ganador.rest : null;
  if (rest) {
    console.log(`[config] ✓ ${nombre} (rest) en ${ms()}ms${rest.existe ? '' : ' — no existe'}`);
    return rest.existe ? rest.datos : vacio;
  }

  // 3. El SDK contra el server, como antes.
  try {
    const snap = await getDoc(ref);
    console.log(`[config] ✓ ${nombre} (server) en ${ms()}ms`);
    return snap.exists() ? snap.data() : vacio;
  } catch (err) {
    console.error(`[config] ✗ error cargando ${nombre}:`, err);
    if (estricto) throw err;
    return vacio;
  }
}

// ── Balance Mensual (control_config/balance) ──────────────────────────────────
// Doc separado del settings para no mezclar con cuenta1_nombre/fecha_inicio.
// Estructura: { version, rubros[], agregados[], montosFijos[], meses{YYYY-MM:{...}} }
const BAL_KEY = 'control_config:balance';

/** Carga el doc de balance mensual (o null si no existe todavía). */
export async function loadBalanceConfig(db) {
  return getCached(BAL_KEY, () => leerConfigDoc(db, 'balance', BAL_KEY, null),
    { ttl: 5 * 60 * 1000 });
}

/**
 * Guarda (merge) en control_config/balance. El merge de Firestore es recursivo
 * para mapas, así que pasar { meses: { '2025-03': {...} } } actualiza ese mes
 * sin pisar los demás. Los arrays (ej montosFijos) se reemplazan completos.
 */
export async function saveBalanceConfig(db, partial) {
  await fusionarConfig(db, 'balance', BAL_KEY, partial);
}

/** Fuerza el refetch del balance (tras importar histórico, etc). */
export function invalidateBalanceConfig() { invalidateCache(BAL_KEY); }

// ── Detalle diario por mes (control_config/dias_<YYYY-MM>) ─────────────────────
// Un doc por mes con { ym, origen, dias: { "DD": { fecha, ingresos[], compras[], cerrado? } } }.
// Doc separado para no inflar control_config/balance y respetar el límite de 1MB.
const diasKey = ym => `control_config:dias_${ym}`;

/** Carga el detalle diario de un mes (o null si no existe). */
export async function loadDiasMes(db, ym) {
  return getCached(diasKey(ym), () => leerConfigDoc(db, `dias_${ym}`, diasKey(ym), null),
    { ttl: 5 * 60 * 1000 });
}

/** Guarda (merge) el detalle diario de un mes. El merge recursivo no pisa otros días. */
export async function saveDiasMes(db, ym, partial) {
  await fusionarConfig(db, `dias_${ym}`, diasKey(ym), { ym, ...partial });
}

// ── Guardado del Balance por REST ─────────────────────────────────────────────
// El setDoc del SDK hace cola detrás de los listeners: medido el 10-12 contra
// producción, ~0,75 s por guardado en régimen y 25-28 s el primero después de
// abrir el panel, y uno detrás del otro. Cada dato del Día por día esperaba eso
// antes de mover la Caja actual. Por REST son ~0,07 s. Mismo efecto que el
// setDoc con merge (tipo `fusionar`); si la REST no responde, el SDK.
//
// Después de escribir por REST, el cache local del SDK no tiene el cambio: el
// doc queda marcado para que leerDocRapido no lo lea de ahí, y el cache de la
// app se actualiza con la mezcla en memoria en vez de releer.

async function fusionarConfig(db, docId, cacheKey, partial) {
  const { escribirLote } = await import('./tienda_espejo.js');
  await escribirLote(db, [{
    tipo: 'fusionar', col: 'control_config', id: docId,
    datos: { ...partial, updatedAt: serverTimestamp() },
  }]);
  marcarEscritoPorRest(`control_config/${docId}`);
  const previo = peekCacheValue(cacheKey);
  if (previo && typeof previo === 'object') {
    putCacheValue(cacheKey, fusionarEnMemoria(previo, { ...partial, updatedAt: Timestamp.now() }));
  } else {
    invalidateCache(cacheKey);
  }
}

/**
 * updateDoc de control_config/<docId> por REST: las claves son caminos con
 * punto ('meses.2026-12.rubros') y deleteField() borra. Falla si el doc no
 * existe, como updateDoc. El que llama vuelve a leer: el cache se invalida.
 */
export async function actualizarConfigRest(db, docId, caminos) {
  const { escribirLote } = await import('./tienda_espejo.js');
  await escribirLote(db, [{
    tipo: 'actualizar', col: 'control_config', id: docId, rutasConPunto: true,
    datos: { ...caminos, updatedAt: serverTimestamp() },
  }]);
  marcarEscritoPorRest(`control_config/${docId}`);
}

/** El doc entero de control_config/<docId>, con `updatedAt` del servidor. */
export async function reemplazarConfigRest(db, docId, datos) {
  const { escribirLote } = await import('./tienda_espejo.js');
  await escribirLote(db, [{
    tipo: 'reemplazar', col: 'control_config', id: docId, datos, marcaTiempo: 'updatedAt',
  }]);
  marcarEscritoPorRest(`control_config/${docId}`);
}

// Mezcla `cambios` sobre `base` como lo hace Firestore con merge: los mapas se
// recorren, el resto se reemplaza y deleteField() borra. No toca `base`.
export function fusionarEnMemoria(base, cambios) {
  const out = { ...(base || {}) };
  for (const [clave, valor] of Object.entries(cambios || {})) {
    if (valor === undefined) continue;
    if (valor?._methodName === 'deleteField') { delete out[clave]; continue; }
    const esMapa = valor !== null && typeof valor === 'object' && !Array.isArray(valor)
      && !(valor instanceof Date) && typeof valor.toDate !== 'function' && typeof valor._methodName !== 'string';
    const baseMapa = out[clave] !== null && typeof out[clave] === 'object' && !Array.isArray(out[clave])
      && typeof out[clave].toDate !== 'function';
    out[clave] = esMapa && Object.keys(valor).length
      ? fusionarEnMemoria(baseMapa ? out[clave] : {}, valor)
      : valor;
  }
  return out;
}

/** Invalida el cache del detalle diario de un mes (tras restaurar por undo/redo). */
export function invalidateDiasMes(ym) { invalidateCache(diasKey(ym)); }

// ── Centro de Compras (control_config/compras) ────────────────────────────────
// Doc propio para no mezclar con settings ni balance. Guarda la política de
// presupuesto de inversión: rentabilidad a separar (monto fijo + piso %) y la
// cobertura objetivo para sugerir cantidades. { rentabilidad_monto,
// rentabilidad_piso_pct, cobertura_dias_objetivo, medio_default, proveedor_default,
// rubros_excluidos, anotados: { "<doc_id>[|variante]": "YYYY-MM-DD" } } — anotados
// es la marca "ya lo pasé al cuaderno de compras" del Centro de Compras.
const COMPRAS_KEY = 'control_config:compras';

/** Carga la config del Centro de Compras (o {} si no existe todavía). */
export async function loadComprasConfig(db) {
  return getCached(COMPRAS_KEY, () => leerConfigDoc(db, 'compras', COMPRAS_KEY, {}),
    { ttl: 15 * 60 * 1000 });
}

/** Guarda (merge) la config del Centro de Compras. */
export async function saveComprasConfig(db, partial) {
  await setDoc(
    doc(db, 'control_config', 'compras'),
    { ...partial, updatedAt: serverTimestamp() },
    { merge: true }
  );
  invalidateCache(COMPRAS_KEY);
}

/** Para quien escribe la config de compras por otro camino (una transacción). */
export function invalidateComprasConfig() { invalidateCache(COMPRAS_KEY); }

// ── Temporadas de venta (config/temporadas_aprendidas) ────────────────────────
// Lo que el sistema aprendió de las ventas viejas sobre cada fecha del año: qué
// productos y qué colores se despegan de su ritmo normal para el Día de la
// Madre, para el 6 de septiembre o para las patrias.
//
// Es un AGREGADO, no datos crudos: sacarlo pide recorrer las 36.000 ventas del
// histórico, así que se calcula de vez en cuando (una vez por mes alcanza) y se
// guarda acá. La lógica vive en `temporadas.js`; esto es sólo el guardado.
//
// Va en `config` y no en `control_config` a propósito: lo lee cualquiera con
// sesión (el aviso del Centro de Compras) y lo escribe sólo admin, que es
// exactamente lo que dice la regla de esa colección.
const TEMPORADAS_KEY = 'config:temporadas_aprendidas';

/** Carga el estudio de temporadas guardado (o null si nunca se hizo). */
export async function loadTemporadasEstudio(db) {
  return getCached(TEMPORADAS_KEY,
    () => leerDocRapido(doc(db, 'config', 'temporadas_aprendidas'),
      // Estricto: un null por lectura fallida quedaba 1 h guardado como
      // "nunca se hizo" y disparaba un estudio automático de gusto.
      { cacheKey: TEMPORADAS_KEY, vacio: null, etiqueta: 'temporadas_aprendidas', estricto: true }),
    { ttl: 60 * 60 * 1000 });
}

/** Guarda el estudio de temporadas. Pisa el anterior: es un recálculo entero. */
export async function saveTemporadasEstudio(db, estudio) {
  await setDoc(doc(db, 'config', 'temporadas_aprendidas'),
    { ...estudio, updatedAt: serverTimestamp() });
  invalidateCache(TEMPORADAS_KEY);
}

// ── Correcciones a mano del almanaque (control_config/temporadas_manual) ─────
// Lo que el dueño agrega o saca de una fecha desde el Centro de Compras. Es lo
// único del almanaque que NO se recalcula: gana siempre sobre lo que mide el
// sistema, y sobrevive a rehacer el estudio.
//
//   { "<id de la fecha>": { suma: { "<clave>": {n, c, u} }, saca: { "<clave>": true } } }
const TEMP_MANUAL_KEY = 'control_config:temporadas_manual';

/** Carga las correcciones a mano (o {} si nunca se tocó nada). */
export async function loadTemporadasManual(db) {
  return getCached(TEMP_MANUAL_KEY,
    () => leerConfigDoc(db, 'temporadas_manual', TEMP_MANUAL_KEY, {}),
    { ttl: 15 * 60 * 1000 });
}

/** Guarda (merge) las correcciones. El merge es recursivo: se puede tocar una
 *  sola clave de una sola fecha sin pisar el resto. */
export async function saveTemporadasManual(db, partial) {
  await setDoc(
    doc(db, 'control_config', 'temporadas_manual'),
    { ...partial, updatedAt: serverTimestamp() },
    { merge: true }
  );
  invalidateCache(TEMP_MANUAL_KEY);
}

/** Devuelve la fecha de inicio como string "YYYY-MM-DD" */
export async function getFechaInicio(db) {
  const cfg = await loadControlConfig(db);
  return cfg.fecha_inicio || DEFAULT_FECHA_INICIO;
}

/** Devuelve la fecha de inicio como Date (00:00 hora Argentina) */
export async function getFechaInicioDate(db) {
  const str = await getFechaInicio(db);
  return new Date(str + 'T00:00:00-03:00');
}

/** Convierte un timestamp Firestore / ISO / {seconds} a Date AR */
export function parseArDate(raw) {
  if (!raw) return new Date(NaN);
  if (typeof raw.toDate === 'function') return raw.toDate();
  if (typeof raw === 'object' && raw.seconds !== undefined)
    return new Date(raw.seconds * 1000 + Math.floor((raw.nanoseconds || 0) / 1e6));
  return new Date(raw);
}

/**
 * Detecta si una venta (de la coleccion `ventas`) es una factura VARIOS 2 AFIP.
 * Esas no son ventas reales — no suman a caja ni a historial.
 * El flag is_varios_2 no siempre se sincroniza desde el POS, pero la string
 * `productos` arranca con "VARIOS 2 x..." si lo es (no se mezclan con items normales).
 */
export function isVentaVarios2(v) {
  if (!v) return false;
  if (v.is_varios_2 === true) return true;
  const prods = (v.productos || '').toUpperCase();
  return prods.startsWith('VARIOS 2 X') || prods === 'VARIOS 2';
}

/**
 * Detecta si un item (de `ventas_por_dia`) es VARIOS 2.
 * Ahi cada item tiene su nombre en `producto` y rubro en `categoria`.
 */
export function isItemVarios2(v) {
  if (!v) return false;
  if (v.is_varios_2 === true) return true;
  const nombre = (v.producto || v.product_name || '').toUpperCase().trim();
  if (nombre === 'VARIOS 2' || nombre.startsWith('VARIOS 2 ')) return true;
  const cat = (v.categoria || '').toUpperCase().trim();
  return cat === 'VARIOS 2';
}

/** "DD/MM/YYYY" → "YYYY-MM-DD" para comparar con fecha_inicio */
export function fechaDMYtoYMD(dmy) {
  if (!dmy || typeof dmy !== 'string') return '';
  const parts = dmy.split('/');
  if (parts.length !== 3) return dmy; // ya viene en ISO o formato raro
  const [d, m, y] = parts;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
