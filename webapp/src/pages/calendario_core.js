/**
 * Núcleo del Calendario (sin UI): estado, cálculo de feriados/fechas comerciales,
 * eventos propios (Firestore) y los helpers livianos que se usan al ARRANQUE de la
 * app (badge del sidebar + próximas fechas).
 *
 * Separado de la página (`calendario.js`, que tiene la UI pesada) para que esa
 * página se cargue lazy en su propio chunk, mientras este núcleo —necesario al
 * inicio— viaja en el bundle principal. Así desaparece el warning de Vite por
 * importar calendario.js estática y dinámicamente a la vez.
 */
import { doc, onSnapshot, setDoc, arrayUnion } from 'firebase/firestore';
import { loadBalanceConfig, loadDiasMes } from '../config.js';
// Las cuentas de las fechas que se mueven (Pascua, "tercer domingo de") viven
// aparte porque las comparte con `temporadas.js`, que decide qué comprar para
// cada fecha. Con dos copias, el almanaque y el aviso de compra podían terminar
// marcando días distintos para el mismo Día de la Madre.
import { addDays, ymd, pascua, domingoN } from '../fechas_ar.js';

const EVENTOS_DOC = ['config', 'calendario_eventos'];   // doc Firestore compartido
export let _custom = [];    // [{id, nombre, tipo, anual, fecha}]  fecha = 'YYYY-MM-DD' o 'MM-DD' (anual)
// Hasta el primer snapshot `_custom` vale [] aunque haya eventos guardados.
let _eventosCargados = false;
let _unsubEventos = null;
let _db = null;

// ── Cálculo de fechas ────────────────────────────────────────────────────────

export const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
export const DIAS = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];

// Lo que cada año se define por decreto o por acuerdo gremial y no sale de
// ninguna fórmula. Extender acá cuando se publica el calendario oficial.
//   puentes   : días no laborables con fines turísticos (Ley 27.399, art. 7).
//   comercio  : Día del Empleado de Comercio efectivo. La ley 26.541 lo fija
//               el 26/09, pero FAECyS y las cámaras acuerdan cada año pasarlo
//               a un lunes, así que no hay regla que valga.
//   traslados : pisa el traslado automático. Hace falta porque el decreto
//               614/25 habilitó al Ejecutivo a correr también los feriados
//               trasladables que caen sábado o domingo, al lunes siguiente o
//               al viernes anterior, y eso sale por resolución, no por regla
//               (en 2025 el 12/10 caía domingo y lo pasaron al viernes 10).
const POR_ANIO = {
  2026: {
    puentes:  ['03-23', '07-10', '12-07'],   // Resolución 164/25
    comercio: '09-28',                       // se conmemora el sábado 26/09
  },
};

// Feriados nacionales trasladables (Ley 27.399, art. 3). Güemes es feriado
// nacional desde la ley 27.258 y faltaba en esta lista.
const TRASLADABLES = [
  { mmdd: '06-17', nombre: 'Paso a la Inmortalidad del Gral. Martín Miguel de Güemes' },
  { mmdd: '08-17', nombre: 'Paso a la Inmortalidad del Gral. José de San Martín' },
  { mmdd: '10-12', nombre: 'Día del Respeto a la Diversidad Cultural' },
  { mmdd: '11-20', nombre: 'Día de la Soberanía Nacional' },
];

// Ley 27.399, art. 4: si cae martes o miércoles el feriado se pasa al lunes
// anterior; si cae jueves o viernes, al lunes siguiente. Sábado, domingo y
// lunes se quedan donde están.
function trasladar(date) {
  const d = date.getDay();                                // 0 domingo … 6 sábado
  if (d === 2 || d === 3) return addDays(date, -(d - 1)); // martes/miércoles → lunes anterior
  if (d === 4 || d === 5) return addDays(date, 8 - d);    // jueves/viernes → lunes siguiente
  return date;
}

function _fecha(y, mmdd) {
  const [mm, dd] = mmdd.split('-').map(Number);
  return new Date(y, mm - 1, dd);
}
function _dm(d) { return `${d.getDate()}/${String(d.getMonth() + 1).padStart(2, '0')}`; }

// `pascua`, `domingoN`, `addDays` y `ymd` vienen de `fechas_ar.js`. Se
// reexportan las dos que usa la página del calendario, para no tocarla.
export { addDays, ymd };

// Tipos → color + ícono. Pensado para que las fechas comerciales (las que mueven
// ventas en la librería) destaquen sobre los feriados.
export const TIPOS = {
  nota:         { label: 'Nota',             color: '#eab308', icon: 'event_note' },
  personal:     { label: 'Mis fechas',       color: '#2d6cdf', icon: 'star' },
  comercial:    { label: 'Fecha comercial', color: '#f39c12', icon: 'redeem' },
  feriado:      { label: 'Feriado nacional', color: '#e63946', icon: 'flag' },
  no_laborable: { label: 'No laborable',     color: '#29abca', icon: 'event_busy' },
  religioso:    { label: 'Religioso',        color: '#7b3fa6', icon: 'church' },
  escolar:      { label: 'Escolar',          color: '#8ec63f', icon: 'school' },
  vencimiento:  { label: 'Vencimiento de pago', color: '#d84315', icon: 'payment' },
};

// Categorías que el usuario puede elegir al crear una entrada propia.
export const TIPOS_USUARIO = ['nota', 'personal', 'comercial', 'escolar'];

// Paleta de colores e íconos para que el usuario personalice sus notas.
// Colores elegidos para verse bien sobre los chips (texto blanco) y diferenciarse.
export const COLORES_NOTA = ['#7b3fa6', '#2d6cdf', '#0891b2', '#2e7d32', '#eab308', '#f39c12', '#e63946', '#db2777', '#64748b'];
// Solo íconos presentes en la fuente clásica "Material Icons" (los nuevos como
// push_pin/payments salen como cuadrito vacío).
export const ICONOS_NOTA = ['event', 'star', 'redeem', 'cake', 'school', 'celebration', 'local_shipping',
  'payment', 'shopping_cart', 'favorite', 'campaign', 'inventory_2', 'bookmark', 'lightbulb', 'flag', 'label'];

// Color/ícono efectivo de un evento: usa el que eligió el usuario, o el del tipo.
export function evColor(e) { return (e && e.color) || (TIPOS[e && e.tipo] || TIPOS.feriado).color; }
export function evIcon(e)  { return (e && e.icon)  || (TIPOS[e && e.tipo] || TIPOS.feriado).icon; }

// Texto legible (oscuro o blanco) según la luminancia del fondo del chip.
// Evita texto blanco sobre amarillo/cyan (ilegible).
export function textoSobre(hex) {
  const h = String(hex || '').replace('#', '');
  if (h.length < 6) return '#fff';
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.62 ? '#1c1e21' : '#fff';
}

let _idSeq = 0;
function _nuevoId() {
  // id estable para borrar; no usa Date.now globalmente para evitar choques.
  return 'u' + Date.now().toString(36) + (_idSeq++).toString(36);
}

const _cacheEventos = new Map();   // year → Map(ymd → [eventos])

export function eventosDeAnio(y) {
  if (_cacheEventos.has(y)) return _cacheEventos.get(y);
  const lista = [];
  const add = (date, nombre, tipo, nota) => lista.push({ fecha: ymd(date), nombre, tipo, nota: nota || '' });

  // Feriados nacionales inamovibles
  add(new Date(y, 0, 1),  'Año Nuevo', 'feriado');
  add(new Date(y, 2, 24), 'Día de la Memoria', 'feriado');
  add(new Date(y, 3, 2),  'Día del Veterano y Caídos en Malvinas', 'feriado');
  add(new Date(y, 4, 1),  'Día del Trabajador', 'feriado');
  add(new Date(y, 4, 25), 'Revolución de Mayo', 'feriado');
  add(new Date(y, 5, 20), 'Día de la Bandera (Belgrano)', 'feriado');
  add(new Date(y, 6, 9),  'Día de la Independencia', 'feriado');
  add(new Date(y, 11, 8), 'Inmaculada Concepción de María', 'feriado');
  add(new Date(y, 11, 25),'Navidad', 'feriado');

  // Movibles (derivadas de Pascua)
  const p = pascua(y);
  add(addDays(p, -48), 'Lunes de Carnaval', 'feriado');
  add(addDays(p, -47), 'Martes de Carnaval', 'feriado');
  add(addDays(p, -3),  'Jueves Santo', 'no_laborable');
  add(addDays(p, -2),  'Viernes Santo', 'feriado');
  add(p,               'Domingo de Pascua', 'religioso');

  // Fechas comerciales (venta) — clave para una librería
  add(new Date(y, 0, 6),  'Reyes Magos', 'comercial');
  add(new Date(y, 1, 14), 'San Valentín · Día de los Enamorados', 'comercial');
  add(new Date(y, 2, 8),  'Día de la Mujer', 'comercial');
  add(new Date(y, 4, 28), 'Día de los Jardines de Infantes y la Maestra Jardinera', 'comercial');
  add(new Date(y, 5, 15), 'Día del Libro', 'comercial');
  add(domingoN(y, 5, 3),  'Día del Padre', 'comercial');
  add(new Date(y, 6, 20), 'Día del Amigo', 'comercial');
  add(domingoN(y, 7, 3),  'Día del Niño', 'comercial');
  add(new Date(y, 8, 4),  'Día de la Secretaria', 'comercial');
  add(new Date(y, 8, 6),  'El 6 de septiembre · todo amarillo', 'comercial',
      'Se regala algo amarillo. En 2026 voló todo lo amarillo: limpia pipa, cintas, cartulinas, flores.');
  add(new Date(y, 8, 11), 'Día del Maestro', 'comercial');
  add(new Date(y, 8, 13), 'Día del Bibliotecario', 'comercial');
  add(new Date(y, 8, 17), 'Día del Profesor', 'comercial');
  add(new Date(y, 8, 21), 'Día del Estudiante · Primavera', 'comercial');
  add(domingoN(y, 9, 3),  'Día de la Madre', 'comercial');
  add(new Date(y, 11, 24),'Nochebuena', 'comercial');
  add(new Date(y, 11, 31),'Fin de Año', 'comercial');

  // Escolar
  add(new Date(y, 2, 1),  'Inicio de clases (aprox.)', 'escolar', 'Varía por provincia');

  const cfg = POR_ANIO[y] || {};

  // Feriados trasladables: se marcan en el día en que realmente no se trabaja.
  // Si se corrieron, la fecha original queda como recordatorio en amarillo,
  // para que nadie la confunda con el día de cierre.
  for (const t of TRASLADABLES) {
    const original = _fecha(y, t.mmdd);
    const override = (cfg.traslados || {})[t.mmdd];
    const efectivo = override ? _fecha(y, override) : trasladar(original);
    if (ymd(efectivo) === ymd(original)) {
      const finde = original.getDay() === 0 || original.getDay() === 6;
      add(original, t.nombre, 'feriado', finde
        ? 'Cae fin de semana: el Ejecutivo puede correrlo al lunes o al viernes previo (decreto 614/25). Confirmar la resolución del año.'
        : 'Feriado trasladable: este año cae en su fecha');
    } else {
      add(efectivo, t.nombre, 'feriado', `Feriado trasladado del ${_dm(original)}`);
      add(original, `${t.nombre} · fecha original`, 'nota', `No es feriado: el descanso se pasó al ${_dm(efectivo)}`);
    }
  }

  // Días no laborables con fines turísticos: los fija el Ejecutivo por
  // resolución, año por año.
  for (const mmdd of (cfg.puentes || [])) {
    add(_fecha(y, mmdd), 'Feriado puente turístico', 'no_laborable',
        'Día no laborable con fines turísticos: abrir o no lo decide el comercio');
  }

  // Día del Empleado de Comercio (ley 26.541). El personal del CCT 130/75
  // puede no venir sin que le descuenten el día: el local abre solo si hay
  // con quién. La fecha efectiva se acuerda cada año.
  if (cfg.comercio) {
    add(_fecha(y, cfg.comercio), 'Día del Empleado de Comercio', 'no_laborable',
        'Descanso del personal de comercio (CCT 130/75). Trasladado del 26/09.');
  } else {
    add(new Date(y, 8, 26), 'Día del Empleado de Comercio', 'no_laborable',
        'Descanso del personal de comercio (CCT 130/75). Suele pasarse a un lunes: confirmar el acuerdo del año.');
  }

  const mapa = new Map();
  for (const ev of lista) {
    if (!mapa.has(ev.fecha)) mapa.set(ev.fecha, []);
    mapa.get(ev.fecha).push(ev);
  }
  _cacheEventos.set(y, mapa);
  return mapa;
}

// ── Eventos propios del usuario (Firestore, compartidos entre PCs) ───────────

const _subs = new Set();   // callbacks a notificar cuando cambian los eventos propios

// Suscripción ÚNICA y persistente al doc compartido (vive toda la sesión, para
// que el aviso del sidebar funcione aunque no estés en la página del calendario).
// Acepta `db` para poder inicializarse tanto desde el badge como desde la página.
export function ensureSub(db) {
  if (db) _db = db;
  if (_unsubEventos || !_db) return;
  _unsubEventos = onSnapshot(doc(_db, ...EVENTOS_DOC), (snap) => {
    const items = (snap.exists() && Array.isArray(snap.data().items)) ? snap.data().items : [];
    _custom = items.filter(x => x && x.nombre && x.fecha);
    _eventosCargados = true;
    _subs.forEach(cb => { try { cb(); } catch (e) { /* noop */ } });
  }, (err) => console.warn('[calendario] listener eventos:', err));
}

export function subscribeEventos(cb) {
  _subs.add(cb);
  return () => _subs.delete(cb);
}

// ── Vencimientos de gastos fijos (derivados del Balance Mensual) ─────────────
// Cada fijo con `venceDia` genera un evento recurrente mensual ("vence el día N
// de cada mes") con estado pagado/pendiente según las compras cargadas en el
// detalle diario del mes (fijo_id). No se persiste nada acá: es una vista viva
// de control_config/balance + control_config/dias_<YYYY-MM>.
let _fijosVenc = [];             // fijos con venceDia (referencia del Balance)
let _mesesBal = {};              // cfg.meses (para fijosExcluidos por mes)
const _pagosMes = new Map();     // ym → Set(fijo_id con pago cargado ese mes)

function _normTx(s) { return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim(); }

// Misma regla de vigencia que el Balance: activo, baja "desde tal mes" y
// exclusión puntual del mes.
function _fijoAplica(f, ym) {
  if (f.activo === false) return false;
  if (f.desactivadoDesde && ym >= f.desactivadoDesde) return false;
  const mes = _mesesBal[ym];
  if (mes && Array.isArray(mes.fijosExcluidos) && mes.fijosExcluidos.includes(f.id)) return false;
  return true;
}
// Día efectivo de vencimiento en el mes ('DD'), clampado al último día del mes.
function _venceDD(f, ym) {
  const d = Number(f.venceDia);
  if (!d || d < 1) return null;
  const [y, m] = ym.split('-').map(Number);
  return String(Math.min(Math.round(d), new Date(y, m, 0).getDate())).padStart(2, '0');
}

// Carga la lista de fijos con vencimiento desde el Balance + los pagos del mes
// actual, y notifica a los suscriptores (badge del sidebar / página calendario).
export async function refreshVencimientos(db) {
  if (db) _db = db;
  if (!_db) return;
  try {
    const cfg = await loadBalanceConfig(_db);
    _fijosVenc = ((cfg && cfg.montosFijos) || []).filter(f => Number(f.venceDia) >= 1);
    _mesesBal = (cfg && cfg.meses) || {};
    if (_fijosVenc.length) await ensurePagosMes(ymd(new Date()).slice(0, 7));
    _subs.forEach(cb => { try { cb(); } catch (e) { /* noop */ } });
  } catch (err) {
    console.warn('[calendario] vencimientos:', err);
  }
}

// Set de fijo_id con pago registrado en un mapa de días del Balance. Matchea
// igual que el panel de fijos: por fijo_id o, para cargas a mano, por rubro
// GASTOS FIJOS + proveedor = motivo del fijo.
function _pagosDesdeDias(dias) {
  const ids = new Set();
  Object.values(dias || {}).forEach(d => (d.compras || []).forEach(c => {
    if (c.fijo_id) { ids.add(c.fijo_id); return; }
    if (_normTx(c.rubro) !== 'gastos fijos') return;
    const f = _fijosVenc.find(x => _normTx(x.label) === _normTx(c.proveedor));
    if (f) ids.add(f.id);
  }));
  return ids;
}

// Pagos de fijos registrados en un mes (Set de fijo_id). Cachea por mes y
// devuelve true solo si cargó datos nuevos (para repintar únicamente entonces).
export async function ensurePagosMes(ym) {
  if (_pagosMes.has(ym) || !_db || !_fijosVenc.length) return false;
  let ids = new Set();
  try {
    const mesDoc = await loadDiasMes(_db, ym);
    ids = _pagosDesdeDias(mesDoc && mesDoc.dias);
  } catch (e) {
    // No se pudo leer: no se recuerda como "nada pagado" (mostraba los fijos
    // pagados como vencidos toda la sesión). Se reintenta la próxima vez.
    return false;
  }
  _pagosMes.set(ym, ids);
  return true;
}

// El Balance avisa acá cuando cambia el detalle de un mes en memoria (pago
// cargado/borrado): actualiza el estado sin lecturas extra y repinta el badge.
export function setPagosMesFromDias(ym, dias) {
  if (!_fijosVenc.length) return;
  _pagosMes.set(ym, _pagosDesdeDias(dias));
  _subs.forEach(cb => { try { cb(); } catch (e) { /* noop */ } });
}

// Eventos de vencimiento que caen en una fecha 'YYYY-MM-DD'. Color/ícono según
// estado: pagado (verde ✓) · vence hoy o vencido (rojo) · próximo (naranja).
export function vencimientosEnFecha(key) {
  if (!_fijosVenc.length) return [];
  const ym = key.slice(0, 7);
  const hoy = ymd(new Date());
  const pagos = _pagosMes.get(ym);
  return _fijosVenc
    .filter(f => _fijoAplica(f, ym) && _venceDD(f, ym) === key.slice(8))
    .map(f => {
      const label = f.label || 'Gasto fijo';
      const pagado = !!(pagos && pagos.has(f.id));
      const vencido = !pagado && key < hoy;
      return {
        fecha: key, tipo: 'vencimiento', pagado,
        nombre: pagado ? `${label} · pagado` : vencido ? `Vencido: ${label}` : key === hoy ? `Vence hoy: ${label}` : `Vence: ${label}`,
        color: pagado ? '#2e7d32' : (vencido || key === hoy) ? '#c62828' : TIPOS.vencimiento.color,
        icon: pagado ? 'check_circle' : 'payment',
        nota: 'Cada mes',
      };
    });
}

// Eventos (oficiales + propios + vencimientos) que caen HOY. Para el aviso del
// sidebar. Los vencimientos ya pagados no avisan: están resueltos.
export function hayEventoHoy() {
  const k = ymd(new Date());
  const oficiales = (eventosDeAnio(new Date().getFullYear()).get(k) || []);
  const propios = customEnFecha(k);
  const venc = vencimientosEnFecha(k).filter(v => !v.pagado);
  const items = [...venc, ...oficiales, ...propios];
  return { hay: items.length > 0, items };
}

// Eventos (oficiales + propios) que caen entre HOY y los próximos `diasMax`
// días. Para el aviso de "se viene una fecha" al entrar a la app.
export function proximosEventos(diasMax = 3) {
  const hoyD = new Date();
  const base = new Date(hoyD.getFullYear(), hoyD.getMonth(), hoyD.getDate());
  const acum = [];
  for (const y of [hoyD.getFullYear(), hoyD.getFullYear() + 1]) {
    for (const evs of eventosDeAnio(y).values()) for (const e of evs) acum.push(e);
    for (const e of _custom) acum.push({ fecha: ocurrenciaEnAnio(e, y), nombre: e.nombre, tipo: e.tipo, color: e.color, icon: e.icon, nota: e.anual ? 'Cada año' : '' });
  }
  // Vencimientos de gastos fijos dentro de la ventana (los pagados no avisan).
  for (let i = 0; i <= diasMax; i++) {
    for (const v of vencimientosEnFecha(ymd(addDays(base, i)))) if (!v.pagado) acum.push(v);
  }
  const seen = new Set();
  return acum
    .map(e => {
      const [yy, mm, dd] = e.fecha.split('-').map(Number);
      const dias = Math.round((new Date(yy, mm - 1, dd) - base) / 86400000);
      return { fecha: e.fecha, nombre: e.nombre, dias, color: evColor(e), icon: evIcon(e), nota: e.nota || '' };
    })
    .filter(e => e.dias >= 0 && e.dias <= diasMax)
    .filter(e => { const k = e.fecha + '|' + e.nombre; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => a.dias - b.dias);
}

// Arranca la suscripción global y notifica al `render` cada vez que cambia el
// estado de "hoy" (al iniciar la app y ante cualquier alta/baja de eventos).
export function initCalendarioBadge(db, render) {
  ensureSub(db);
  subscribeEventos(() => render(hayEventoHoy()));
  render(hayEventoHoy());
  refreshVencimientos(db);   // async: al cargar notifica a _subs y el badge se repinta
}

function _persistEventos() {
  if (!_db) return;
  setDoc(doc(_db, ...EVENTOS_DOC), { items: _custom }, { merge: true })
    .catch(e => console.warn('[calendario] error guardando evento:', e));
}

export function agregarEvento({ nombre, fecha, tipo, anual, color, icon }) {
  // fecha entra como 'YYYY-MM-DD'; si es anual guardamos solo 'MM-DD'.
  const f = anual ? fecha.slice(5) : fecha;
  const nuevo = { id: _nuevoId(), nombre: nombre.trim(), tipo: tipo || 'personal', anual: !!anual, fecha: f, color: color || '', icon: icon || '' };
  _custom = [..._custom, nuevo];
  if (!_eventosCargados) {
    // La lista todavía no llegó: guardar `_custom` entero la reemplazaría por
    // este solo evento. Se agrega sin tocar los que ya están.
    if (_db) setDoc(doc(_db, ...EVENTOS_DOC), { items: arrayUnion(nuevo) }, { merge: true })
      .catch(e => console.warn('[calendario] error guardando evento:', e));
    return;
  }
  _persistEventos();
}

export function borrarEvento(id) {
  if (!_eventosCargados) return;   // sin la lista no hay qué borrar (y guardarla vaciaría el doc)
  _custom = _custom.filter(e => e.id !== id);
  _persistEventos();
}

// Eventos propios que caen en una fecha 'YYYY-MM-DD'.
export function customEnFecha(key) {
  const mmdd = key.slice(5);
  return _custom
    .filter(e => e.anual ? e.fecha === mmdd : e.fecha === key)
    .map(e => ({ fecha: key, nombre: e.nombre, tipo: e.tipo, color: e.color, icon: e.icon, nota: e.anual ? 'Cada año' : '', _id: e.id }));
}

// Ocurrencia (fecha 'YYYY-MM-DD') de un evento propio para un año dado.
export function ocurrenciaEnAnio(e, year) {
  if (e.anual) return `${year}-${e.fecha}`;
  return e.fecha;   // one-time: su fecha real
}
