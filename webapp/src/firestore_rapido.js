/**
 * Escrituras a Firestore que no hacen cola detrás de los listeners.
 *
 * El SDK web pasa todo por una sola fila interna. Al abrir el panel en una PC
 * que lo usa poco, esa fila se llena levantando de IndexedDB las ~57.000 filas
 * de `ventas_por_dia` y las ~25.000 de `ventas`, y cualquier guardado espera
 * detrás: el 12-12 la ficha de un producto quedó 20 minutos en "Guardando..."
 * y no guardó nada. Antes había pasado con Cerrar caja (21-11), la sección
 * Tienda (17-08) y Control Total (10-12).
 *
 * Este módulo tiene las mismas funciones que `firebase/firestore` para
 * escribir (`updateDoc`, `setDoc`, `deleteDoc`, `addDoc`, `writeBatch`,
 * `runTransaction`) y con la misma forma de uso, así que cada pantalla solo
 * cambia de dónde las importa. Por dentro:
 *
 *   · Primero la API REST con el token de la sesión. Las reglas de seguridad
 *     se evalúan igual que con el SDK.
 *   · Si la REST no se puede usar (sin sesión, sin red, el servidor caído, o
 *     un valor que la REST no sabe mandar, como `increment()`), se hace con el
 *     SDK de siempre, con un tope de tiempo para que nada gire para siempre.
 *   · Si el servidor RECHAZA (permiso, el documento no existe), se tira el
 *     error con el mismo `code` que usa el SDK y no se reintenta.
 *
 * Las transacciones son optimistas, igual que las del SDK web: cada lectura
 * anota la versión del documento y el `commit` solo entra si ninguna cambió;
 * si alguien escribió en el medio, se vuelve a correr la función.
 *
 * Ojo: lo escrito por REST no pasa por el cache local del SDK. Las pantallas
 * que muestran lo guardado lo tienen que poner en su memoria (como ya hacen) o
 * esperar a que el listener lo traiga.
 */
import * as sdk from 'firebase/firestore';
import { armarEscrituras, codificarValor, rutaDeEscritura, BASE } from './firestore_rest_formato.js';
import { marcarEscritoPorRest } from './escritos_rest.js';

const REST = `https://firestore.googleapis.com/v1/${BASE}`;

const ESPERA_LECTURA_MS = 10000;
const ESPERA_ESCRITURA_MS = 20000;
// El SDK como plan B: si en este tiempo no confirmó, se avisa en vez de girar.
export const ESPERA_SDK_MS = 45000;
// Como el SDK: cinco vueltas si otra PC escribe lo mismo justo en el medio.
const VUELTAS_TRANSACCION = 5;

/** La REST no se pudo usar: se hace por el SDK. No sale de este módulo. */
class RestNoDisponible extends Error {}

/* ── Lo que cada pantalla importa ──────────────────────────────────────── */

export async function updateDoc(ref, ...args) {
  // updateDoc(ref, 'campo', valor, ...) también existe en el SDK.
  const datos = args.length === 1 ? args[0] : null;
  const escritura = datos && { tipo: 'actualizar', ...rutaDe(ref), datos, rutasConPunto: true };
  return escribir([escritura], () => sdk.updateDoc(ref, ...args));
}

export async function setDoc(ref, datos, opciones) {
  return escribir([escrituraDeSet(ref, datos, opciones)], () => sdk.setDoc(ref, datos, opciones));
}

export async function deleteDoc(ref) {
  return escribir([{ tipo: 'borrar', ...rutaDe(ref) }], () => sdk.deleteDoc(ref));
}

/** Como el SDK: el id se arma en la PC (no viaja nada) y devuelve la referencia. */
export async function addDoc(coleccion, datos) {
  const escritura = { tipo: 'crear', datos };
  if (!sePuedePorRest(escritura) || !(await tokenDeSesion())) {
    return conTope(sdk.addDoc(coleccion, datos), 'el guardado');
  }
  const ref = sdk.doc(coleccion);
  await escribir([{ tipo: 'crear', ...rutaDe(ref), datos }], () => sdk.setDoc(ref, datos));
  return ref;
}

export function writeBatch(db) {
  const escrituras = [];
  const repetir = [];   // las mismas operaciones, para el SDK si hace falta
  const lote = {
    set(ref, datos, opciones) {
      escrituras.push(escrituraDeSet(ref, datos, opciones));
      repetir.push(b => b.set(ref, datos, opciones));
      return lote;
    },
    update(ref, ...args) {
      escrituras.push(args.length === 1
        ? { tipo: 'actualizar', ...rutaDe(ref), datos: args[0], rutasConPunto: true }
        : null);
      repetir.push(b => b.update(ref, ...args));
      return lote;
    },
    delete(ref) {
      escrituras.push({ tipo: 'borrar', ...rutaDe(ref) });
      repetir.push(b => b.delete(ref));
      return lote;
    },
    async commit() {
      if (!escrituras.length) return;
      await escribir(escrituras, () => {
        const b = sdk.writeBatch(db);
        repetir.forEach(op => op(b));
        return b.commit();
      });
    },
  };
  return lote;
}

/**
 * `fn(tx)` puede correr más de una vez (si otra PC escribe en el medio), así
 * que no tiene que tocar la pantalla ni preguntar nada adentro: igual que con
 * el SDK.
 *
 * Optimista, como la hace el SDK web por dentro: las lecturas anotan la
 * versión (`updateTime`) de cada documento, y el commit lleva esa versión como
 * condición en cada escritura (y un `verify` para lo leído que no se escribe).
 * Si otro escribió en el medio, el servidor rechaza el commit entero con
 * FAILED_PRECONDITION y se vuelve a correr `fn`. No se usa `beginTransaction`:
 * en producción las reglas no lo dejan con la sesión de una persona (403,
 * medido el 12-12), solo con credenciales de servidor.
 */
export async function runTransaction(db, fn, opciones) {
  const porSdk = () => conTope(sdk.runTransaction(db, fn, opciones), 'la transacción');
  const token = await tokenDeSesion();
  if (!token) return porSdk();

  let ultimoRechazo = null;
  for (let vuelta = 0; vuelta < VUELTAS_TRANSACCION; vuelta++) {
    const tx = new TransaccionRest(db, token);
    let resultado;
    try {
      resultado = await fn(tx);
    } catch (err) {
      // Una lectura que no respondió: todavía no se escribió nada, el SDK
      // puede hacerla entera.
      if (err instanceof RestNoDisponible) return porSdk();
      throw err;
    }

    if (!tx.escrituras.length) return resultado;
    if (!tx.escrituras.every(sePuedePorRest)) return porSdk();

    try {
      const writes = conVersiones(armarEscrituras(tx.escrituras), tx.versiones);
      await pedir(':commit', { writes }, token, ESPERA_ESCRITURA_MS);
      marcarEscritos(writes);
      return resultado;
    } catch (err) {
      if (err?.code === 'failed-precondition' || err?.code === 'aborted') {
        ultimoRechazo = err;
        continue;
      }
      // El commit salió y no volvió respuesta: no se sabe si se guardó.
      // Repetirlo por el SDK podría aplicar dos veces lo mismo.
      if (err instanceof RestNoDisponible) {
        throw errorFirestore('unavailable',
          'La nube no confirmó el guardado. Puede haberse guardado igual: revisá antes de repetirlo.');
      }
      throw err;
    }
  }
  throw errorFirestore(ultimoRechazo?.code || 'aborted',
    'Otra PC modificó lo mismo varias veces seguidas mientras se guardaba. Probá de nuevo.');
}

/**
 * Cada escritura sobre un documento leído en la transacción lleva su versión:
 * `updateTime` si existía, `exists: false` si no. Lo leído y no escrito va como
 * `verify`, que no cambia nada pero hace fallar el commit si se movió. Puro,
 * para probar.
 *
 * @param {object[]} writes      lo que arma `armarEscrituras`
 * @param {Map<string, string|null>} versiones  'col/id' → updateTime (null = no existía)
 */
export function conVersiones(writes, versiones) {
  const escritos = new Set();
  const salida = writes.map(w => {
    const ruta = rutaDeEscritura(w);
    escritos.add(ruta);
    if (!versiones.has(ruta)) return w;
    const v = versiones.get(ruta);
    return { ...w, currentDocument: v ? { updateTime: v } : { exists: false } };
  });
  for (const [ruta, v] of versiones) {
    if (escritos.has(ruta)) continue;
    salida.push({ verify: `${BASE}/${ruta}`, currentDocument: v ? { updateTime: v } : { exists: false } });
  }
  return salida;
}

/* ── Lecturas ───────────────────────────────────────────────────────────── */
// Para leer lo que se va a escribir: un `getDoc` del SDK hace la misma fila
// que las escrituras (medido 103 s para un documento el 01-08).

/** Como `getDoc` del SDK, siempre del servidor. */
export async function getDoc(ref) {
  const token = await tokenDeSesion();
  if (token) {
    try {
      const filas = await pedir(':batchGet', { documents: [`${BASE}/${ref.path}`] }, token, ESPERA_LECTURA_MS);
      const fila = (Array.isArray(filas) ? filas : []).find(f => f?.found || f?.missing);
      if (fila) return new Instantanea(ref, fila.found ? decodificarCampos(fila.found.fields, ref.firestore) : undefined);
    } catch (err) {
      if (!(err instanceof RestNoDisponible)) throw err;
      console.warn('[firestore] lectura por REST no respondió, se usa el SDK:', err.message);
    }
  }
  return conTope(sdk.getDoc(ref), 'la lectura');
}

/**
 * Una consulta por igualdad, con la forma de un QuerySnapshot (`docs`, `size`,
 * `empty`, `forEach`). `donde` es `{campo: valor}`; los filtros se combinan con Y.
 */
export async function consultarIguales(db, coleccion, donde = {}, { ordenarPor = null, descendente = false, limite = null } = {}) {
  const token = await tokenDeSesion();
  if (token) {
    const consulta = { from: [{ collectionId: coleccion }] };
    const filtros = Object.entries(donde).map(([campo, valor]) => ({
      fieldFilter: { field: { fieldPath: campo }, op: 'EQUAL', value: codificarValor(valor) },
    }));
    if (filtros.length === 1) consulta.where = filtros[0];
    else if (filtros.length > 1) consulta.where = { compositeFilter: { op: 'AND', filters: filtros } };
    if (ordenarPor) {
      consulta.orderBy = [{ field: { fieldPath: ordenarPor }, direction: descendente ? 'DESCENDING' : 'ASCENDING' }];
    }
    if (limite) consulta.limit = limite;
    try {
      const filas = await pedir(':runQuery', { structuredQuery: consulta }, token, ESPERA_ESCRITURA_MS);
      const docs = (Array.isArray(filas) ? filas : [])
        .filter(f => f?.document?.name)
        .map(f => {
          const ruta = String(f.document.name).split('/documents/')[1];
          return new Instantanea(sdk.doc(db, ruta), decodificarCampos(f.document.fields, db));
        });
      return comoResultado(docs);
    } catch (err) {
      if (!(err instanceof RestNoDisponible)) throw err;
      console.warn('[firestore] consulta por REST no respondió, se usa el SDK:', err.message);
    }
  }
  const partes = Object.entries(donde).map(([campo, valor]) => sdk.where(campo, '==', valor));
  if (ordenarPor) partes.push(sdk.orderBy(ordenarPor, descendente ? 'desc' : 'asc'));
  if (limite) partes.push(sdk.limit(limite));
  return conTope(sdk.getDocs(sdk.query(sdk.collection(db, coleccion), ...partes)), 'la consulta');
}

function comoResultado(docs) {
  return { docs, size: docs.length, empty: docs.length === 0, forEach: fn => docs.forEach(fn) };
}

/* ── Transacción por REST ──────────────────────────────────────────────── */

class TransaccionRest {
  constructor(db, token) {
    this._db = db;
    this._token = token;
    this.escrituras = [];
    this.versiones = new Map();
  }

  async get(ref) {
    const filas = await pedir(':batchGet', { documents: [`${BASE}/${ref.path}`] },
      this._token, ESPERA_LECTURA_MS);
    const fila = (Array.isArray(filas) ? filas : []).find(f => f?.found || f?.missing);
    if (!fila) throw new RestNoDisponible('la lectura volvió vacía');
    // La primera versión leída es la que vale, como en el SDK.
    if (!this.versiones.has(ref.path)) this.versiones.set(ref.path, fila.found ? fila.found.updateTime : null);
    const datos = fila.found ? decodificarCampos(fila.found.fields, this._db) : undefined;
    return new Instantanea(ref, datos);
  }

  set(ref, datos, opciones) {
    this.escrituras.push(escrituraDeSet(ref, datos, opciones));
    return this;
  }

  update(ref, ...args) {
    this.escrituras.push(args.length === 1
      ? { tipo: 'actualizar', ...rutaDe(ref), datos: args[0], rutasConPunto: true }
      : null);
    return this;
  }

  delete(ref) {
    this.escrituras.push({ tipo: 'borrar', ...rutaDe(ref) });
    return this;
  }
}

/** Lo mismo que un DocumentSnapshot del SDK, para lo que usan las pantallas. */
export class Instantanea {
  constructor(ref, datos) {
    this.ref = ref;
    this.id = ref.id;
    this._datos = datos;
    this.metadata = { fromCache: false, hasPendingWrites: false };
  }
  exists() { return this._datos !== undefined; }
  data() { return this._datos === undefined ? undefined : { ...this._datos }; }
  get(campo) {
    let valor = this._datos;
    for (const parte of String(campo).split('.')) {
      if (valor === undefined || valor === null) return undefined;
      valor = valor[parte];
    }
    return valor;
  }
}

/* ── Partes ─────────────────────────────────────────────────────────────── */

async function escribir(escrituras, porSdk) {
  if (escrituras.every(sePuedePorRest)) {
    const token = await tokenDeSesion();
    if (token) {
      try {
        const writes = armarEscrituras(escrituras);
        await pedir(':commit', { writes }, token, ESPERA_ESCRITURA_MS);
        marcarEscritos(writes);
        return;
      } catch (err) {
        if (!(err instanceof RestNoDisponible)) throw err;
        console.warn('[firestore] la REST no respondió, se guarda por el SDK:', err.message);
      }
    }
  }
  await conTope(porSdk(), 'el guardado');
}

function escrituraDeSet(ref, datos, opciones) {
  if (opciones?.mergeFields) return null;   // eso lo hace el SDK
  return { tipo: opciones?.merge ? 'fusionar' : 'reemplazar', ...rutaDe(ref), datos };
}

// 'catalogo/123' → { col: 'catalogo', id: '123' }; también subcolecciones.
function rutaDe(ref) {
  const partes = String(ref.path).split('/');
  return { col: partes.slice(0, -1).join('/'), id: partes[partes.length - 1] };
}

/**
 * ¿La REST puede mandar esto tal cual? `serverTimestamp()` y `deleteField()`
 * se traducen (arriba de todo; en `fusionar` también adentro de mapas).
 * `increment()`, `arrayUnion()`, referencias y demás quedan para el SDK.
 */
export function sePuedePorRest(e) {
  if (!e) return false;
  if (e.tipo === 'borrar') return true;
  if (!e.datos || typeof e.datos !== 'object' || Array.isArray(e.datos)) return false;
  const anidadoOk = e.tipo === 'fusionar';
  for (const valor of Object.values(e.datos)) {
    if (esCentinela(valor)) {
      const n = valor._methodName;
      if (n === 'serverTimestamp') continue;
      if (n === 'deleteField' && (e.tipo === 'actualizar' || e.tipo === 'fusionar')) continue;
      return false;
    }
    if (!valorSimple(valor, anidadoOk)) return false;
  }
  return true;
}

function valorSimple(valor, centinelasPermitidos) {
  if (valor === null || valor === undefined) return true;
  const t = typeof valor;
  if (t === 'string' || t === 'boolean') return true;
  if (t === 'number') return true;
  if (t !== 'object') return false;
  if (esCentinela(valor)) {
    return centinelasPermitidos
      && (valor._methodName === 'serverTimestamp' || valor._methodName === 'deleteField');
  }
  if (valor instanceof Date) return true;
  if (typeof valor.toDate === 'function') return true;              // Timestamp
  if (valor.firestore || typeof valor.isEqual === 'function') return false; // ref, GeoPoint, Bytes
  if (Array.isArray(valor)) return valor.every(v => valorSimple(v, false));
  return Object.values(valor).every(v => valorSimple(v, centinelasPermitidos));
}

function esCentinela(valor) {
  return valor !== null && typeof valor === 'object' && typeof valor._methodName === 'string';
}

/**
 * Un pedido a la REST. Devuelve el cuerpo; tira `RestNoDisponible` si no se
 * pudo hablar con el servidor (red, tiempo, 5xx) y un error con `code` como
 * el del SDK si el servidor dijo que no.
 */
async function pedir(accion, cuerpo, token, espera) {
  const control = new AbortController();
  const reloj = setTimeout(() => control.abort(), espera);
  let r;
  try {
    r = await fetch(`${REST}${accion}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(cuerpo),
      signal: control.signal,
    });
  } catch (err) {
    clearTimeout(reloj);
    throw new RestNoDisponible(err?.name === 'AbortError' ? `sin respuesta en ${espera / 1000} s` : (err?.message || 'sin red'));
  }
  if (r.status >= 500) { clearTimeout(reloj); throw new RestNoDisponible(`el servidor respondió ${r.status}`); }
  // El cuerpo también cuenta para el tope: si se corta a mitad, el abort lo
  // termina y queda como respuesta vacía en vez de colgar el guardado.
  const respuesta = await r.json().catch(() => ({})).finally(() => clearTimeout(reloj));
  if (r.ok) return respuesta;
  const error = Array.isArray(respuesta) ? respuesta[0]?.error : respuesta?.error;
  throw errorFirestore(CODIGOS[error?.status] || 'unknown',
    error?.message || `Firestore respondió ${r.status}`, error?.status);
}

function marcarEscritos(writes) {
  for (const w of writes) marcarEscritoPorRest(rutaDeEscritura(w));
}


const CODIGOS = {
  NOT_FOUND: 'not-found',
  ALREADY_EXISTS: 'already-exists',
  PERMISSION_DENIED: 'permission-denied',
  UNAUTHENTICATED: 'unauthenticated',
  FAILED_PRECONDITION: 'failed-precondition',
  ABORTED: 'aborted',
  INVALID_ARGUMENT: 'invalid-argument',
  RESOURCE_EXHAUSTED: 'resource-exhausted',
  DEADLINE_EXCEEDED: 'deadline-exceeded',
};

function errorFirestore(code, mensaje, estado = null) {
  const error = new Error(mensaje);
  error.code = code;
  error.estado = estado;   // lo que mira `esDocumentoYaExistente`
  return error;
}

/**
 * El SDK como plan B, con tope: si se pasa, avisa. La escritura sigue en la
 * cola del SDK y puede terminar de guardarse después; el mensaje lo dice.
 */
export function conTope(promesa, que, espera = ESPERA_SDK_MS) {
  let reloj;
  const tope = new Promise((_, rechazar) => {
    reloj = setTimeout(() => rechazar(errorFirestore('deadline-exceeded',
      `La nube no confirmó ${que} en ${Math.round(espera / 1000)} segundos. `
      + 'Puede que se termine de guardar solo: revisá antes de repetirlo.')), espera);
  });
  return Promise.race([promesa, tope]).finally(() => clearTimeout(reloj));
}

const ESPERA_TOKEN_MS = 10000;

/**
 * El token de la sesión, o null si no hay sesión o no llegó a tiempo. Cuando
 * vence (cada hora) se pide uno nuevo a Google: con la red mala ese pedido
 * puede tardar, y mientras tanto el guardado no puede ni empezar. Sin token se
 * sigue por el SDK, que tiene su propio tope.
 */
export async function tokenConTope(espera = ESPERA_TOKEN_MS) {
  let reloj;
  try {
    const { auth } = await import('./auth.js');
    const usuario = auth?.currentUser;
    if (!usuario) return null;
    const tope = new Promise(resolver => { reloj = setTimeout(() => resolver(null), espera); });
    return await Promise.race([usuario.getIdToken(), tope]) || null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(reloj);
  }
}

function tokenDeSesion() { return tokenConTope(); }

/* ── Valores de la REST a los del SDK ──────────────────────────────────── */
// Como los del SDK y no como los de `tienda_espejo.js` (que da Date): las
// pantallas hacen `.toDate()` sobre lo que leen en una transacción.

export function decodificarCampos(fields, db) {
  const salida = {};
  for (const [clave, valor] of Object.entries(fields || {})) salida[clave] = decodificarValor(valor, db);
  return salida;
}

function decodificarValor(v, db) {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return timestampDe(v.timestampValue);
  if ('arrayValue' in v) return (v.arrayValue?.values || []).map(x => decodificarValor(x, db));
  if ('mapValue' in v) return decodificarCampos(v.mapValue?.fields, db);
  if ('geoPointValue' in v) return new sdk.GeoPoint(v.geoPointValue.latitude || 0, v.geoPointValue.longitude || 0);
  if ('bytesValue' in v) return sdk.Bytes.fromBase64String(v.bytesValue);
  if ('referenceValue' in v) {
    const ruta = String(v.referenceValue).split('/documents/')[1] || '';
    return db && ruta ? sdk.doc(db, ruta) : ruta;
  }
  return null;
}

// '2026-12-12T15:37:01.123456Z' con los nanosegundos enteros.
function timestampDe(texto) {
  const ms = Date.parse(texto);
  const fraccion = /\.(\d+)Z$/.exec(texto)?.[1] || '';
  const nanos = fraccion ? Number(fraccion.padEnd(9, '0').slice(0, 9)) : 0;
  return new sdk.Timestamp(Math.floor(ms / 1000), nanos);
}

// Para las pruebas.
export const _interno = { codificarValor, rutaDe, escrituraDeSet };
