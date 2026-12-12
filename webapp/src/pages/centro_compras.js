// ── Centro de Compras ─────────────────────────────────────────────────────────
// Semáforo de presupuesto de inversión en producto. La idea del dueño: cuidar la
// plata del negocio. Todos los meses separa una rentabilidad (monto fijo, nunca
// menos que un piso % de las ventas). Los gastos fijos se cubren aparte. El único
// gasto que maneja activamente es la compra de mercadería. Esta página le dice, en
// vivo, cuánto puede gastar este mes/semana en producto y en qué orden comprar
// (los más urgentes/vendidos primero) hasta que la plata se acaba (línea de corte).
//
//   presupuesto = ingresosMes − gastosFijosMes − rentabilidad − comprasProductoMes
//
// Ingresos y gastos fijos salen del Balance Mensual (control_config/balance y
// control_config/dias_<ym>). Las alertas de reposición vienen de notifications.js.
// A la lista entra: lo que está POR DEBAJO de su stock mínimo cargado, y lo que
// no tiene mínimo pero se vende seguido y el stock no cubre el horizonte; lo que
// tiene mínimo y está bien NO figura (ver fuentesCompra).
//
// El ORDEN es lo que hace útil la página, y sale de un solo número: la urgencia
// de compra (0–100), que conjuga las tres cosas que pidió el dueño —lo que más
// se movió estos días, lo que más se vende en el mes y el stock mínimo cargado—
// contra lo que le queda de stock. La cuenta vive en `urgencia_compra.js`. De
// ese mismo número salen los tres niveles: SÍ O SÍ, IMPORTANTE y PUEDE ESPERAR,
// así la lista ordenada los deja agrupados sin que haya que ordenar dos veces.
// La plata que se deja de facturar (ritmo × precio) NO entra en el puntaje —si
// entrara, las hojas quedarían siempre debajo de cualquier cosa cara que no
// rota— pero se muestra y desempata. El presupuesto se asigna en dos pasadas:
// primero lo SÍ O SÍ — si no entra completo a la cobertura objetivo, se achica
// la cobertura hasta un piso de 7 días ANTES de dejar productos afuera — y con
// lo que sobra se va marcando el resto en orden (lo que entra, entra, aunque
// esté después del corte). Al registrar una compra se escribe una línea en el
// libro diario del Balance, así el semáforo baja y el gasto queda contabilizado
// en un solo lugar.

import { doc, serverTimestamp, deleteField } from 'firebase/firestore';
import { updateDoc, runTransaction } from '../firestore_rapido.js';
import {
  loadBalanceConfig, loadDiasMes, saveDiasMes, loadComprasConfig, saveComprasConfig, invalidateComprasConfig,
} from '../config.js';
import {
  diaDeRefresco, planRefrescoCuaderno, ultimoDiaDeRefresco, textoCorte, DIAS_SEMANA, SIN_REFRESCO,
} from '../cuaderno_refresco.js';
import { refrescarAlertas, obtenerCandidatosCompra, obtenerVentanasVenta, ritmoConHistoria } from '../notifications.js';
import { peekCacheValue, isHydrated } from '../cache.js';
import { onStoreChange } from '../store.js';
import { sugerirCantidad } from '../inventario_resumen.js';
import { confirmDialog, alertDialog } from '../components/dialogs.js';
import { mostrarToast } from '../components/toasts.js';
import { sumarDiasYmd } from '../fechas_ar.js';
import { listaCuadernoHtml } from '../lista_cuaderno.js';
import {
  CAMPOS_FILTRO, SIN_VALOR, filtrosVacios, sanearFiltros, cantidadFiltros,
  coincideCompra, opcionesCompras, filtrarOpciones, campoTieneValores, textoBusquedaCompra,
  CAMPO_CUADERNO, fechasCuaderno, ordenarPorAnotado, fechaVecina, fechaCuadernoLabel,
} from '../filtros_compras.js';
import {
  puntajeUrgencia, nivelPorPuntaje, compararUrgencia, motivosUrgencia, explicarUrgencia, ritmoDe,
  VENTANA_CORTA_DIAS, COBERTURA_DEFAULT_DIAS as COBERTURA_DEFAULT,
} from '../urgencia_compra.js';
import {
  motivoTemporada, explicarTemporada, claveProducto, ajustesDeFecha, temporadaPorId, estaExcluido, cuandoEs,
} from '../temporadas.js';
import {
  cargarEstudio, rehacerEstudio, recomendacionesDeTemporada, ideasQueFaltan,
  fechasDelAnio, estadoDeFecha, guardarAjusteManual, borrarAjusteManual,
} from '../temporadas_datos.js';

const MEDIOS = [
  { k: 'efectivo', label: 'Efectivo' },
  { k: 'mp',       label: 'Mercado Pago' },
  { k: 'lapos',    label: 'Lapos' },
];
// Rubros que NO son inversión en producto (se cubren como gasto fijo aparte) y por
// eso no descuentan del presupuesto de compras. Normalizados (sin acento, minúscula).
const RUBROS_FIJOS_DEFAULT = ['sueldos', 'gastos fijos'];
const MIN_COBERTURA_DIAS = 7;    // piso al achicar cantidades de lo SÍ O SÍ cuando la plata no alcanza
const MIN_ROTACION = 3;          // unidades vendidas en la ventana para considerar que "rota"
// Marca "ya lo anoté en el cuaderno": si el producto salió de la lista (se repuso
// o dejó de rotar) la marca vieja se limpia sola pasados estos días. Mientras el
// producto siga figurando, la marca no caduca nunca (hay cosas que tardan meses
// en conseguirse y justamente para eso está).
const ANOTADO_CADUCA_DIAS = 60;

// ── Formato / parseo es-AR (réplica de balance_mensual.js) ────────────────────
function fmt(n, dec = 2) {
  if (n == null || n === '' || Number.isNaN(Number(n))) return '—';
  return Number(n).toLocaleString('es-AR', { minimumFractionDigits: dec, maximumFractionDigits: dec });
}
function money(n, dec = 0) { return '$ ' + fmt(n, dec); }
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}
// Parseo tolerante es-AR: "312.400" → 312400, "1.234,56" → 1234.56.
function parseNum(raw) {
  if (typeof raw === 'number') return raw;
  if (raw == null) return null;
  let s = String(raw).trim().replace(/[^\d.,\-]/g, '');
  if (s === '' || s === '-') return null;
  if (s.includes(',')) {
    s = s.replace(/\./g, '').replace(',', '.');
  } else {
    const dots = (s.match(/\./g) || []).length;
    if (dots > 1 || /^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  }
  const n = parseFloat(s);
  return Number.isNaN(n) ? null : n;
}
function normRubro(s) {
  return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}
// Fecha de hoy en Argentina como "YYYY-MM-DD".
function hoyAR() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
}
const MESES_ES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
function labelFromYm(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return ym;
  return `${MESES_ES[+m[2] - 1] || ''} ${m[1].slice(2)}`.trim();
}

// ── Helpers de Balance como funciones puras (replicadas, toman balCfg/diasDoc) ─
// ¿Aplica un monto fijo en el mes ym? Respeta pausa global (activo:false), baja
// "desde tal mes" (desactivadoDesde) y exclusión puntual del mes (fijosExcluidos).
function fijoAplica(balCfg, ym, fijo) {
  if (fijo.activo === false) return false;
  if (fijo.desactivadoDesde && ym >= fijo.desactivadoDesde) return false;
  const mes = balCfg?.meses?.[ym];
  if (mes && Array.isArray(mes.fijosExcluidos) && mes.fijosExcluidos.includes(fijo.id)) return false;
  return true;
}
function fijoMontoEnMes(balCfg, ym, fijo) {
  if (!fijoAplica(balCfg, ym, fijo)) return 0;
  const ov = balCfg?.meses?.[ym]?.fijosOverride?.[fijo.id];
  if (ov != null) return Number(ov) || 0;
  return Number(fijo.monto) || 0;
}
function totalFijosMes(balCfg, ym) {
  return (balCfg?.montosFijos || [])
    .filter(f => f.activo !== false)
    .reduce((s, f) => s + fijoMontoEnMes(balCfg, ym, f), 0);
}
// Ingresos del mes = suma de todos los ingresos diarios cargados en el Balance.
function sumIngresosMes(diasDoc) {
  const dias = diasDoc?.dias || {};
  let total = 0;
  for (const dd of Object.keys(dias)) {
    for (const x of (dias[dd].ingresos || [])) total += Number(x.monto) || 0;
  }
  return total;
}
// Compras de producto ya hechas este mes = compras del libro diario cuyo rubro NO
// es un rubro fijo (sueldos / gastos fijos), que se cubren aparte.
function sumComprasProductoMes(diasDoc, rubrosFijos) {
  const dias = diasDoc?.dias || {};
  const fijos = new Set((rubrosFijos && rubrosFijos.length ? rubrosFijos : RUBROS_FIJOS_DEFAULT).map(normRubro));
  let total = 0;
  for (const dd of Object.keys(dias)) {
    for (const x of (dias[dd].compras || [])) {
      const monto = Number(x.monto) || 0;
      if (monto <= 0) continue;
      if (fijos.has(normRubro(x.rubro))) continue;
      total += monto;
    }
  }
  return total;
}
// Semanas que quedan del mes (inclusive de la actual), mínimo 1.
function semanasRestantesDelMes(ym) {
  const hoy = hoyAR();
  const [y, m] = ym.split('-').map(Number);
  const diasEnMes = new Date(y, m, 0).getDate();
  let diasRestantes = diasEnMes;
  if (ym === hoy.slice(0, 7)) diasRestantes = diasEnMes - Number(hoy.slice(8, 10)) + 1;
  return Math.max(1, Math.ceil(diasRestantes / 7));
}

// ── Cálculo del presupuesto ───────────────────────────────────────────────────
// Si hay un monto fijado a mano ("la plata que tengo HOY para gastar", guardado
// en control_config/compras), ese monto manda: las compras registradas DESPUÉS
// de fijarlo lo van bajando (las anteriores ya estaban descontadas cuando el
// usuario lo cargó). Solo vale para el mes en que se fijó.
function computeBudget(balCfg, diasDoc, comprasCfg, ym) {
  const ingresosMes = sumIngresosMes(diasDoc);
  const gastosFijosMes = totalFijosMes(balCfg, ym);
  const rentMonto = Number(comprasCfg.rentabilidad_monto) || 0;
  const rentPiso = Number(comprasCfg.rentabilidad_piso_pct) || 0;
  const rentabilidad = Math.max(rentMonto, (rentPiso / 100) * ingresosMes);
  const comprasProductoMes = sumComprasProductoMes(diasDoc, comprasCfg.rubros_excluidos);
  let presupuestoMes = ingresosMes - gastosFijosMes - rentabilidad - comprasProductoMes;
  let manual = null;
  const manMonto = Number(comprasCfg.presupuesto_manual);
  if (comprasCfg.presupuesto_manual != null && Number.isFinite(manMonto)
      && comprasCfg.presupuesto_manual_ym === ym) {
    const compradoDesde = Math.max(0, comprasProductoMes - (Number(comprasCfg.presupuesto_manual_base) || 0));
    presupuestoMes = manMonto - compradoDesde;
    manual = { monto: manMonto, compradoDesde, fecha: comprasCfg.presupuesto_manual_fecha || '' };
  }
  const gastableMes = Math.max(0, presupuestoMes);
  const semanasRestantes = semanasRestantesDelMes(ym);
  const gastableSemana = Math.max(0, gastableMes / semanasRestantes);
  return {
    ingresosMes, gastosFijosMes, rentabilidad, comprasProductoMes,
    presupuestoMes, gastableMes, gastableSemana, semanasRestantes, manual,
  };
}

// ── Filas priorizadas ─────────────────────────────────────────────────────────
// Urgencia de una alerta (0–100) y, de ahí, su nivel:
//   sisi       → o el puntaje es alto, o ya no hay nada de algo que rota.
//   importante → puntaje medio, o sin stock aunque casi no rote.
//   opcional   → puede esperar.
// Los dos casos de "ya no hay nada" son pisos del puntaje, no reglas aparte:
// así el nivel y el orden nunca se contradicen (ver `urgencia_compra.js`).
function urgenciaDe(a, coberturaObj) {
  const auto = !!a.auto;
  const stockUnidades = Number.isFinite(Number(a.stock_total_unidades))
    ? Number(a.stock_total_unidades)
    : (Number(a.stock) || 0);
  return puntajeUrgencia({
    diasCobertura: a.dias_cobertura,
    coberturaObjetivo: coberturaObj,
    stock: Number(a.stock) || 0,
    // Las variedades auto-detectadas no tienen mínimo cargado: el 2 que traen
    // es el umbral con el que se las detecta, no una decisión del dueño.
    stockMin: auto ? 0 : (Number(a.stock_min) || 0),
    sinStock: stockUnidades <= 0,
    frecuencia: Number(a.frecuencia) || 0,
    semanasConVenta: Number(a.semanas_con_venta) || 0,
    rankVolumen: Number(a.rank_volumen) || 0,
    rankMes: Number(a.rank_mes) || 0,
    rankReciente: Number(a.rank_reciente) || 0,
    diasConMov7: Number(a.dias_con_mov_7) || 0,
  });
}

// Fuentes de la lista: alertas activas (bajo mínimo / por agotarse) + candidatos
// por cobertura (rotan pero el stock no llega a los días objetivo — ej: las
// hojas que se gastan con cada impresión). Si un producto ya está en alerta
// (global o por variedad), manda la alerta.
//
// Regla de entrada: el stock mínimo manda. Un producto CON mínimo cargado (a
// nivel producto o en alguna variedad) solo figura cuando está por debajo — su
// alerta configurada —; si está bien no aparece, aunque el ritmo diga que
// conviene adelantar la compra. Un producto SIN mínimo figura solo si de
// verdad se vende (rota en la ventana) y el stock no cubre el horizonte.
function tieneMinimoConfigurado(p) {
  if (!p) return false;
  if (Number(p.stock_min) > 0) return true;
  const colores = Array.isArray(p.conjunto_colores) ? p.conjunto_colores : [];
  return colores.some(c => Number(c.stock_min) > 0);
}

function fuentesCompra(alertasBase, comprasCfg) {
  const dias = Number(comprasCfg.cobertura_dias_objetivo) || COBERTURA_DEFAULT;
  const out = [];
  for (const a of (alertasBase || [])) {
    // Variantes auto-detectadas (sin mínimo cargado) que casi no se venden:
    // no son compra pendiente, son ruido en la lista.
    if (a.auto && (Number(a.unidades_ventana) || 0) < MIN_ROTACION) continue;
    // Urgencia por ritmo de un producto que SÍ tiene mínimo y está por encima:
    // el mínimo que cargó el dueño manda, todavía no corresponde comprarlo.
    if (a.origen === 'ritmo' && tieneMinimoConfigurado(a.producto)) continue;
    out.push(a);
  }
  const vistos = new Set(out.map(a => String(a.doc_id)));
  for (const c of obtenerCandidatosCompra(dias)) {
    if (vistos.has(String(c.doc_id))) continue;
    if (tieneMinimoConfigurado(c.producto)) continue;   // el mínimo manda
    out.push(c);
  }
  return out;
}

// Arma las filas comprables: cantidad sugerida × costo, nivel de prioridad y la
// plata que se pierde si no se repone. Se ordena por nivel y, dentro del nivel,
// por pérdida en el horizonte (lo que más se mueve Y más descubierto está va
// primero). Filas sin costo cargado se marcan aparte (no se pueden presupuestar
// hasta cargarles el costo).
// Unidades por pack/rollo de un producto conjunto. Para una variedad usa su
// contenido propio si lo tiene; si no, el global del producto. 0 = no aplica.
function packSizeDe(p, variedad) {
  if (!p || !(p.es_conjunto === true || p.es_conjunto === 1)) return 0;
  if (variedad != null) {
    const c = (Array.isArray(p.conjunto_colores) ? p.conjunto_colores : [])
      .find(x => (x.color || '') === variedad);
    const propio = Number(c?.contenido) || 0;
    if (propio > 0) return propio;
  }
  return Number(p.conjunto_contenido) || 0;
}

// ── Stock real (réplica de la convención de notifications.js) ─────────────────
// Total en unidades sueltas de una variedad: packs × contenido + restante suelto.
// Sin contenido propio ni global, un pack vale 1 unidad (nunca 0: con 0 los
// packs enteros desaparecían del total).
function stockVariedadUnits(c, globalCont) {
  const u = Number(c.unidades) || 0, r = Number(c.restante) || 0;
  const propio = Number(c.contenido) || 0;
  const gl = Number(globalCont) || 0;
  const cc = propio > 0 ? propio : (gl > 0 ? gl : 1);
  return u * cc + r;
}
// Etiqueta del envase de un conjunto (rollo/pack/caja/...), en singular o plural.
function unidadConjunto(p, n) {
  const um = (p?.conjunto_unidad_medida || '').toLowerCase();
  if (um === 'metro' || um === 'metros') return n === 1 ? 'metro' : 'metros';
  const map = {
    rollo: ['rollo', 'rollos'], pack: ['pack', 'packs'], caja: ['caja', 'cajas'],
    bobina: ['bobina', 'bobinas'], bolsa: ['bolsa', 'bolsas'],
  };
  const par = map[(p?.conjunto_tipo || '').toLowerCase()] || ['pack', 'packs'];
  return n === 1 ? par[0] : par[1];
}
// Stock real de una fila, leído del producto del catálogo: para una variedad,
// sus packs + unidades sueltas; para un conjunto con variantes, el total real
// con el desglose por variante en el tooltip; para el resto, el stock plano.
function stockRealDe(r) {
  const p = r.producto;
  if (!p) return { texto: `${fmt(Math.max(0, r.stock), 0)} u.`, title: '', total: r.stock };
  const esConjunto = (p.es_conjunto === true || p.es_conjunto === 1);
  const colores = esConjunto && Array.isArray(p.conjunto_colores) ? p.conjunto_colores : [];
  const globalCont = Number(p.conjunto_contenido) || 0;
  if (r.esVariedad) {
    const c = colores.find(x => (x.color || '') === r.variedad) || null;
    const packs = Number(c?.unidades) || 0;
    const units = c ? stockVariedadUnits(c, globalCont) : (Number(r.stockUnits) || 0);
    const texto = `${fmt(packs, 0)} ${unidadConjunto(p, packs)}${units !== packs ? ` · ${fmt(units, 0)} u.` : ''}`;
    return { texto, title: '', total: units };
  }
  if (colores.length > 0) {
    const total = colores.reduce((s2, c) => s2 + stockVariedadUnits(c, globalCont), 0);
    const title = colores.map(c => {
      const packs = Number(c.unidades) || 0;
      return `${c.color || '(sin nombre)'}: ${fmt(packs, 0)} ${unidadConjunto(p, packs)} · ${fmt(stockVariedadUnits(c, globalCont), 0)} u.`;
    }).join('\n');
    return { texto: `${fmt(total, 0)} u. en ${colores.length} variante${colores.length === 1 ? '' : 's'}`, title, total };
  }
  if (esConjunto) {
    const tot = Number(p.conjunto_total) || 0;
    return { texto: `${fmt(tot, 0)} u.`, title: '', total: tot };
  }
  const st = Number(p.stock) || 0;
  return { texto: `${fmt(st, 0)} u.`, title: '', total: st };
}

// ── El mínimo cargado, a la vista ─────────────────────────────────────────────
// Pedido del 03/11/2026: "que en la lista aparezca el stock mínimo, así pongo
// directamente cuánto quiero comprar sin entrar al producto". Se lee del
// catálogo, en la misma unidad en la que se carga (packs o unidades, como lo
// decide notifications.js), y con el máximo al lado si hay uno.
//
// `sospechoso`: el mínimo de una variedad sin unidad elegida se lee en packs.
// Las Goma Eva tienen "15" (150 planchas) para colores que venden 9 en doce
// semanas: lo cargaron pensando en planchas. Se avisa, no se corrige solo: el
// dato es del dueño.
export const MIN_SOSPECHOSO_PACKS = 3;
export const MIN_SOSPECHOSO_VECES = 2;
export function minimoDeFila(r) {
  const p = r?.producto;
  if (!p) return null;
  if (r.esVariedad) {
    const c = (Array.isArray(p.conjunto_colores) ? p.conjunto_colores : [])
      .find(x => (x.color || '') === r.variedad);
    const min = Number(c?.stock_min) || 0;
    const max = Number(c?.stock_max) || 0;
    if (!(min > 0)) return { min: 0, texto: 'sin mínimo', title: 'Esta variedad no tiene mínimo cargado.', sospechoso: false };
    const cont = Number(r.packSize) || 0;
    const elegida = c.stock_min_um === 'pack' || c.stock_min_um === 'unidad' ? c.stock_min_um : '';
    const enPacks = (elegida || (cont > 1 ? 'pack' : 'unidad')) === 'pack' && cont > 1;
    const enUnidad = (n) => enPacks ? `${fmt(n, 0)} ${unidadConjunto(p, n)}` : `${fmt(n, 0)} u.`;
    const texto = `mín ${enUnidad(min)}${max > min ? ` · máx ${enUnidad(max)}` : ''}`;
    const vendido = Math.max(0, Number(r.unidades_historia) || 0);
    const sospechoso = enPacks && !elegida && min >= MIN_SOSPECHOSO_PACKS
      && min * cont > MIN_SOSPECHOSO_VECES * Math.max(vendido, 1);
    const lineas = [
      `Mínimo cargado: ${enUnidad(min)}${enPacks ? ` (${fmt(min * cont, 0)} u.)` : ''}`,
      max > min ? `Máximo cargado: ${enUnidad(max)}` : '',
    ];
    if (sospechoso) {
      lineas.push(
        `En las últimas doce semanas se vendieron ${fmt(vendido, 0)} u.: el mínimo pide ${fmt(min * cont, 0)}.`,
        `¿Eran ${fmt(min, 0)} unidades? En el Catálogo, en esta variedad, cambiá la unidad del mínimo a unidades.`,
      );
    }
    return { min, texto, title: lineas.filter(Boolean).join('\n'), sospechoso };
  }
  const min = Number(p.stock_min) || 0;
  const max = Number(p.stock_max) || 0;
  if (!(min > 0)) return { min: 0, texto: 'sin mínimo', title: 'Este producto no tiene mínimo cargado.', sospechoso: false };
  // En cajas o packs (el aviso del producto se configuró así), con las unidades
  // al lado: el stock de la fila va en unidades y "5 u." contra "mín 5 cajas"
  // parecía que sobraba.
  const minTxt = r.min_texto ? `${r.min_texto} (${fmt(min, 0)} u.)` : `${fmt(min, 0)} u.`;
  const maxTxt = max > min ? (r.max_texto || `${fmt(max, 0)} u.`) : '';
  return {
    min,
    texto: `mín ${minTxt}${maxTxt ? ` · máx ${maxTxt}` : ''}`,
    title: [`Mínimo cargado: ${minTxt}`, maxTxt ? `Máximo cargado: ${maxTxt}` : ''].filter(Boolean).join('\n'),
    sospechoso: false,
  };
}

// Clave de la marca "anotado en el cuaderno": por producto, o por variante si la
// fila es una variedad (se anotan por separado, cada color se consigue o no).
function keyAnotado(r) {
  return String(r.doc_id) + (r.esVariedad ? `|${r.variedad || ''}` : '');
}

function buildRows(alertas, comprasCfg) {
  const cobertura = Number(comprasCfg.cobertura_dias_objetivo) || COBERTURA_DEFAULT;
  const anotados = comprasCfg.anotados || {};
  const enEspera = comprasCfg.en_espera || {};
  const rows = [];
  for (const a of (alertas || [])) {
    const cost = Math.max(0, Number(a.producto?.costo) || 0);
    const precio = Math.max(0, Number(a.producto?.precio_venta ?? a.producto?.precio) || 0);
    const velDia = Number(a.vel_dia) || 0;
    const esVariedad = a.variedad != null;
    const packSize = packSizeDe(a.producto, esVariedad ? a.variedad : null);
    const stockUnits = Number.isFinite(Number(a.stock_total_unidades))
      ? Number(a.stock_total_unidades)
      : (Number(a.stock) || 0);

    let qty;
    let costRow = cost;
    if (esVariedad) {
      // Variedades: la cantidad va en PACKS/rollos (así se compran). El ritmo
      // por color (en unidades sueltas) dice cuántos packs cubren el horizonte;
      // el rango min/max configurado queda como piso. Sin max, volver a 2× min.
      let packsRango = Number(a.sugerencia) || 0;
      if (!(packsRango > 0)) {
        const min = Number(a.stock_min) || 0;
        // `a.stock` viene en packs equivalentes y puede ser fraccionario
        // (0,9 packs = 90 de 100) → se pide el envase entero.
        const stk = Math.max(0, Number(a.stock) || 0);
        packsRango = Math.ceil(Math.max(0, Math.max(min * 2, min + 1) - stk));
      }
      let packsRitmo = 0;
      if (velDia > 0 && packSize > 0) {
        packsRitmo = Math.ceil(Math.max(0, velDia * cobertura - stockUnits) / packSize);
      }
      qty = Math.max(packsRitmo, packsRango);
      // El costo del catálogo es por unidad suelta (misma convención que la
      // valorización de stock) → lo que se paga por pack = costo × contenido.
      if (packSize > 0 && cost > 0) costRow = cost * packSize;
    } else {
      qty = sugerirCantidad(velDia, a.stock, a.stock_min, cobertura);
      if (!(qty > 0)) qty = Number(a.sugerencia) || 0;
      // Conjuntos sin variedades se compran de a packs enteros → redondear arriba.
      if (qty > 0 && packSize > 1) qty = Math.ceil(qty / packSize) * packSize;
    }
    if (!(qty > 0)) continue;   // nada que reponer

    // Plata que se deja de facturar en el horizonte si no se repone: ritmo ×
    // precio × días descubiertos. Combina "se mueve mucho" con "se queda sin
    // stock ya": sin stock pierde el horizonte entero, con 25 días de cobertura
    // pierde solo los 5 del final.
    const diasCob = Number.isFinite(a.dias_cobertura) ? Math.max(0, a.dias_cobertura) : Infinity;
    const perdidaHorizonte = velDia * precio * Math.max(0, cobertura - Math.min(diasCob, cobertura));
    const urg = urgenciaDe(a, cobertura);

    const row = {
      doc_id: a.doc_id,
      nombre: a.nombre || '(sin nombre)',
      codigo: a.codigo || a.producto?.codigo || '',
      rubro: a.rubro || '',
      // Subrubro, proveedor y marca: por lo que se filtra la lista (y se ven
      // apagados debajo del rubro, así se sabe qué se está filtrando).
      sub_rubro: a.sub_rubro || a.producto?.sub_rubro || '',
      proveedor: a.producto?.proveedor || '',
      marca: a.marca || a.producto?.marca || '',
      urgente: !!a.urgente,
      critico: !!a.critico,
      // El puntaje y su cuenta abierta: el orden de la lista y el tooltip que
      // lo explica salen de acá.
      urgencia: urg.score,
      riesgo: urg.riesgo,
      peso_minimo: urg.peso_minimo,
      importancia: urg.importancia,
      rank_mes: urg.rank_mes,
      rank_reciente: urg.rank_reciente,
      rank_volumen: urg.rank_volumen,
      frecuencia: urg.frecuencia,
      semanas_con_venta: Number(a.semanas_con_venta) || 0,
      semanas_observadas: Number(a.semanas_observadas) || 0,
      tier: nivelPorPuntaje(urg.score),
      cobertura_texto: a.cobertura_texto || '',
      stock: Number(a.stock) || 0,
      stock_min: Number(a.stock_min) || 0,
      min_texto: a.min_texto || '',
      max_texto: a.max_texto || '',
      unidades_historia: Number(a.unidades_historia) || 0,
      esVariedad,
      variedad: esVariedad ? (a.variedad || '') : null,
      packSize,
      stockUnits,
      vel_dia: velDia,
      vel_semana: Number(a.vel_semana) || 0,
      // Las dos ventanas por separado, para explicar por qué está donde está.
      unidades_ventana: Number(a.unidades_ventana) || 0,
      ritmo_dias: Number(a.ritmo_dias) || 0,
      unidades_7: Number(a.unidades_7) || 0,
      dias_con_mov_7: Number(a.dias_con_mov_7) || 0,
      vel_dia_30: Number(a.vel_dia_30) || 0,
      vel_dia_7: Number(a.vel_dia_7) || 0,
      dias_cobertura: diasCob,
      perdidaSemana: velDia * 7 * precio,
      perdidaHorizonte,
      producto: a.producto || null,
      busca: '',   // texto normalizado por el que busca la lupa (se arma abajo)
      qty,
      cost: costRow,
      subtotal: qty * costRow,
      sinCosto: !(costRow > 0),
      qtyManual: false,
      fits: false,
      acumulado: 0,
      checked: false,
      registrado: false,
      anotado: null,
      enEspera: null,
    };
    row.enEspera = enEspera[keyAnotado(row)] || null;
    row.anotado = row.enEspera ? null : (anotados[keyAnotado(row)] || null);
    row.busca = textoBusquedaCompra(row);
    rows.push(row);
  }
  // Del más urgente de comprar al menos urgente. Como el nivel sale del mismo
  // puntaje, ordenar por urgencia deja los tres niveles agrupados y en orden.
  rows.sort(compararUrgencia);
  return rows;
}

// ── Lo que entra a la lista por la ÉPOCA del año ──────────────────────────────
// Un producto puede estar en la lista de compras por tres motivos distintos, y
// el dueño necesita distinguirlos de un vistazo: porque se está acabando,
// porque cayó debajo del mínimo… o porque se viene la fecha en la que vuela.
// Lo tercero es lo que agrega esto (pedido del 21/09/2026, después del 6 de
// septiembre: "vendimos cinta amarilla, limpia pipa amarillo, un montón de
// cosas amarillas" y no estaba previsto).
//
// Las recomendaciones salen de `temporadas.js`. Acá se hacen dos cosas:
//   · a lo que YA está en la lista se le pega la marca de la fecha, y si por la
//     fecha urge más de lo que urgía, sube;
//   · lo que no estaba entra como fila nueva, con la cantidad que falta para
//     llegar a la fecha con lo mismo que se vendió la vez pasada.
function normClave(s) {
  return String(s ?? '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Clave de cruce entre una recomendación y una fila: producto + variedad. */
function claveFila(docId, variedad) {
  return `${String(docId ?? '')}|${normClave(variedad)}`;
}

/** El nombre tal cual está escrito en el catálogo para una variedad que las
 *  ventas guardaron normalizada ("amarillo patito" → "Amarillo Patito"). */
function variedadDelCatalogo(producto, color) {
  const c = normClave(color);
  if (!c) return null;
  const colores = Array.isArray(producto?.conjunto_colores) ? producto.conjunto_colores : [];
  const hit = colores.find(x => normClave(x.color) === c);
  return hit ? (hit.color || '') : null;
}

// Mezcla las recomendaciones de época con las filas que ya venían. Devuelve las
// filas nuevas que hay que agregar (las existentes se modifican en el lugar).
function aplicarTemporadas(rows, recomendaciones, comprasCfg) {
  const anotados = comprasCfg.anotados || {};
  const enEspera = comprasCfg.en_espera || {};
  const porClave = new Map();
  for (const r of rows) porClave.set(claveFila(r.doc_id, r.variedad), r);

  const nuevas = [];
  for (const rec of (recomendaciones || [])) {
    const prod = rec.producto;
    if (!prod) continue;
    const variedad = variedadDelCatalogo(prod, rec.color);
    const existente = porClave.get(claveFila(rec.docId, variedad));
    if (existente) {
      // Ya estaba en la lista por otro motivo: se le suma el dato de la fecha.
      // La urgencia sube sólo si la época apura más que lo que ya la traía, así
      // nada de lo que hoy se está por agotar queda tapado por una fecha lejana.
      existente.temporada = rec.temporada;
      existente.temporada_empuje = rec.empuje;
      existente.temporada_esperado = rec.esperado;
      existente.temporada_faltan = rec.faltan;
      existente.temporada_por_pista = !!rec.porPista;
      existente.temporada_a_mano = !!rec.aMano;
      existente.temporada_por_mano = !!rec.porMano;
      existente.temporada_estacion = rec.estacion || null;
      existente.temporada_urgencia = rec.urgencia;
      if (rec.urgencia > existente.urgencia) {
        existente.urgencia = rec.urgencia;
        existente.tier = nivelPorPuntaje(rec.urgencia);
        existente.porTemporada = true;
      }
      continue;
    }

    // No estaba: entra por la fecha y nada más.
    const esVariedad = variedad != null;
    const packSize = packSizeDe(prod, esVariedad ? variedad : null);
    const costoUnidad = Math.max(0, Number(prod.costo) || 0);
    const faltanUnidades = Math.max(0, Number(rec.faltan) || 0);
    let qty, costRow = costoUnidad;
    if (esVariedad && packSize > 0) {
      qty = Math.ceil(faltanUnidades / packSize);
      if (costoUnidad > 0) costRow = costoUnidad * packSize;
    } else {
      qty = Math.ceil(faltanUnidades);
      if (qty > 0 && packSize > 1) qty = Math.ceil(qty / packSize) * packSize;
    }
    // Lo que el dueño agregó a mano se muestra aunque hoy tenga stock de sobra:
    // lo puso él para verlo, y la cantidad la decide él. El resto, si no falta
    // nada, no tiene por qué ocupar un renglón.
    if (!(qty > 0)) {
      if (!rec.aMano) continue;
      qty = 1;
    }

    const row = {
      doc_id: rec.docId,
      nombre: prod.nombre || rec.nombre || '(sin nombre)',
      codigo: prod.codigo || '',
      rubro: prod.rubro || '',
      sub_rubro: prod.sub_rubro || '',
      proveedor: prod.proveedor || '',
      marca: prod.marca || '',
      urgente: false,
      critico: rec.stock <= 0,
      urgencia: rec.urgencia,
      riesgo: 0,
      importancia: 0,
      rank_mes: 0,
      rank_reciente: 0,
      rank_volumen: 0,
      frecuencia: 0,
      semanas_con_venta: 0,
      semanas_observadas: 0,
      tier: nivelPorPuntaje(rec.urgencia),
      // Sin texto de cobertura: este producto no está en la lista porque se
      // agote, y poner "se agota en X días" al lado de la fecha confunde los
      // dos motivos, que es justo lo que había que separar.
      cobertura_texto: '',
      stock: esVariedad && packSize > 0 ? rec.stock / packSize : rec.stock,
      stock_min: 0,
      esVariedad,
      variedad: esVariedad ? variedad : null,
      packSize,
      stockUnits: rec.stock,
      vel_dia: 0,
      vel_semana: 0,
      unidades_ventana: 0,
      ritmo_dias: 0,
      unidades_7: 0,
      dias_con_mov_7: 0,
      vel_dia_30: 0,
      vel_dia_7: 0,
      dias_cobertura: Infinity,
      perdidaSemana: 0,
      perdidaHorizonte: 0,
      producto: prod,
      busca: '',
      qty,
      cost: costRow,
      subtotal: qty * costRow,
      sinCosto: !(costRow > 0),
      qtyManual: false,
      fits: false,
      acumulado: 0,
      checked: false,
      registrado: false,
      anotado: null,
      enEspera: null,
      porTemporada: true,
      temporada: rec.temporada,
      temporada_empuje: rec.empuje,
      temporada_esperado: rec.esperado,
      temporada_faltan: rec.faltan,
      temporada_por_pista: !!rec.porPista,
      temporada_a_mano: !!rec.aMano,
      temporada_por_mano: !!rec.porMano,
      temporada_estacion: rec.estacion || null,
      temporada_urgencia: rec.urgencia,
    };
    row.enEspera = enEspera[keyAnotado(row)] || null;
    row.anotado = row.enEspera ? null : (anotados[keyAnotado(row)] || null);
    row.busca = textoBusquedaCompra(row);
    nuevas.push(row);
    porClave.set(claveFila(row.doc_id, row.variedad), row);
  }
  // La cobertura objetivo no entra en la cuenta de estas filas a propósito: lo
  // que manda es cuánto se vende en la fecha, no el horizonte de compra normal.
  return nuevas;
}

// Cantidad sugerida para cubrir `dias` días de venta (respeta el stock_min).
// Variedades: packs para cubrir el horizonte según su ritmo por color; sin
// ritmo/contenido conocido, mantiene la cantidad del rango configurado.
// Conjuntos sin variedades: redondeo a packs enteros.
function qtyADias(r, dias) {
  if (r.esVariedad) {
    if (r.packSize > 0 && r.vel_dia > 0) {
      const faltan = Math.max(0, r.vel_dia * dias - r.stockUnits);
      return Math.ceil(faltan / r.packSize);
    }
    return r.qty;
  }
  let q = sugerirCantidad(r.vel_dia, r.stock, r.stock_min, dias);
  if (q > 0 && r.packSize > 1) q = Math.ceil(q / r.packSize) * r.packSize;
  return q;
}

// Asigna el presupuesto en dos pasadas:
//   1. Lo SÍ O SÍ entra completo. Si a la cobertura objetivo no alcanza, se
//      achica la cobertura (hasta un piso de 7 días) antes de dejar afuera un
//      solo producto imprescindible. Cantidades editadas a mano se respetan.
//   2. Con lo que sobra se marca el resto en orden de prioridad: lo que entra,
//      entra, aunque haya algo más caro antes que no entró (relleno greedy).
//      Excepción: si ni lo SÍ O SÍ entró completo, no se gasta en niveles
//      menores — esa plata es de los imprescindibles.
// Deja en cada fila subtotal / fits / acumulado y devuelve corte + totales para
// los avisos.
//
// Lo que está "en espera" (el proveedor no lo tiene) no se puede comprar: no
// entra en el reparto y la plata queda para lo que sigue en la lista.
function asignarPresupuesto(rows, budget, coberturaObj) {
  const sisi = rows.filter(r => r.tier === 'sisi' && !r.sinCosto && !r.registrado && !r.enEspera);
  const costoSisiA = dias => sisi.reduce((t, r) => t + (r.qtyManual ? r.qty : qtyADias(r, dias)) * r.cost, 0);

  const costoSisiObjetivo = costoSisiA(coberturaObj);
  let diasUsados = coberturaObj;
  if (sisi.length && costoSisiObjetivo > budget) {
    diasUsados = MIN_COBERTURA_DIAS;
    for (let d = coberturaObj - 1; d > MIN_COBERTURA_DIAS; d--) {
      if (costoSisiA(d) <= budget) { diasUsados = d; break; }
    }
  }
  for (const r of sisi) {
    if (!r.qtyManual) r.qty = qtyADias(r, diasUsados);
  }
  const costoSisiUsado = costoSisiA(diasUsados);
  const sisiCorto = costoSisiUsado > budget;

  let running = 0;
  rows.forEach(r => {
    r.subtotal = r.qty * r.cost;
    r.fits = false;
    if (r.sinCosto || r.registrado || r.enEspera || !(r.subtotal > 0)) { r.acumulado = running; return; }
    const bloqueado = sisiCorto && r.tier !== 'sisi';
    if (!bloqueado && running + r.subtotal <= budget) {
      running += r.subtotal;
      r.fits = true;
    }
    r.acumulado = running;
  });
  return {
    totalFit: running,
    diasUsados,
    degradado: sisi.length > 0 && diasUsados < coberturaObj,
    costoSisiUsado,
    costoSisiObjetivo,
    sisiCorto,
  };
}

// ── Estado del módulo ─────────────────────────────────────────────────────────
let _db = null;
let _state = null;

export async function renderCentroCompras(container, db) {
  _db = db;
  cerrarDropdown();   // un panel abierto de la visita anterior no puede quedar colgado
  cerrarMenuTemporada();
  ocultarTip();
  // Shell sincrónico (cancela el skeleton diferido de main.js y da feedback ya).
  container.innerHTML = shellHtml();

  const ym = hoyAR().slice(0, 7);
  let alertas, balCfg, diasDoc, comprasCfg, temporadas;
  try {
    [alertas, balCfg, diasDoc, comprasCfg, temporadas] = await Promise.all([
      refrescarAlertas({ silent: true }),
      loadBalanceConfig(db),
      loadDiasMes(db, ym),
      loadComprasConfig(db),
      // El estudio de épocas es UN documento. Si nunca se hizo vuelve null y la
      // página funciona igual: aparece el cartel para hacerlo.
      cargarEstudio(db).catch(e => {
        console.warn('[centro_compras] no se pudo leer el estudio de épocas:', e);
        return { estudio: null, vigente: false, motivo: null };
      }),
    ]);
  } catch (e) {
    console.error('[centro_compras] error cargando datos:', e);
    // Si #cc-root ya no está, el usuario navegó a otra página mientras cargaba:
    // no pisar el contenido de esa página con nuestro error.
    const host = container.querySelector('#cc-root');
    if (host) host.innerHTML = `<div class="empty-state"><span class="material-icons">error_outline</span>
      <p>No se pudieron cargar los datos. Reintentá.</p></div>`;
    return;
  }

  comprasCfg = comprasCfg || {};
  const budget = computeBudget(balCfg || {}, diasDoc, comprasCfg, ym);
  const rows = buildRows(fuentesCompra(alertas, comprasCfg), comprasCfg);
  // Filtros y búsqueda de la última visita en esta pestaña: al ir al Catálogo
  // a corregir una ficha y volver, la lista sigue acotada a lo mismo.
  const guardado = leerFiltrosGuardados();

  _state = {
    ym,
    alertasBase: alertas,
    balCfg: balCfg || {},
    diasDoc: diasDoc || { ym, dias: {} },
    comprasCfg,
    budget,
    rows,
    period: 'mes',        // 'mes' | 'semana'
    filtroAnotados: false,   // true = la tabla muestra solo lo marcado "en el cuaderno"
    filtroEnEspera: false,   // true = la tabla muestra solo lo que está en espera del proveedor
    cuadernoFecha: '',       // con el cuaderno filtrado: día de anotado elegido (YYYY-MM-DD) o '' = todos
    busqueda: guardado.busqueda,   // texto del buscador de la lista (se filtra sin acentos)
    filtros: guardado.filtros,     // rubro / subrubro / proveedor / marca / nivel elegidos
    topeManual: null,
    medio: fuenteValida(comprasCfg.medio_default),
    proveedor: comprasCfg.proveedor_default || '',
    fecha: hoyAR(),
    ajustesOpen: false,
    // Lo que se viene por almanaque + lo que el sistema aprendió de las ventas
    // viejas sobre esas fechas.
    estudio: temporadas?.estudio || null,
    ajustes: temporadas?.ajustes || {},   // lo que el dueño corrigió a mano
    buscarFecha: '',                      // texto del buscador de "agregar a esta fecha"
    verSacados: '',                       // id de la fecha cuyo listado de sacados está desplegado
    estudioVigente: !!temporadas?.vigente,
    proximas: [],
    estudiando: false,
    temporadaFiltro: '',     // id de la fecha por la que está filtrada la lista
    fechasOpen: false,       // panel "Próximas fechas" desplegado
    fechasAbiertas: [],      // fechas lejanas que el dueño pidió ver igual
  };
  mezclarTemporadas();

  const root = container.querySelector('#cc-root');
  if (!root) return;   // navegaron a otra página mientras cargaban los datos
  root.innerHTML = pageHtml();
  bindEvents(root);
  recalc(true);
  // Sin el historial de ventas la lista sale incompleta: lo que falta no
  // salió de la lista, todavía no llegó. Se limpia cuando llegue.
  if (ritmoConHistoria()) { limpiarAnotadosViejos(); limpiarEsperasTerminadas(); }
  paintAvisoCuaderno();
  refrescarCuadernoSemanal();
  if (!ritmoConHistoria()) rehacerCuandoLlegueElHistorial();

  // Se llegó acá desde el aviso "se viene tal fecha": abrir esa fecha con todo
  // lo suyo, que es lo que el dueño fue a buscar al tocar el aviso.
  const pedida = window.__ccAbrirFecha;
  if (pedida) {
    window.__ccAbrirFecha = null;
    _state.fechasOpen = true;
    abrirFecha(pedida);
    // Acomodar la vista es lo último y lo menos importante: si falla no puede
    // llevarse puesta la pantalla entera, que es lo que el dueño vino a ver.
    try { document.getElementById('cc-fechas')?.scrollIntoView?.({ block: 'nearest' }); } catch (_) {}
  }

  // El estudio se rehace solo si está viejo o no conoce alguna fecha. Va
  // después de pintar: la pantalla se usa con el estudio guardado mientras
  // tanto y se actualiza cuando termina.
  if (temporadas?.motivo) {
    if (ventasEnMemoria()) estudiarEpocas({ auto: true });
    else estudiarCuandoLleguenLasVentas();
  }
}

/**
 * La lista se armó con los últimos renglones (el historial todavía no había
 * llegado, pasa al entrar apenas se inicia sesión). Cuando llega, se rehace una
 * vez con las doce semanas: sin eso, lo que se vende siempre no se distingue de
 * lo que se vendió ayer hasta tocar Actualizar.
 */
let _esperaHistorial = null;
function rehacerCuandoLlegueElHistorial() {
  if (_esperaHistorial) return;
  _esperaHistorial = onStoreChange(async col => {
    if (col !== 'ventas_por_dia' || !peekCacheValue('historial:ventas_dia:v3')?.length) return;
    _esperaHistorial?.();
    _esperaHistorial = null;
    if (!document.getElementById('cc-root') || !_state) return;   // ya se fueron de la pantalla
    try {
      const alertas = await refrescarAlertas({ silent: true });
      if (!document.getElementById('cc-root')) return;
      const s = _state;
      s.alertasBase = alertas;
      s.rows = buildRows(fuentesCompra(alertas, s.comprasCfg), s.comprasCfg);
      mezclarTemporadas();
      recalc(true);
      limpiarAnotadosViejos();
      limpiarEsperasTerminadas();
    } catch (e) {
      console.warn('[centro_compras] no se pudo rehacer la lista con el historial:', e);
    }
  });
}

/**
 * Espera a que el store traiga las ventas y recién ahí estudia.
 *
 * Entrando apenas se inicia sesión, las ventas todavía no llegaron (o lo que
 * hay es el snapshot de la sesión anterior). Sin esperar, ese día no se
 * estudiaba. El Centro de Compras pide `ventas_por_dia` al entrar, así que el
 * aviso del store llega siempre. Si mientras tanto se van a otra pantalla, el
 * estudio se hace igual y queda guardado: no depende de que se vea.
 */
let _esperaVentas = null;
function estudiarCuandoLleguenLasVentas() {
  if (_esperaVentas) return;   // ya hay una espera en curso
  _esperaVentas = onStoreChange(col => {
    if (col !== 'ventas_por_dia' || !ventasEnMemoria()) return;
    _esperaVentas?.();
    _esperaVentas = null;
    estudiarEpocas({ auto: true });
  });
}

/**
 * Las ventas que el store ya tiene, o null si todavía no están listas.
 *
 * El listener de `ventas_por_dia` cubre desde la fecha de inicio del negocio,
 * que es todo lo que el estudio necesita. Al arrancar el store se rellena con
 * el snapshot de la sesión anterior (`isHydrated`): con eso no se estudia,
 * porque le faltan los días que pasaron desde entonces.
 */
function ventasEnMemoria() {
  if (isHydrated('historial:ventas_dia:v3')) return null;
  const items = peekCacheValue('historial:ventas_dia:v3');
  return Array.isArray(items) && items.length ? items : null;
}

// ── Época: calcular y mezclar con la lista ────────────────────────────────────
// Se llama al entrar, al actualizar y después de rehacer el estudio. El catálogo
// sale de la cache que acaba de llenar `refrescarAlertas` (el mismo listener del
// store: no agrega lecturas), y el ritmo de venta, de las ventanas que
// notifications.js ya computó para las alertas.
function mezclarTemporadas() {
  const s = _state;
  s.proximas = [];
  try {
    const productos = peekCacheValue('catalogo:all') || [];
    if (!productos.length) return;
    const { proximas, recomendaciones } = recomendacionesDeTemporada({
      estudio: s.estudio,
      productos,
      ventanas: obtenerVentanasVenta(),
      hoy: hoyAR(),
      // Las fechas lejanas que el dueño abrió a mano desde "Próximas fechas".
      extraIds: s.fechasAbiertas,
      ajustes: s.ajustes,
    });
    s.proximas = proximas;
    const nuevas = aplicarTemporadas(s.rows, recomendaciones, s.comprasCfg);
    if (nuevas.length) s.rows.push(...nuevas);
    // El orden se rearma entero: las filas nuevas y las que subieron por la
    // fecha tienen que quedar en su lugar.
    s.rows.sort(compararUrgencia);
  } catch (e) {
    console.warn('[centro_compras] no se pudieron calcular las épocas:', e);
  }
}

// Rehace el estudio con las ventas que el panel ya tiene en memoria; si no
// están, las lee de Firestore (36.000 renglones). Se dispara solo al entrar
// cuando lo guardado está viejo (`auto`) o a mano con el botón.
async function estudiarEpocas({ auto = false } = {}) {
  const s = _state;
  if (s.estudiando) return;
  const items = ventasEnMemoria();
  // Solo no se sale a leer 36.000 renglones: si las ventas no están en
  // memoria, queda para la próxima vez que se entre.
  if (auto && !items) return;
  s.estudiando = true;
  paintTemporadas();
  try {
    const productos = peekCacheValue('catalogo:all') || [];
    s.estudio = await rehacerEstudio(_db, { productos, items });
    s.estudioVigente = true;
    // Si mientras estudiaba se fueron a otra pantalla, lo nuevo ya quedó
    // guardado y se ve la próxima vez: no hay nada que repintar.
    if (!document.getElementById('cc-root')) return;
    // Las filas que habían entrado por época se rehacen desde cero: con el
    // estudio nuevo pueden ser otras.
    s.rows = buildRows(fuentesCompra(s.alertasBase, s.comprasCfg), s.comprasCfg);
    mezclarTemporadas();
    recalc(true);
  } catch (e) {
    console.error('[centro_compras] estudiar épocas:', e);
    // Solo, falla en silencio: la pantalla sigue con el estudio que tenía y
    // lo intenta de nuevo la próxima vez. Un cartel de error por algo que
    // nadie pidió es ruido.
    if (auto) return;
    await alertDialog({
      title: 'No se pudo estudiar',
      message: 'No se pudieron leer las ventas para estudiar las fechas. Revisá la conexión e intentá de nuevo.',
      type: 'error',
    });
  } finally {
    s.estudiando = false;
    paintTemporadas();
  }
}

// ── Corregir a mano qué va en cada fecha ──────────────────────────────────────
// El sistema mide y adivina; el que atiende el mostrador sabe cosas que no
// están en ningún dato. Lo que se corrige acá gana sobre lo calculado y queda
// para las próximas veces: es lo único del almanaque que no se recalcula.

/** Aplica el cambio en memoria, repinta y guarda. Si el guardado falla, avisa
 *  y vuelve atrás: no puede quedar en pantalla algo que no se guardó. */
async function guardarAjuste(idFecha, clave, accion, datos) {
  const s = _state;
  const antes = JSON.parse(JSON.stringify(s.ajustes || {}));
  const aj = s.ajustes[idFecha] || { suma: {}, saca: {} };
  const suma = { ...(aj.suma || {}) };
  const saca = { ...(aj.saca || {}) };
  if (accion === 'sacar') { saca[clave] = true; delete suma[clave]; }
  else if (accion === 'sumar') { suma[clave] = datos; delete saca[clave]; }
  else { delete suma[clave]; delete saca[clave]; }
  s.ajustes = { ...s.ajustes, [idFecha]: { suma, saca } };

  // Recalcular la lista entera: un producto agregado puede no estar todavía.
  s.rows = buildRows(fuentesCompra(s.alertasBase, s.comprasCfg), s.comprasCfg);
  mezclarTemporadas();
  recalc(false);

  try {
    if (accion === 'borrar') await borrarAjusteManual(_db, idFecha, clave);
    else await guardarAjusteManual(_db, idFecha, clave, { accion, datos });
  } catch (e) {
    console.error('[centro_compras] guardar ajuste de fecha:', e);
    s.ajustes = antes;
    s.rows = buildRows(fuentesCompra(s.alertasBase, s.comprasCfg), s.comprasCfg);
    mezclarTemporadas();
    recalc(false);
    await alertDialog({
      title: 'No se pudo guardar',
      message: 'El cambio no llegó a la nube. Revisá la conexión e intentá de nuevo.',
      type: 'error',
    });
  }
}

function sacarDeFecha(i) {
  const r = _state.rows[i];
  if (!r || !r.temporada) return;
  guardarAjuste(r.temporada.id, claveProducto(r.producto?.nombre || r.nombre, r.variedad || ''), 'sacar');
}

function sumarAFecha(idFecha, clave, nombre) {
  if (!idFecha || !clave) return;
  const [n, c] = String(clave).split('||');
  _state.buscarFecha = '';
  guardarAjuste(idFecha, clave, 'sumar', { n: n || nombre, c: c || '' });
}

function devolverAFecha(idFecha, clave) {
  if (!idFecha || !clave) return;
  guardarAjuste(idFecha, clave, 'borrar');
}

// ── Marca "ya lo anoté en el cuaderno" ────────────────────────────────────────
// El dueño lleva la lista de compras en un cuaderno de papel. La marca dice "este
// ya está en el cuaderno": la fila queda resaltada y NO se saca de la lista (si
// el proveedor no lo tiene, el faltante sigue vivo semanas). Queda guardada en
// control_config/compras, así se ve igual desde cualquier PC.
/**
 * La fila se va viendo hacia el cuaderno antes de que la tabla se reacomode.
 *
 * Sin esto el producto se esfuma: la tabla se repinta entera y la fila
 * reaparece cientos de filas más abajo, fuera de la pantalla. En una lista de
 * mil y pico, el dueño toca el cuaderno y lo que ve es que algo desapareció.
 *
 * Un cuarto de segundo alcanza para entender que se fue para abajo y no molesta
 * al que ya lo sabe y va marcando de a varios seguidos. Con las animaciones
 * apagadas en el sistema no se espera nada: el repintado sale igual de bien,
 * sólo que instantáneo.
 */
function verLaFilaIrse(i) {
  const fila = document.querySelector(`#cc-tbody tr[data-idx="${i}"]`);
  if (!fila) return Promise.resolve();
  try {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return Promise.resolve();
  } catch (_) { /* sin matchMedia (jsdom): se anima igual, no molesta a nadie */ }
  fila.classList.add('cc-row-yendose');
  return new Promise(listo => {
    let cerrado = false;
    const terminar = () => { if (!cerrado) { cerrado = true; listo(); } };
    // El `transitionend` puede no llegar (la fila se saca antes, la pestaña
    // está en segundo plano): el plazo lo cierra igual, así el repintado nunca
    // queda colgado esperando un evento.
    fila.addEventListener('transitionend', terminar, { once: true });
    setTimeout(terminar, 260);
  });
}

async function toggleAnotado(i) {
  const s = _state;
  const r = s.rows[i];
  if (!r) return;
  const k = keyAnotado(r);
  r.anotado = r.anotado ? null : hoyAR();
  const mapa = { ...(s.comprasCfg.anotados || {}) };
  if (r.anotado) mapa[k] = r.anotado; else delete mapa[k];
  s.comprasCfg = { ...s.comprasCfg, anotados: mapa };
  // Anotarlo es que se consiguió: si estaba en espera, deja de estarlo.
  const salioDeEspera = !!(r.anotado && r.enEspera);
  const cambios = { anotados: { [k]: r.anotado ? r.anotado : deleteField() } };
  if (salioDeEspera) {
    r.enEspera = null;
    const espera = { ...(s.comprasCfg.en_espera || {}) };
    delete espera[k];
    s.comprasCfg = { ...s.comprasCfg, en_espera: espera };
    cambios.en_espera = { [k]: deleteField() };
  }
  if (r.anotado) await verLaFilaIrse(i);
  if (salioDeEspera) reasignarPresupuesto();
  else { paintTable(); paintResumen(); }
  try {
    await saveComprasConfig(_db, cambios);
  } catch (e) {
    console.warn('[centro_compras] no se pudo guardar la marca de anotado:', e);
  }
}

// ── Marca "en espera" ─────────────────────────────────────────────────────────
// Pedido del dueño (16/11/2026): hay productos que el proveedor no consigue o no
// tiene, y pueden tardar semanas en volver. No se pueden borrar (van a volver a
// entrar), pero ocupaban los primeros lugares de la lista y se comían la plata
// del presupuesto. En espera, el producto baja a su propio bloque al fondo, en
// naranja, y deja de contar en el presupuesto: la plata pasa a lo que sigue.
// Es una marca distinta de la del cuaderno: anotado = lo voy a comprar; en
// espera = no lo puedo comprar todavía. Una saca a la otra.
// Se va sola cuando se registra la compra, cuando el producto sale de la lista
// porque volvió a entrar stock, o el día del refresco semanal (lunes por
// defecto): lo pausado antes de ese día vuelve a la lista para revisarlo de
// nuevo con el proveedor (pedido del 25/11/2026).
async function toggleEnEspera(i) {
  const s = _state;
  const r = s.rows[i];
  if (!r || r.registrado) return;
  const k = keyAnotado(r);
  r.enEspera = r.enEspera ? null : hoyAR();
  const espera = { ...(s.comprasCfg.en_espera || {}) };
  if (r.enEspera) espera[k] = r.enEspera; else delete espera[k];
  s.comprasCfg = { ...s.comprasCfg, en_espera: espera };
  const cambios = { en_espera: { [k]: r.enEspera ? r.enEspera : deleteField() } };
  if (r.enEspera) {
    r.checked = false;
    if (r.anotado) {
      r.anotado = null;
      const mapa = { ...(s.comprasCfg.anotados || {}) };
      delete mapa[k];
      s.comprasCfg = { ...s.comprasCfg, anotados: mapa };
      cambios.anotados = { [k]: deleteField() };
    }
    await verLaFilaIrse(i);
  }
  reasignarPresupuesto();
  try {
    await saveComprasConfig(_db, cambios);
  } catch (e) {
    console.warn('[centro_compras] no se pudo guardar la marca de en espera:', e);
  }
}

// Vuelve a repartir la plata sin pisar lo que el dueño tildó o destildó a mano:
// solo cambia la tilde de las filas que entraron o salieron del presupuesto.
function reasignarPresupuesto() {
  const s = _state;
  const antes = s.rows.map(r => r.fits);
  s.alloc = asignarPresupuesto(s.rows, budgetActivo(), coberturaObjetivo());
  s.rows.forEach((r, j) => { if (r.fits !== antes[j]) r.checked = r.fits; });
  recalc(false);
}

// La espera termina cuando el producto sale de la lista: volvió a entrar
// stock. Si la lista vino vacía no se toca nada (puede ser que no cargó).
function limpiarEsperasTerminadas() {
  const s = _state;
  const mapa = s.comprasCfg.en_espera || {};
  const claves = Object.keys(mapa);
  if (!claves.length || !s.rows.length) return;
  const vivos = new Set(s.rows.map(keyAnotado));
  const borrar = claves.filter(k => !vivos.has(k));
  if (!borrar.length) return;
  const nuevo = { ...mapa };
  const partial = {};
  for (const k of borrar) { delete nuevo[k]; partial[k] = deleteField(); }
  s.comprasCfg = { ...s.comprasCfg, en_espera: nuevo };
  saveComprasConfig(_db, { en_espera: partial })
    .catch(e => console.warn('[centro_compras] limpiar esperas terminadas:', e));
}

// Limpieza silenciosa: marcas de productos que ya no figuran en la lista (se
// repusieron o dejaron de rotar) se borran pasados ANOTADO_CADUCA_DIAS. Las de
// productos que siguen en la lista no se tocan nunca.
function limpiarAnotadosViejos() {
  const s = _state;
  const mapa = s.comprasCfg.anotados || {};
  const claves = Object.keys(mapa);
  // Lista vacía = no cargó (catálogo o alertas), no "nada para comprar":
  // borraría todos los anotados viejos.
  if (!claves.length || !s.rows.length) return;
  const vivos = new Set(s.rows.map(keyAnotado));
  const limite = new Date(Date.now() - ANOTADO_CADUCA_DIAS * 86400000)
    .toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  const borrar = claves.filter(k => !vivos.has(k) && String(mapa[k] || '') < limite);
  if (!borrar.length) return;
  const nuevo = { ...mapa };
  const partial = {};
  for (const k of borrar) { delete nuevo[k]; partial[k] = deleteField(); }
  s.comprasCfg = { ...s.comprasCfg, anotados: nuevo };
  saveComprasConfig(_db, { anotados: partial })
    .catch(e => console.warn('[centro_compras] limpiar anotados viejos:', e));
}

// ── Refresco semanal del cuaderno ─────────────────────────────────────────────
// Lo anotado o en espera desde antes del día de refresco que sigue faltando se
// desmarca y vuelve a su lugar en la lista (ver `cuaderno_refresco.js`). Se hace en una transacción
// contra el documento recién leído: con varias PCs abiertas el lunes, la
// primera lo hace y las demás ven que ya está, y una marca puesta hoy en otra
// pestaña no se pierde por una copia vieja de la config.
// Si el panel arrancó sin conexión (pasa: "Could not reach Cloud Firestore
// backend"), la transacción falla y la pantalla queda con la copia vieja del
// cuaderno. Se reintenta solo, cada vez más espaciado, mientras siga abierta.
const REINTENTOS_CUADERNO_MS = [15000, 30000, 60000, 120000];

async function refrescarCuadernoSemanal(intento = 0) {
  const s = _state;
  if (!s) return;
  const hoy = hoyAR();
  const enLista = new Set(s.rows.filter(r => !r.registrado).map(keyAnotado));
  const local = planRefrescoCuaderno({
    anotados: s.comprasCfg.anotados, enEspera: s.comprasCfg.en_espera, enLista, hoyYmd: hoy,
    dia: diaDeRefresco(s.comprasCfg), refrescadoHasta: s.comprasCfg.cuaderno_refrescado,
  });
  if (!local.corte) return;
  const ref = doc(_db, 'control_config', 'compras');
  let cfg;
  try {
    cfg = await runTransaction(_db, async (tx) => {
      const snap = await tx.get(ref);
      const actual = snap.exists() ? (snap.data() || {}) : {};
      const plan = planRefrescoCuaderno({
        anotados: actual.anotados, enEspera: actual.en_espera, enLista, hoyYmd: hoy,
        dia: diaDeRefresco(actual), refrescadoHasta: actual.cuaderno_refrescado,
      });
      if (!plan.corte) return actual;   // otra PC ya lo hizo esta semana
      const borrar = {};
      for (const k of Object.keys(plan.desmarcar)) borrar[k] = deleteField();
      const borrarEspera = {};
      for (const k of Object.keys(plan.despausar)) borrarEspera[k] = deleteField();
      const registro = {
        corte: plan.corte, cuando: new Date().toISOString(),
        claves: plan.desmarcar, esperas: plan.despausar, visto: false,
      };
      const cambios = {
        anotados: borrar, cuaderno_refrescado: plan.corte, cuaderno_desmarcados: registro,
        updatedAt: serverTimestamp(),
      };
      if (Object.keys(borrarEspera).length) cambios.en_espera = borrarEspera;
      tx.set(ref, cambios, { merge: true });
      const anotados = { ...(actual.anotados || {}) };
      for (const k of Object.keys(plan.desmarcar)) delete anotados[k];
      const enEspera = { ...(actual.en_espera || {}) };
      for (const k of Object.keys(plan.despausar)) delete enEspera[k];
      return {
        ...actual, anotados, en_espera: enEspera,
        cuaderno_refrescado: plan.corte, cuaderno_desmarcados: registro,
      };
    });
  } catch (e) {
    console.warn('[centro_compras] refrescar el cuaderno:', e);
    const espera = REINTENTOS_CUADERNO_MS[intento];
    if (espera) setTimeout(() => { if (_state === s) refrescarCuadernoSemanal(intento + 1); }, espera);
    return;
  }
  invalidateComprasConfig();
  if (_state !== s) return;   // se fue de la página mientras tanto
  aplicarMarcasDelCuaderno(cfg);
}

// Deja en la pantalla las marcas que dice la config (después del refresco o de
// deshacerlo).
function aplicarMarcasDelCuaderno(cfg) {
  const s = _state;
  s.comprasCfg = {
    ...s.comprasCfg,
    anotados: cfg.anotados || {},
    en_espera: cfg.en_espera || {},
    cuaderno_refrescado: cfg.cuaderno_refrescado,
    cuaderno_desmarcados: cfg.cuaderno_desmarcados,
  };
  let cambioEspera = false;
  for (const r of s.rows) {
    const k = keyAnotado(r);
    const espera = r.registrado ? r.enEspera : (s.comprasCfg.en_espera[k] || null);
    if (espera !== r.enEspera) {
      cambioEspera = true;
      r.enEspera = espera;
      if (espera) r.checked = false;
    }
    r.anotado = r.enEspera ? null : (s.comprasCfg.anotados[k] || null);
  }
  // Lo que sale de la espera vuelve a contar en el presupuesto (y al revés).
  if (cambioEspera) reasignarPresupuesto();
  else { paintTable(); paintResumen(); }
  paintAvisoCuaderno();
}

// El aviso de lo que se desmarcó, hasta que alguien lo da por visto. Con un
// botón para volver a marcar todo, por si el viaje de esta semana todavía no se
// hizo o el refresco cayó en un mal día.
function registroRefrescoVigente() {
  const s = _state;
  const reg = s.comprasCfg.cuaderno_desmarcados;
  if (!reg || reg.visto) return null;
  const nAnotados = Object.keys(reg.claves || {}).length;
  const nEspera = Object.keys(reg.esperas || {}).length;
  if (!nAnotados && !nEspera) return null;
  const dia = diaDeRefresco(s.comprasCfg);
  if (dia === SIN_REFRESCO || reg.corte !== ultimoDiaDeRefresco(hoyAR(), dia)) return null;
  return { ...reg, nAnotados, nEspera };
}

// "Hoy volvieron a la lista 2 productos que estaban anotados en el cuaderno y
// 1 que estaba en espera del proveedor. Siguen faltando: ..."
function textoAvisoRefresco(cuando, nAnotados, nEspera) {
  const total = nAnotados + nEspera;
  const partes = [];
  if (nAnotados) {
    partes.push(`<b>${fmt(nAnotados, 0)}</b> ${nAnotados === 1
      ? 'producto que estaba anotado en el cuaderno'
      : 'productos que estaban anotados en el cuaderno'}`);
  }
  if (nEspera) {
    const que = nEspera === 1 ? 'que estaba en espera del proveedor' : 'que estaban en espera del proveedor';
    partes.push(`<b>${fmt(nEspera, 0)}</b> ${nAnotados ? '' : (nEspera === 1 ? 'producto ' : 'productos ')}${que}`);
  }
  const uno = total === 1;
  const vuelve = uno ? 'volvió' : 'volvieron';
  const sigue = uno ? 'Sigue faltando: está' : 'Siguen faltando: están';
  const plata = nEspera ? ` y ${uno ? 'cuenta' : 'cuentan'} otra vez en el presupuesto` : '';
  return `${esc(cuando)} ${vuelve} a la lista ${partes.join(' y ')}. ${sigue} otra vez en su lugar según la urgencia${plata}.`;
}

function paintAvisoCuaderno() {
  const el = document.getElementById('cc-cuaderno-aviso');
  if (!el) return;
  const reg = registroRefrescoVigente();
  if (!reg) { el.innerHTML = ''; return; }
  const cuando = reg.corte === hoyAR() ? 'Hoy' : textoCorte(reg.corte).replace(/^el /, 'El ');
  el.innerHTML = `<div class="cc-warn cc-warn-cuaderno" role="status">
    <span class="material-icons">autorenew</span>
    <div class="cc-warn-txt">${textoAvisoRefresco(cuando, reg.nAnotados, reg.nEspera)}</div>
    <div class="cc-warn-acc">
      <button type="button" class="cc-btn-ghost" data-action="cuaderno-deshacer"
        title="Dejar cada producto como estaba antes del refresco: anotado en el cuaderno o en espera">Volver a marcarlos</button>
      <button type="button" class="cc-btn-ghost" data-action="cuaderno-visto">Entendido</button>
    </div>
  </div>`;
}

async function deshacerRefrescoCuaderno() {
  const s = _state;
  const reg = registroRefrescoVigente();
  if (!reg) return;
  // Lo que alguien volvió a marcar después del refresco (anotado o en espera)
  // queda como lo dejó, con su fecha nueva.
  const actuales = s.comprasCfg.anotados || {};
  const esperaActual = s.comprasCfg.en_espera || {};
  const marcado = k => !!(actuales[k] || esperaActual[k]);
  const vuelta = {};
  for (const [k, f] of Object.entries(reg.claves || {})) if (!marcado(k)) vuelta[k] = f;
  const vueltaEspera = {};
  for (const [k, f] of Object.entries(reg.esperas || {})) if (!marcado(k)) vueltaEspera[k] = f;
  const anotados = { ...actuales, ...vuelta };
  const enEspera = { ...esperaActual, ...vueltaEspera };
  const registro = { ...s.comprasCfg.cuaderno_desmarcados, visto: true, deshecho: true };
  const cambios = { anotados: vuelta, cuaderno_desmarcados: { visto: true, deshecho: true } };
  if (Object.keys(vueltaEspera).length) cambios.en_espera = vueltaEspera;
  try {
    await saveComprasConfig(_db, cambios);
  } catch (e) {
    console.warn('[centro_compras] deshacer el refresco del cuaderno:', e);
    await alertDialog({ title: 'No se pudo', message: 'Revisá la conexión e intentá de nuevo.', type: 'error' });
    return;
  }
  aplicarMarcasDelCuaderno({ ...s.comprasCfg, anotados, en_espera: enEspera, cuaderno_desmarcados: registro });
}

async function cerrarAvisoCuaderno() {
  const s = _state;
  if (!s.comprasCfg.cuaderno_desmarcados) return;
  s.comprasCfg = { ...s.comprasCfg, cuaderno_desmarcados: { ...s.comprasCfg.cuaderno_desmarcados, visto: true } };
  paintAvisoCuaderno();
  try {
    await saveComprasConfig(_db, { cuaderno_desmarcados: { visto: true } });
  } catch (e) {
    console.warn('[centro_compras] cerrar el aviso del cuaderno:', e);
  }
}

// "los lunes" para los textos de ayuda.
function cuandoSeRefresca() {
  const dia = diaDeRefresco(_state?.comprasCfg);
  return dia === SIN_REFRESCO ? '' : `los ${DIAS_SEMANA[dia]}${dia === 0 || dia === 6 ? 's' : ''}`;
}

function fuenteValida(f) { return MEDIOS.some(m => m.k === f) ? f : 'efectivo'; }

// ── Presupuesto activo según período / tope ───────────────────────────────────
function budgetActivo() {
  const s = _state;
  if (s.topeManual != null) return s.topeManual;
  return s.period === 'semana' ? s.budget.gastableSemana : s.budget.gastableMes;
}

function coberturaObjetivo() {
  return Number(_state.comprasCfg.cobertura_dias_objetivo) || COBERTURA_DEFAULT;
}

// Reasigna el presupuesto, (opcional) resetea la selección a lo que entra, y
// repinta gauge + resumen + avisos + tabla + plan.
function recalc(resetSelection) {
  const s = _state;
  const budget = budgetActivo();
  s.alloc = asignarPresupuesto(s.rows, budget, coberturaObjetivo());
  if (resetSelection) {
    s.rows.forEach(r => { r.checked = r.fits; });
  }
  paintGauge();
  paintResumen();
  paintWarn();
  paintTemporadas();
  paintFechas();
  paintTable();
  paintPlan();
}

function planSeleccionado() {
  const items = _state.rows.filter(r => r.checked && !r.registrado && r.qty > 0 && r.cost > 0);
  const total = items.reduce((sum, r) => sum + r.qty * r.cost, 0);
  return { items, total };
}

// ── HTML: shell + página ──────────────────────────────────────────────────────
function shellHtml() {
  return `
    <div id="cc-root">
      <div class="cc-loading">
        <div class="skel" style="height:120px;border-radius:14px;margin-bottom:16px"></div>
        <div class="skel" style="height:44px;border-radius:10px;margin-bottom:8px"></div>
        <div class="skel" style="height:280px;border-radius:12px"></div>
      </div>
    </div>`;
}

function pageHtml() {
  const s = _state;
  return `
    ${gaugeShell()}
    <div class="cc-controls">
      <div class="cc-period">
        <button class="cc-seg" data-action="period" data-period="mes">Mes</button>
        <button class="cc-seg" data-action="period" data-period="semana">Semana</button>
      </div>
      <div class="cc-tope">
        <span class="material-icons">local_shipping</span>
        <input id="cc-tope" type="text" inputmode="numeric" placeholder="Tope de este viaje (ej 500.000)"
               value="${s.topeManual != null ? fmt(s.topeManual, 0) : ''}" />
        <button class="cc-icon-btn" data-action="tope-clear" title="Quitar tope">
          <span class="material-icons">close</span>
        </button>
      </div>
      <div class="cc-spacer"></div>
      <div id="cc-estaciones" class="cc-estaciones" role="group" aria-label="Temporada del año"></div>
      <button class="cc-btn-fechas" data-action="fechas"
              title="Todas las fechas del año que mueven venta: abrí una y mirá qué convendría comprar">
        <span class="material-icons">event</span> Próximas fechas
      </button>
      <button class="cc-icon-btn" data-action="actualizar" title="Actualizar stock y ritmo">
        <span class="material-icons">refresh</span>
      </button>
      <button class="cc-icon-btn" data-action="ajustes" title="Ajustes: rentabilidad, cobertura y cuaderno">
        <span class="material-icons">tune</span>
      </button>
    </div>
    <div id="cc-ajustes" class="cc-ajustes" style="display:none"></div>
    <div id="cc-fechas" class="cc-fechas" style="display:none"></div>
    <div id="cc-epocas" class="cc-epocas"></div>
    <div id="cc-warn"></div>
    <div id="cc-cuaderno-aviso"></div>
    <div id="cc-tiers" class="cc-tiers"></div>

    <div class="cc-registrar">
      <div class="cc-reg-field">
        <label>Proveedor / viaje</label>
        <input id="cc-prov" type="text" placeholder="Mayorista..." value="${esc(s.proveedor)}" />
      </div>
      <div class="cc-reg-field">
        <label>Medio</label>
        <select id="cc-medio">
          ${MEDIOS.map(m => `<option value="${m.k}"${m.k === s.medio ? ' selected' : ''}>${m.label}</option>`).join('')}
        </select>
      </div>
      <div class="cc-reg-field">
        <label>Fecha</label>
        <input id="cc-fecha" type="date" value="${s.fecha}" />
      </div>
      <div class="cc-spacer"></div>
      <div id="cc-plan" class="cc-plan"></div>
      <button class="cc-btn-primary" data-action="registrar">
        <span class="material-icons">shopping_cart_checkout</span> Registrar compra
      </button>
    </div>

    <div class="table-card cc-table-card">
      <div class="table-card-header">
        <h3>Lista de compra priorizada</h3>
        <div class="cc-buscar">
          <span class="material-icons">search</span>
          <input id="cc-buscar" type="text" autocomplete="off" placeholder="Buscar en la lista…"
                 value="${esc(s.busqueda)}" />
          <button type="button" class="cc-buscar-x" data-action="buscar-clear" title="Limpiar búsqueda">
            <span class="material-icons">close</span>
          </button>
        </div>
        <span class="cc-hint">Del más urgente al que puede esperar: pesa más lo que se vende todas las semanas que una venta grande suelta, y nunca se olvida de lo que está sin stock o bajo el mínimo · Registrar descuenta el presupuesto, no el stock · La lapicera marca lo que ya está en el cuaderno · La pausa deja en espera lo que el proveedor no tiene${cuandoSeRefresca() ? ` · Lo anotado y lo pausado vuelven solos a la lista ${cuandoSeRefresca()}` : ''}.</span>
      </div>
      <div class="cc-filtros" id="cc-filtros">
        <span class="material-icons cc-filtros-ico" title="Los filtros se combinan entre sí y con la lupa">filter_list</span>
        ${CAMPOS_FILTRO.map(ddHtml).join('')}
        ${ddHtml(CAMPO_CUADERNO)}
        <div class="cc-dia-nav" id="cc-dia-nav" hidden>
          <button type="button" class="cc-dia-nav-btn" data-action="dia-anterior" aria-label="Día anterior">
            <span class="material-icons">chevron_left</span></button>
          <button type="button" class="cc-dia-nav-btn" data-action="dia-siguiente" aria-label="Día siguiente">
            <span class="material-icons">chevron_right</span></button>
        </div>
        <button type="button" class="cc-filtros-clear" data-action="filtros-clear" hidden
                title="Sacar todos los filtros (la búsqueda queda)">
          <span class="material-icons">filter_alt_off</span> Limpiar filtros
        </button>
        <span class="cc-filtros-count" id="cc-filtros-count"></span>
      </div>
      <div class="table-wrap">
        <table class="cc-table">
          <thead><tr>
            <th style="width:34px"></th>
            <th style="text-align:center;width:78px" class="cc-tip-ancla"
                data-tip="Urgencia de compra, de 0 a 100&#10;Junta lo que más se vende en el mes, lo que más se movió estos últimos días y el stock mínimo, contra lo que le queda de stock.">Urgencia</th>
            <th>Producto</th>
            <th>Rubro</th>
            <th style="text-align:right">Stock</th>
            <th style="text-align:right">Ritmo</th>
            <th style="text-align:center;width:92px">Cantidad</th>
            <th style="text-align:right">Costo</th>
            <th style="text-align:right">Subtotal</th>
            <th style="text-align:right">Acumulado</th>
          </tr></thead>
          <tbody id="cc-tbody"></tbody>
        </table>
      </div>
    </div>`;
}

function gaugeShell() {
  return `<div id="cc-gauge" class="cc-gauge"></div>`;
}

// ── Pintado: gauge ────────────────────────────────────────────────────────────
function paintGauge() {
  // Si se fueron de la pantalla mientras cargaba, no hay dónde pintar.
  const host = document.getElementById('cc-gauge');
  if (!host) return;
  const s = _state;
  const b = s.budget;
  const disp = budgetActivo();
  const gastado = b.manual ? b.manual.compradoDesde : b.comprasProductoMes;
  const colchon = b.manual ? b.manual.monto : gastado + b.gastableMes;   // presupuesto total (antes de gastar)
  const usadoPct = colchon > 0 ? Math.min(100, (gastado / colchon) * 100) : (gastado > 0 ? 100 : 0);
  const librePct = Math.max(0, 100 - usadoPct);
  const color = librePct <= 0 ? 'var(--danger)' : librePct < 30 ? 'var(--warning)' : 'var(--success)';
  const periodoLabel = s.topeManual != null
    ? 'para este viaje'
    : s.period === 'semana' ? `esta semana (quedan ${b.semanasRestantes})` : `este mes · ${labelFromYm(s.ym)}`;

  const negativo = b.presupuestoMes < 0;
  const advertencia = negativo
    ? `<div class="cc-gauge-alert">Ya te pasaste del colchón del mes por ${money(Math.abs(b.presupuestoMes))}. Frená las compras.</div>`
    : '';

  // Desglose: con monto manual, la cuenta es monto fijado − comprado desde que
  // se fijó; sin manual, la fórmula automática desde el Balance.
  const fechaMan = b.manual?.fecha ? `${b.manual.fecha.slice(8, 10)}/${b.manual.fecha.slice(5, 7)}` : '';
  const breakdown = b.manual
    ? `<span class="cc-chip cc-chip-manual" title="Este monto lo cargaste vos, no sale del cálculo automático">monto fijado a mano${fechaMan ? ` el ${fechaMan}` : ''}</span>
       ${money(b.manual.monto)}
       <span class="cc-op">−</span> Comprado desde entonces ${money(b.manual.compradoDesde)}
       <span class="cc-op">=</span> <b>${money(b.gastableMes)}</b> del mes
       <button type="button" class="cc-plata-auto" data-action="plata-auto" title="Descartar el monto manual y volver a calcular desde el Balance">Usar cálculo automático</button>`
    : `Ingresos ${money(b.ingresosMes)}
       <span class="cc-op">−</span> Fijos ${money(b.gastosFijosMes)}
       <span class="cc-op">−</span> Rentabilidad ${money(b.rentabilidad)}
       <span class="cc-op">−</span> Comprado ${money(b.comprasProductoMes)}
       <span class="cc-op">=</span> <b>${money(b.gastableMes)}</b> del mes`;

  s.dataFresca = tieneIngresosHoy(s.diasDoc);
  const freshHint = (s.dataFresca || b.manual) ? '' :
    `<div class="cc-gauge-hint"><span class="material-icons">info</span>
       El día de hoy no tiene caja cargada en el Balance — el número puede quedar corto.</div>`;

  host.innerHTML = `
    <div class="cc-gauge-head">
      <div class="cc-gauge-label">Podés gastar en producto <span class="cc-gauge-periodo">${periodoLabel}</span></div>
      <div class="cc-gauge-actions">
        <button type="button" class="cc-icon-btn" data-action="editar-plata" title="Cargar a mano la plata real que tenés para gastar este mes (se guarda)">
          <span class="material-icons">edit</span>
        </button>
      </div>
    </div>
    <div class="cc-gauge-value" style="color:${color}">${money(Math.max(0, disp))}</div>
    <div id="cc-plata-form" class="cc-plata-form" style="display:none">
      <label>Plata real para gastar en producto este mes</label>
      <div class="cc-plata-row">
        <input id="cc-plata-input" type="text" inputmode="numeric" placeholder="ej 2.000.000"
               value="${fmt(b.manual ? b.manual.monto : b.gastableMes, 0)}" />
        <button type="button" class="cc-btn-primary" data-action="plata-save"><span class="material-icons">save</span> Guardar</button>
        <button type="button" class="cc-btn-ghost" data-action="plata-cancel">Cancelar</button>
      </div>
      <div class="cc-plata-hint">Queda guardado para ${labelFromYm(s.ym)} y baja solo con cada compra que registres.</div>
    </div>
    <div class="cc-bar"><div class="cc-bar-fill" style="width:${librePct.toFixed(1)}%;background:${color}"></div></div>
    <div class="cc-gauge-breakdown">${breakdown}</div>
    ${advertencia}
    ${freshHint}`;
  // Mantener el botón activo del segmento en sync
  document.querySelectorAll('.cc-seg').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.period === s.period && s.topeManual == null);
  });
}

// Guarda (o borra, con monto null) el presupuesto manual del mes en
// control_config/compras y recalcula todo con el número nuevo.
async function guardarPlataManual(monto) {
  const s = _state;
  const partial = monto == null
    ? { presupuesto_manual: null, presupuesto_manual_ym: null, presupuesto_manual_base: null, presupuesto_manual_fecha: null }
    : { presupuesto_manual: monto, presupuesto_manual_ym: s.ym, presupuesto_manual_base: s.budget.comprasProductoMes, presupuesto_manual_fecha: hoyAR() };
  s.comprasCfg = { ...s.comprasCfg, ...partial };
  try {
    await saveComprasConfig(_db, partial);
  } catch (e) {
    console.error('[centro_compras] guardar plata manual:', e);
    await alertDialog({ title: 'No se pudo guardar', message: 'Revisá la conexión e intentá de nuevo.', type: 'error' });
    return;
  }
  s.budget = computeBudget(s.balCfg, s.diasDoc, s.comprasCfg, s.ym);
  recalc(true);
}

function tieneIngresosHoy(diasDoc) {
  const hoy = hoyAR();
  if (diasDoc?.ym && diasDoc.ym !== hoy.slice(0, 7)) return true;   // no aplica a meses viejos
  const dia = diasDoc?.dias?.[hoy.slice(8, 10)];
  return !!(dia && (dia.ingresos || []).some(x => Number(x.monto) > 0));
}

// ── Pintado: tabla ────────────────────────────────────────────────────────────
// ── Filtros de la lista (rubro / subrubro / proveedor / marca / nivel) ────────
// La lógica de qué pasa y qué opciones tiene cada select vive en
// filtros_compras.js; acá solo se pintan los selects y se guarda lo elegido.
const FILTROS_STORAGE_KEY = 'cc_filtros_lista';

function criteriosLista() {
  const s = _state;
  return {
    filtros: s.filtros,
    busqueda: s.busqueda,
    soloAnotados: s.filtroAnotados,
    soloEnEspera: s.filtroEnEspera,
    fechaAnotado: s.filtroAnotados ? s.cuadernoFecha : '',
    soloTemporada: s.temporadaFiltro || '',
  };
}

function leerFiltrosGuardados() {
  let raw = null;
  try { raw = JSON.parse(sessionStorage.getItem(FILTROS_STORAGE_KEY) || 'null'); } catch (_) { raw = null; }
  return {
    filtros: sanearFiltros(raw?.filtros),
    busqueda: typeof raw?.busqueda === 'string' ? raw.busqueda.trim() : '',
  };
}

function guardarFiltros() {
  const s = _state;
  try {
    if (!cantidadFiltros(s.filtros) && !s.busqueda) sessionStorage.removeItem(FILTROS_STORAGE_KEY);
    else sessionStorage.setItem(FILTROS_STORAGE_KEY, JSON.stringify({ filtros: s.filtros, busqueda: s.busqueda }));
  } catch (_) { /* sin storage (modo privado): los filtros viven solo en memoria */ }
}

// ── Desplegables de los filtros ───────────────────────────────────────────────
// El <select> nativo no se puede estilar ni buscar adentro, así que cada
// filtro es un botón (campo + lo elegido) que abre un panel propio: lupa
// arriba, la lista con la cuenta de cada opción y el tilde en la elegida.
// Uno solo abierto a la vez; se cierra al elegir, con Escape o clickeando
// afuera. Enter en la lupa elige la primera opción que quedó.
const _dd = { abierto: null };

function ddHtml(c) {
  return `<div class="cc-dd" data-campo="${c.k}">
    <button type="button" class="cc-dd-btn" data-action="dd-toggle" data-campo="${c.k}"
            aria-haspopup="listbox" aria-expanded="false">
      <span class="cc-dd-label">${esc(c.label)}</span>
      <span class="cc-dd-value"></span>
      <span class="material-icons">expand_more</span>
    </button>
    <div class="cc-dd-panel" hidden>
      <div class="cc-dd-buscar">
        <span class="material-icons">search</span>
        <input type="text" class="cc-dd-input" data-campo="${c.k}" autocomplete="off"
               placeholder="Buscar ${esc(c.label.toLowerCase())}…" aria-label="Buscar ${esc(c.label.toLowerCase())}" />
      </div>
      <div class="cc-dd-lista" role="listbox" aria-label="${esc(c.label)}"></div>
    </div>
  </div>`;
}

// El desplegable "Anotado" (día en que se anotó en el cuaderno) usa el mismo
// componente que los filtros del catálogo, pero sus opciones son días y lo
// elegido vive aparte: no es un campo del producto ni se guarda en la sesión.
function defCampo(campo) {
  return campo === CAMPO_CUADERNO.k ? CAMPO_CUADERNO : CAMPOS_FILTRO.find(c => c.k === campo);
}
function opcionesDd(campo) {
  return campo === CAMPO_CUADERNO.k
    ? fechasCuaderno(_state.rows, criteriosLista())
    : opcionesCompras(_state.rows, criteriosLista(), campo);
}
function elegidoDd(campo) {
  return campo === CAMPO_CUADERNO.k ? _state.cuadernoFecha : (_state.filtros[campo] || '');
}

function ddDe(campo) {
  return campo ? document.querySelector(`.cc-dd[data-campo="${campo}"]`) : null;
}

// La lista del panel: "Todos" arriba (con el total de lo que pasa los demás
// criterios), las opciones que coinciden con la lupa, y "Sin proveedor" al
// final separado. Con texto en la lupa, "Todos" no se muestra.
function pintarListaDd(dd, campo, opts, elegido, texto) {
  const def = defCampo(campo);
  const lista = dd.querySelector('.cc-dd-lista');
  if (!def || !lista) return;
  const item = (valor, label, n, extra = '') => {
    const sel = valor === elegido;
    return `<button type="button" class="cc-dd-opt${sel ? ' is-sel' : ''}${extra}" role="option" aria-selected="${sel}"
              data-action="dd-opt" data-campo="${campo}" data-valor="${esc(valor)}">
      <span class="material-icons">${sel ? 'check' : ''}</span>
      <span class="cc-dd-txt">${esc(label)}</span><span class="cc-dd-n">${n}</span></button>`;
  };
  const visibles = filtrarOpciones(opts, texto);
  const parts = [];
  if (!tokensDd(texto)) parts.push(item('', def.todos, opts.reduce((t, o) => t + o.n, 0)));
  parts.push(...visibles.filter(o => o.valor !== SIN_VALOR).map(o => item(o.valor, o.label, o.n)));
  const sin = visibles.find(o => o.valor === SIN_VALOR);
  if (sin) parts.push('<div class="cc-dd-sep"></div>', item(sin.valor, sin.label, sin.n, ' cc-dd-sin'));
  if (!visibles.length) parts.push(`<div class="cc-dd-vacio">Nada coincide con "${esc(texto)}"</div>`);
  lista.innerHTML = parts.join('');
}
function tokensDd(texto) { return String(texto || '').trim().length > 0; }

function repintarListaDd(campo) {
  const dd = ddDe(campo);
  if (!dd) return;
  const input = dd.querySelector('.cc-dd-input');
  pintarListaDd(dd, campo, opcionesDd(campo), elegidoDd(campo), input ? input.value : '');
}

function abrirDropdown(campo) {
  if (_dd.abierto === campo) return;
  cerrarDropdown();
  const dd = ddDe(campo);
  if (!dd || dd.hidden) return;
  _dd.abierto = campo;
  dd.classList.add('is-open');
  const panel = dd.querySelector('.cc-dd-panel');
  panel.hidden = false;
  dd.querySelector('.cc-dd-btn').setAttribute('aria-expanded', 'true');
  repintarListaDd(campo);
  // Si el panel se sale por la derecha de la pantalla, se cuelga del borde
  // derecho del botón.
  const r = panel.getBoundingClientRect();
  const ancho = window.innerWidth || document.documentElement.clientWidth || 0;
  panel.classList.toggle('is-right', ancho > 0 && r.right > ancho - 8);
  const input = dd.querySelector('.cc-dd-input');
  if (input) input.focus();
  document.addEventListener('mousedown', onDocMouseDown);
}

function cerrarDropdown() {
  document.removeEventListener('mousedown', onDocMouseDown);
  const campo = _dd.abierto;
  _dd.abierto = null;
  const dd = ddDe(campo);
  if (!dd) return;
  dd.classList.remove('is-open');
  const panel = dd.querySelector('.cc-dd-panel');
  if (panel) panel.hidden = true;
  const btn = dd.querySelector('.cc-dd-btn');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  const input = dd.querySelector('.cc-dd-input');
  if (input) input.value = '';
}

function onDocMouseDown(e) {
  const dd = ddDe(_dd.abierto);
  if (!dd || !dd.contains(e.target)) cerrarDropdown();
}

function elegirOpcionDd(campo, valor) {
  const s = _state;
  if (campo === CAMPO_CUADERNO.k) {
    s.cuadernoFecha = valor || '';
    cerrarDropdown();
    paintTable();
  } else {
    if (!(campo in s.filtros)) return;
    s.filtros[campo] = valor || '';
    cerrarDropdown();
    guardarFiltros();
    paintTable();
  }
  const btn = ddDe(campo)?.querySelector('.cc-dd-btn');
  if (btn) btn.focus({ preventScroll: true });
}

// Teclado adentro del panel: Escape cierra y vuelve al botón; flechas
// recorren las opciones; Enter en la lupa elige la primera que quedó.
function onKeydown(e) {
  const campo = _dd.abierto;
  if (!campo) return;
  const dd = ddDe(campo);
  if (!dd || !dd.contains(e.target)) return;
  const opciones = [...dd.querySelectorAll('.cc-dd-opt')];
  if (e.key === 'Escape') {
    e.preventDefault();
    cerrarDropdown();
    dd.querySelector('.cc-dd-btn')?.focus();
    return;
  }
  if (e.key === 'Enter' && e.target.classList.contains('cc-dd-input')) {
    e.preventDefault();
    const primera = opciones.find(o => !o.classList.contains('is-sel')) || opciones[0];
    if (primera) elegirOpcionDd(campo, primera.dataset.valor || '');
    return;
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!opciones.length) return;
    e.preventDefault();
    const i = opciones.indexOf(e.target);
    let sig;
    if (i < 0) sig = e.key === 'ArrowDown' ? opciones[0] : opciones[opciones.length - 1];
    else sig = opciones[(i + (e.key === 'ArrowDown' ? 1 : opciones.length - 1)) % opciones.length];
    sig.focus();
  }
}

// Pinta el botón de cada filtro (campo + lo elegido) y, si está abierto, su
// panel. La cuenta de cada opción se calcula con los demás criterios puestos:
// si ya filtraste por proveedor, en rubro se ven solo los rubros de ese
// proveedor. Los campos que nadie tiene cargado (sin marcas en toda la lista)
// no se muestran. Al final, "N de M" para saber cuánto quedó afuera.
// Desplegable "Anotado": solo con el filtro del cuaderno puesto. Si el día
// elegido ya no tiene nada (se compró todo lo de ese día), vuelve a "Todas".
function pintarDdCuaderno(dd) {
  const s = _state;
  const def = CAMPO_CUADERNO;
  const nav = document.getElementById('cc-dia-nav');
  dd.hidden = !s.filtroAnotados;
  if (nav) nav.hidden = dd.hidden;
  if (dd.hidden) {
    if (_dd.abierto === def.k) cerrarDropdown();
    s.cuadernoFecha = '';
    return;
  }
  const opts = opcionesDd(def.k);
  if (s.cuadernoFecha && !s.rows.some(r => r.anotado === s.cuadernoFecha && !r.registrado)) s.cuadernoFecha = '';
  const sel = s.cuadernoFecha ? opts.find(o => o.valor === s.cuadernoFecha) : null;
  // Flechas: ‹ va al día más viejo, › al más nuevo. Se apagan en las puntas.
  if (nav) {
    for (const [accion, dir, texto] of [['dia-anterior', 'anterior', 'Día anterior'], ['dia-siguiente', 'siguiente', 'Día siguiente']]) {
      const b = nav.querySelector(`[data-action="${accion}"]`);
      const destino = fechaVecina(opts, s.cuadernoFecha, dir);
      b.disabled = !destino;
      b.title = destino ? `${texto}: ${fechaCuadernoLabel(destino)}` : (dir === 'anterior' ? 'No hay días más viejos' : 'No hay días más nuevos');
    }
  }
  dd.classList.toggle('is-on', !!sel);
  dd.querySelector('.cc-dd-value').textContent = sel ? sel.label : 'Todas';
  dd.querySelector('.cc-dd-btn').title = sel ? `Anotado el ${sel.label} (${sel.n})` : 'Lo anotado en cualquier fecha';
  if (_dd.abierto === def.k) {
    const input = dd.querySelector('.cc-dd-input');
    pintarListaDd(dd, def.k, opts, s.cuadernoFecha, input ? input.value : '');
  }
}

function paintFiltros(visibles) {
  const s = _state;
  const host = document.getElementById('cc-filtros');
  if (!host) return;
  const crit = criteriosLista();
  for (const dd of host.querySelectorAll('.cc-dd[data-campo]')) {
    const campo = dd.dataset.campo;
    if (campo === CAMPO_CUADERNO.k) { pintarDdCuaderno(dd); continue; }
    const def = CAMPOS_FILTRO.find(c => c.k === campo);
    if (!def) continue;
    const mostrar = campoTieneValores(s.rows, campo);
    dd.hidden = !mostrar;
    if (!mostrar) {
      if (_dd.abierto === campo) cerrarDropdown();
      if (s.filtros[campo]) s.filtros[campo] = '';
      continue;
    }
    const opts = opcionesCompras(s.rows, crit, campo);
    const elegido = s.filtros[campo] || '';
    const sel = elegido ? opts.find(o => o.valor === elegido) : null;
    if (elegido && !sel) s.filtros[campo] = '';
    dd.classList.toggle('is-on', !!sel);
    dd.querySelector('.cc-dd-value').textContent = sel ? sel.label : def.todos.split(' ')[0];
    dd.querySelector('.cc-dd-btn').title = sel ? `${def.label}: ${sel.label} (${sel.n})` : def.todos;
    if (_dd.abierto === campo) {
      const input = dd.querySelector('.cc-dd-input');
      pintarListaDd(dd, campo, opts, sel ? elegido : '', input ? input.value : '');
    }
  }
  const nFiltros = cantidadFiltros(s.filtros);
  const btn = host.querySelector('[data-action="filtros-clear"]');
  if (btn) btn.hidden = nFiltros === 0 && !s.cuadernoFecha;
  const cnt = document.getElementById('cc-filtros-count');
  if (cnt) {
    const total = s.rows.length;
    const acotada = nFiltros > 0 || !!s.busqueda || s.filtroAnotados || !!s.temporadaFiltro;
    cnt.textContent = !total ? '' : (acotada ? `${visibles} de ${total}` : `${total} en la lista`);
    cnt.classList.toggle('is-on', acotada && visibles < total);
  }
}

// El scroll no salta cuando la lista se achica. Al filtrar, la tabla puede
// pasar de cientos de filas a tres: el documento se acorta, el navegador
// recorta la posición de scroll y la página entera pega un salto. Se mide
// dónde quedó la fila de filtros antes y después de repintar; si se movió,
// se reserva justo esa altura debajo de la tabla y se vuelve al mismo lugar.
// La reserva se recalcula en cada pintado, así nunca sobra más de lo que
// hace falta para el scroll actual.
function paintTable() {
  const fila = document.getElementById('cc-filtros');
  const wrap = fila?.parentElement?.querySelector('.table-wrap') || null;
  const antes = fila ? fila.getBoundingClientRect().top : 0;
  if (wrap) wrap.style.minHeight = '';
  pintarFilas();
  if (!fila || !wrap || !fila.isConnected) return;
  const delta = fila.getBoundingClientRect().top - antes;
  if (delta <= 1) return;
  wrap.style.minHeight = `${Math.ceil(wrap.getBoundingClientRect().height + delta)}px`;
  window.scrollBy(0, delta);
}

// "Anotado hoy", "Anotado ayer" o "Anotado el martes 2/9/2026".
function diaAnotadoTexto(ymd) {
  const hoy = hoyAR();
  if (ymd === hoy) return 'Anotado hoy';
  const ayer = new Date(Date.parse(`${hoy}T12:00:00-03:00`) - 86400000)
    .toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  if (ymd === ayer) return 'Anotado ayer';
  const t = Date.parse(`${ymd}T12:00:00-03:00`);
  if (Number.isNaN(t)) return 'Anotado';
  const d = new Date(t);
  const dia = d.toLocaleDateString('es-AR', { weekday: 'long', timeZone: 'America/Argentina/Buenos_Aires' });
  const fecha = d.toLocaleDateString('es-AR', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'America/Argentina/Buenos_Aires' });
  return `Anotado el ${dia} ${fecha}`;
}

function pintarFilas() {
  const s = _state;
  const tbody = document.getElementById('cc-tbody');
  if (!tbody) return;
  ocultarTip();   // las filas se reemplazan: el tooltip quedaría colgado de una que ya no está
  if (!s.rows.length) {
    paintFiltros(0);
    tbody.innerHTML = `<tr><td colspan="10" class="cc-empty">
      <span class="material-icons">check_circle</span> No hay faltantes que reponer ahora mismo.</td></tr>`;
    return;
  }
  const disp = budgetActivo();
  // Filtro "en el cuaderno" (click en la píldora de arriba): la tabla muestra
  // solo lo anotado. Si no queda nada anotado, el filtro se apaga solo (la
  // píldora desaparece y no habría forma de sacarlo).
  if (s.filtroAnotados && !s.rows.some(r => r.anotado && !r.registrado)) s.filtroAnotados = false;
  if (s.filtroEnEspera && !s.rows.some(r => r.enEspera && !r.registrado)) s.filtroEnEspera = false;
  if (!s.filtroAnotados) s.cuadernoFecha = '';
  if (s.cuadernoFecha && !s.rows.some(r => r.anotado === s.cuadernoFecha && !r.registrado)) s.cuadernoFecha = '';
  // Selects (rubro, subrubro, proveedor, marca, nivel), lupa y cuaderno se
  // combinan en Y: cada uno achica lo que dejó el anterior.
  const crit = criteriosLista();
  const visible = r => coincideCompra(r, crit);
  // El plan (lo que entra en la plata + lo ya registrado) va arriba; después la
  // línea de corte y abajo SOLO lo que no entra (o no tiene costo). data-idx
  // siempre apunta al índice real en s.rows, así los handlers no dependen del
  // orden visual. Las variantes consecutivas del mismo producto se marcan como
  // "continuación" para que se vea que van juntas.
  //
  // Lo que ya está anotado en el cuaderno se va al fondo, en su propio bloque.
  // Pedido del dueño (21/09/2026): "los que ya fui marcando que vayan para
  // abajo y arriba los que no revisé todavía". Recorrer la lista es ir
  // decidiendo producto por producto, y lo ya decidido ocupando las primeras
  // filas obliga a saltearlo de nuevo en cada pasada.
  //
  // Sigue en la lista (no se esconde) porque la marca se saca desde ahí, y
  // sigue contando para el presupuesto: `fits` se calculó antes, sobre el orden
  // por urgencia, así que anotar algo no lo empuja fuera de la plata. Acá sólo
  // cambia dónde se lo dibuja.
  //
  // Con el filtro "en el cuaderno" puesto no se separa nada: ahí TODO lo que se
  // ve está anotado, y el bloque quedaría con la lista entera adentro.
  //
  // Lo que está en espera del proveedor va todavía más abajo, después del
  // cuaderno: no se puede comprar, así que no tiene que tapar nada.
  const arriba = [], abajo = [], enElCuaderno = [], enEspera = [];
  const revisado = r => !!r.anotado && !r.registrado && !s.filtroAnotados;
  const esperando = r => !!r.enEspera && !r.registrado && !s.filtroEnEspera;
  s.rows.forEach((r, i) => {
    if (!visible(r)) return;
    if (esperando(r)) enEspera.push(i);
    else if (revisado(r)) enElCuaderno.push(i);
    else ((r.registrado || r.fits) ? arriba : abajo).push(i);
  });
  paintFiltros(arriba.length + abajo.length + enElCuaderno.length + enEspera.length);
  if (!arriba.length && !abajo.length && !enElCuaderno.length && !enEspera.length) {
    const nFiltros = cantidadFiltros(s.filtros);
    const epoca = s.temporadaFiltro
      ? (s.proximas.find(p => p.id === s.temporadaFiltro)?.nombre || 'la fecha elegida') : '';
    const que = [
      s.busqueda ? `la búsqueda "${esc(s.busqueda)}"` : '',
      nFiltros ? (nFiltros === 1 ? 'el filtro puesto' : 'los filtros puestos') : '',
      s.filtroAnotados ? 'lo del cuaderno' : '',
      s.filtroEnEspera ? 'lo que está en espera' : '',
      epoca ? `lo de ${esc(epoca)}` : '',
    ].filter(Boolean).join(' y ');
    tbody.innerHTML = `<tr><td colspan="10" class="cc-empty">
      <span class="material-icons">search_off</span> Nada en la lista coincide con ${que}.
      ${(nFiltros || s.busqueda) ? `<button type="button" class="cc-btn-ghost cc-empty-btn" data-action="filtros-clear-todo">Ver la lista completa</button>` : ''}
    </td></tr>`;
    return;
  }
  const parts = [];
  let prevDoc = null;
  const emit = (i) => {
    const r = s.rows[i];
    parts.push(rowHtml(r, i, r.esVariedad && String(r.doc_id) === prevDoc));
    prevDoc = String(r.doc_id);
  };
  // Lo anotado va por día, del más nuevo al más viejo, con un renglón que
  // dice qué día se anotó. Lo de hace dos meses no queda mezclado con lo de
  // esta semana.
  const emitirPorDia = (indices) => {
    const orden = ordenarPorAnotado(indices, s.rows);
    const porDia = new Map();
    for (const i of orden) porDia.set(s.rows[i].anotado, (porDia.get(s.rows[i].anotado) || 0) + 1);
    let dia = null;
    for (const i of orden) {
      const f = s.rows[i].anotado;
      if (f !== dia) {
        dia = f;
        prevDoc = null;
        const n = porDia.get(f);
        parts.push(`<tr class="cc-dia-cuaderno"><td colspan="10">
          <span class="material-icons">event_note</span>${esc(diaAnotadoTexto(f))}
          <span class="cc-dia-n">${n} ${n === 1 ? 'producto' : 'productos'}</span></td></tr>`);
      }
      emit(i);
    }
  };
  // Con el filtro del cuaderno puesto, todo lo que se ve está anotado: la
  // lista entera va por día y no hay corte de presupuesto que la parta.
  if (s.filtroAnotados) {
    emitirPorDia([...arriba, ...abajo]);
    tbody.innerHTML = parts.join('');
    return;
  }
  // Con el filtro de espera puesto se ve solo eso, en el orden de urgencia:
  // lo primero que hay que volver a pedirle al proveedor queda arriba.
  if (s.filtroEnEspera) {
    [...arriba, ...abajo].forEach(emit);
    tbody.innerHTML = parts.join('');
    return;
  }
  arriba.forEach(emit);
  if (abajo.length) {
    // El corte separa lo que entra en la plata de lo que no. Sin nada arriba no
    // hay nada que separar y la línea quedaba pegada al encabezado, cortando el
    // vacío. Eso pasa por dos motivos distintos y el cartel tiene que decir
    // cuál es: o la plata no alcanza para nada de la lista, o alcanza pero lo
    // que entraba ya está anotado y se fue al fondo. Decir "no entra nada"
    // cuando entran veintisiete y están más abajo es peor que no decir nada.
    const anotadosQueEntran = enElCuaderno.filter(i => s.rows[i].fits).length;
    parts.push(arriba.length
      ? `<tr class="cc-cutoff"><td colspan="10">
          <span class="material-icons">content_cut</span>
          Acá se acaba la plata (${money(disp)}) · lo de abajo no entra en el presupuesto</td></tr>`
      : anotadosQueEntran
      ? `<tr class="cc-sinplata"><td colspan="10">
          <span class="material-icons">edit_note</span>
          Todo lo que entra en ${money(disp)} ya lo anotaste · está abajo, en el cuaderno</td></tr>`
      : `<tr class="cc-sinplata"><td colspan="10">
          <span class="material-icons">info</span>
          Con ${money(disp)} no entra nada de esta lista</td></tr>`);
    prevDoc = null;
    abajo.forEach(emit);
  }
  if (enElCuaderno.length) {
    // Cuántos de los anotados entran en la plata. Sin esto quedan dibujados
    // debajo del corte del presupuesto y parece que se quedaron afuera, cuando
    // el reparto los cuenta igual: son los que ya decidió comprar.
    const contados = enElCuaderno.filter(i => s.rows[i].fits).length;
    const nota = contados
      ? `${contados === enElCuaderno.length ? 'ya están' : `${contados} ya ${contados === 1 ? 'está' : 'están'}`} contados en el presupuesto`
      : 'queda abajo para no taparte lo que falta mirar';
    parts.push(`<tr class="cc-cutoff cc-cutoff-cuaderno"><td colspan="10">
      <span class="material-icons">edit_note</span>
      Esto ya lo anotaste en el cuaderno (${enElCuaderno.length}) · ${nota}</td></tr>`);
    prevDoc = null;
    emitirPorDia(enElCuaderno);
  }
  if (enEspera.length) {
    parts.push(`<tr class="cc-cutoff cc-cutoff-pausa"><td colspan="10">
      <span class="material-icons">pause_circle</span>
      En espera del proveedor (${enEspera.length}) · no cuentan en el presupuesto hasta que vuelvan a entrar</td></tr>`);
    prevDoc = null;
    enEspera.forEach(emit);
  }
  tbody.innerHTML = parts.join('');
}

// ── Tooltip propio ────────────────────────────────────────────────────────────
// El `title` del navegador tarda casi un segundo en aparecer y sale como el
// cuadro negro del sistema, pegado al cursor y sin formato. Este sale al toque
// y con el estilo del panel. Va colgado del <body> porque la tabla scrollea:
// adentro lo recortaría el `overflow` del contenedor.
const _tip = { anchor: null };

function tipEl() {
  let t = document.getElementById('cc-tip');
  if (!t) {
    t = document.createElement('div');
    t.id = 'cc-tip';
    t.className = 'cc-tip';
    t.style.display = 'none';
    document.body.appendChild(t);
  }
  return t;
}

// Cada renglón del texto es una línea: la primera es el título, las que
// empiezan con "·" son los números de la cuenta y el resto queda como nota.
function tipHtml(texto) {
  const lineas = String(texto || '').split('\n').map(l => l.trim()).filter(Boolean);
  if (!lineas.length) return '';
  const partes = [`<div class="cc-tip-head">${esc(lineas[0])}</div>`];
  for (const l of lineas.slice(1)) {
    const dato = l.startsWith('·');
    partes.push(`<div class="${dato ? 'cc-tip-dato' : 'cc-tip-nota'}">${esc(dato ? l.slice(1).trim() : l)}</div>`);
  }
  return partes.join('');
}

function mostrarTip(el) {
  const texto = el.dataset.tip || '';
  if (!texto) return;
  const t = tipEl();
  t.innerHTML = tipHtml(texto);
  t.style.display = 'block';
  _tip.anchor = el;
  // Centrado sobre lo que se está mirando, y abajo si arriba no entra.
  const r = el.getBoundingClientRect();
  const ancho = t.offsetWidth;
  const left = Math.max(8, Math.min(r.left + r.width / 2 - ancho / 2, window.innerWidth - ancho - 8));
  const arriba = r.top - t.offsetHeight - 8;
  t.style.left = `${Math.round(left)}px`;
  t.style.top = `${Math.round(arriba < 8 ? r.bottom + 8 : arriba)}px`;
  window.addEventListener('scroll', ocultarTip, true);
}

function ocultarTip() {
  if (!_tip.anchor) return;
  _tip.anchor = null;
  window.removeEventListener('scroll', ocultarTip, true);
  const t = document.getElementById('cc-tip');
  if (t) { t.style.display = 'none'; t.innerHTML = ''; }
}

function onMouseOver(e) {
  const el = e.target.closest ? e.target.closest('[data-tip]') : null;
  if (!el || el === _tip.anchor) return;
  mostrarTip(el);
}

function onMouseOut(e) {
  if (!_tip.anchor) return;
  const el = e.target.closest ? e.target.closest('[data-tip]') : null;
  if (el !== _tip.anchor) return;
  if (e.relatedTarget && el.contains(e.relatedTarget)) return;
  ocultarTip();
}

// Flecha de tendencia al lado del ritmo. Solo cuando la semana se despegó del
// mes Y hubo movimiento en más de un día: con una sola venta no hay tendencia
// que mostrar, hay una venta.
function tendenciaDe(r) {
  if (!(r.vel_dia_30 > 0) || Number(r.dias_con_mov_7) < 2) return '';
  const rel = r.vel_dia_7 / r.vel_dia_30;
  if (rel >= 1.4) {
    return `<span class="material-icons cc-tend cc-tend-up" title="Se está vendiendo más rápido que el promedio del mes">trending_up</span>`;
  }
  if (rel <= 0.6) {
    return `<span class="material-icons cc-tend cc-tend-down" title="Se está vendiendo más lento que el promedio del mes">trending_down</span>`;
  }
  return '';
}

function rowHtml(r, i, esContinuacion) {
  // Atenuada solo si quedó fuera del plan y el usuario tampoco la marcó a mano.
  const pausado = !r.registrado && !!r.enEspera;
  const espera = !r.registrado && !r.sinCosto && !r.fits && !r.checked && !pausado;
  const anotado = !r.registrado && !!r.anotado && !pausado;
  // Lo que está por la fecha del año se pinta distinto: era el pedido del
  // dueño, poder ver de un vistazo que ese producto no figura porque se esté
  // acabando sino porque se viene el Día de la Madre.
  const porEpoca = !r.registrado && !!r.temporada;
  const cls = [
    r.registrado ? 'cc-row-reg' : '',
    anotado ? 'cc-row-anotado' : '',
    pausado ? 'cc-row-pausa' : '',
    porEpoca ? 'cc-row-epoca' : '',
    espera ? 'cc-row-espera' : '',
    esContinuacion ? 'cc-row-varcont' : '',
  ].filter(Boolean).join(' ');

  // Un solo chip por fila. El nivel ya lo dice el orden de la lista y las
  // píldoras de arriba; "sin stock" ya se ve en la columna Stock (0 en rojo)
  // y en el texto de cobertura. Repetirlo en cada fila era puro ruido.
  // Dos grupos: lo que el producto ES (su nivel, su variante) va al lado del
  // nombre; lo que se puede HACER con él va en su propia línea. Todo junto, el
  // acomodo cambiaba en cada fila según el largo del nombre.
  let chipNivel = '';
  let chip = '';
  if (r.registrado) chipNivel = `<span class="cc-chip cc-chip-ok">registrado</span>`;
  else if (r.tier === 'sisi') chipNivel = `<span class="cc-chip cc-chip-sisi">sí o sí</span>`;

  // El chip de la fecha va SIEMPRE que la haya, aunque el producto ya estuviera
  // en la lista por otra cosa: son dos motivos distintos y los dos importan.
  if (porEpoca) {
    const t = r.temporada;
    const cuando = t.larga && t.diasFaltan <= 0 ? cuandoEs(t)
      : t.diasFaltan <= 0 ? 'hoy' : t.diasFaltan === 1 ? 'mañana' : `en ${t.diasFaltan} días`;
    chip += `<span class="cc-chip cc-chip-epoca${r.temporada_por_pista ? ' es-corazonada' : ''}${r.temporada_a_mano ? ' es-amano' : ''}"
      data-tip="${esc(explicarTemporada({
        temporada: t, empuje: r.temporada_empuje, esperado: r.temporada_esperado,
        stock: r.stockUnits, faltan: r.temporada_faltan, porPista: r.temporada_por_pista,
        porMano: r.temporada_por_mano, estacion: r.temporada_estacion,
      }) + (r.temporada_a_mano && !r.temporada_por_mano ? '\nLo agregaste vos a esta fecha.' : ''))}"><span class="material-icons">event</span>${esc(t.nombre)} · ${cuando}</span>`;
    // Sacarlo de la fecha, pegado al chip: es la acción de ESE chip y así se
    // entiende sin explicación. El dueño sabe cuándo el sistema se equivocó, y
    // la corrección queda para las próximas veces.
    chip += `<button type="button" class="cc-quitar-fecha" data-action="sacar-de-fecha"
      data-idx="${i}" aria-label="Sacar de ${esc(t.nombre)}"
      title="Sacar este producto de ${esc(t.nombre)}. Queda guardado para la próxima.">
      <span class="material-icons">close</span><span class="cc-quitar-txt">sacar</span></button>`;
  }

  // Marca "ya lo anoté en el cuaderno": chip con la fecha + botón para prender
  // o sacar la marca. No toca la selección ni el presupuesto: es solo para no
  // volver a anotar lo mismo cada vez que se repasa la lista.
  const fAnot = anotado ? `${r.anotado.slice(8, 10)}/${r.anotado.slice(5, 7)}` : '';
  const refresca = cuandoSeRefresca();
  if (anotado) chip += `<span class="cc-chip cc-chip-anotado" title="Lo anotaste en el cuaderno el ${fAnot}. Queda marcado hasta que lo compres o le saques la marca${refresca ? `; si sigue faltando, ${refresca} vuelve a su lugar en la lista` : ''}.">en el cuaderno ${fAnot}</span>`;
  const btnAnotar = r.registrado ? '' :
    `<button type="button" class="cc-anotar${anotado ? ' is-on' : ''}" data-action="anotar" data-idx="${i}"
       title="${anotado ? 'Sacar la marca del cuaderno' : 'Marcar que ya lo anotaste en el cuaderno'}">
       <span class="material-icons">edit_note</span></button>`;
  // Sumar el producto a una temporada o fecha, desde la misma fila: el dueño
  // ve guantes en la lista y con dos toques quedan en el Invierno para siempre.
  // En espera: el proveedor no lo tiene. Chip con la fecha desde que se espera
  // + botón para prender o sacar la marca.
  const fEsp = pausado ? `${r.enEspera.slice(8, 10)}/${r.enEspera.slice(5, 7)}` : '';
  if (pausado) chip += `<span class="cc-chip cc-chip-pausa" title="En espera desde el ${fEsp}: el proveedor no lo tiene. No cuenta en el presupuesto. Sacale la marca cuando vuelva a conseguirse; si entra stock, sale sola de la lista${refresca ? `; si sigue faltando, ${refresca} vuelve sola a la lista para revisarlo de nuevo con el proveedor` : ''}.">en espera desde ${fEsp}</span>`;
  const btnEspera = r.registrado ? '' :
    `<button type="button" class="cc-anotar cc-btn-pausa${pausado ? ' is-on' : ''}" data-action="en-espera" data-idx="${i}"
       title="${pausado ? 'Volver a la lista: el proveedor ya lo tiene' : 'Poner en espera: el proveedor no lo tiene o no hay stock. Baja al fondo y deja de contar en el presupuesto'}">
       <span class="material-icons">${pausado ? 'play_circle' : 'pause_circle'}</span></button>`;
  const btnTemporada = r.registrado ? '' :
    `<button type="button" class="cc-anotar cc-btn-temp" data-action="menu-temporada" data-idx="${i}"
       aria-haspopup="menu" title="Sumar a una temporada (Invierno, Verano) o a una fecha">
       <span class="material-icons">event_available</span></button>`;
  // Los botones van juntos: si no entran al lado del chip bajan los tres, no
  // uno solo colgado en otra línea.
  const botones = btnTemporada + btnAnotar + btnEspera;
  const chipAcciones = chip + (botones ? `<span class="cc-prod-btns">${botones}</span>` : '');

  const checkbox = pausado
    ? `<span class="material-icons cc-check-off" title="En espera del proveedor: no se compra por ahora">pause</span>`
    : r.sinCosto || r.registrado
    ? `<span class="material-icons cc-check-off" title="${r.sinCosto ? 'Sin costo cargado' : 'Ya registrado'}">${r.sinCosto ? 'block' : 'check_circle'}</span>`
    : `<input type="checkbox" class="cc-check" data-idx="${i}"${r.checked ? ' checked' : ''} />`;

  // Ritmo: el número con el que se decide (mes corregido por estos días) y, en
  // el tooltip, las dos ventanas por separado. La flecha aparece solo cuando la
  // semana se despegó del mes lo suficiente como para cambiar la decisión.
  const ritmoTxt = r.vel_semana >= 1
    ? `~${fmt(Math.round(r.vel_semana), 0)}/sem`
    : (r.vel_semana > 0 ? '<1/sem' : '—');
  const ritmoTitle = r.vel_dia > 0
    ? [
        `Ritmo con el que se decide: ~${fmt(r.vel_semana, 1)} por semana`,
        r.semanas_observadas > 0
          ? `Se vendió en ${fmt(r.semanas_con_venta, 0)} de las últimas ${fmt(r.semanas_observadas, 0)} semanas`
          : '',
        `Últimos 30 días: ${fmt(r.unidades_ventana, 0)} unidades`,
        `Últimos ${VENTANA_CORTA_DIAS} días: ${fmt(r.unidades_7, 0)} unidades en ${fmt(r.dias_con_mov_7, 0)} día(s) distintos`,
        r.dias_con_mov_7 <= 1 && r.unidades_7 > 0
          ? 'Una sola venta en la semana no cuenta como ritmo: manda lo de las doce semanas.'
          : '',
        'Las ventas grandes sueltas no inflan el ritmo: ningún día cuenta más que tres días normales.',
      ].filter(Boolean).join('\n')
    : 'Sin ventas registradas en las últimas doce semanas';
  const tendencia = tendenciaDe(r);
  const ritmo = `<span class="cc-tip-ancla" data-tip="${esc(ritmoTitle)}">${ritmoTxt}${tendencia}</span>`;

  const esPack = r.esVariedad && r.packSize > 0;
  const costo = r.sinCosto
    ? `<input type="text" inputmode="numeric" class="cc-cost" data-idx="${i}" placeholder="${esPack ? 'costo pack' : 'costo'}"
         title="Cargá el costo ${esPack ? `del pack (${r.packSize} u)` : 'unitario'} acá — se guarda también en el Catálogo" />`
    : `<span title="${esPack ? `Costo por pack de ${r.packSize} u` : 'Costo unitario'}">${money(r.cost, 0)}</span>`;
  const qtyTitle = esPack
    ? `Packs/rollos de ${r.packSize} unidades`
    : (r.packSize > 1 ? `Se redondea a packs de ${r.packSize} unidades` : 'Unidades a comprar');
  const subtotal = r.sinCosto ? '—' : money(r.subtotal, 0);
  const acumulado = r.fits ? money(r.acumulado, 0) : '—';   // solo tiene sentido dentro del plan

  // Cobertura, por qué está donde está y plata en riesgo, en UNA línea apagada:
  // con una fila por producto se lee igual, y la página deja de ser una pared
  // de texto rojo repetido.
  const detalles = [];
  if (r.cobertura_texto) detalles.push(esc(r.cobertura_texto));
  for (const m of motivosUrgencia(r)) detalles.push(esc(m));
  if (porEpoca) {
    // Sin repetir la fecha ni los días: eso ya está en el chip de arriba.
    detalles.push(esc(motivoTemporada({
      temporada: r.temporada, empuje: r.temporada_empuje, porPista: r.temporada_por_pista,
      porMano: r.temporada_por_mano, estacion: r.temporada_estacion,
    }, { conFecha: false })));
    if (r.temporada_estacion && r.temporada_estacion.fuente !== 'exhibir' && r.temporada_faltan > 0) {
      detalles.push(`faltan ~${fmt(Math.ceil(r.temporada_faltan), 0)} para los próximos ${r.temporada.diasCompra || 30} días`);
    } else if (!r.temporada_estacion && !r.temporada_por_pista && r.temporada_faltan > 0) {
      detalles.push(`faltan ~${fmt(Math.ceil(r.temporada_faltan), 0)} para llegar igual que la vez pasada`);
    }
  }
  if (!r.registrado && r.tier !== 'opcional' && r.perdidaSemana > 0) {
    detalles.push(`dejás de vender ~${money(r.perdidaSemana)}/sem si falta`);
  }

  const stk = stockRealDe(r);
  const stockTitle = [stk.title, 'Stock real leído del Catálogo'].filter(Boolean).join('\n');
  // Stock en negativo: se vendió más de lo que figuraba cargado. No cambia el
  // orden (para la lista es "no hay"), pero dice que el número no es real.
  if (!r.registrado && stk.total < 0) {
    detalles.push(`el stock figura en ${fmt(stk.total, 0)}: se vendió más de lo cargado, conviene contarlo`);
  }
  const mini = minimoDeFila(r);
  const minHtml = !mini ? '' : `<div class="cc-stock-min${mini.min > 0 ? '' : ' is-vacio'}${mini.sospechoso ? ' is-raro' : ''}"
      data-tip="${esc(mini.title)}">${mini.sospechoso ? '<span class="material-icons">help_outline</span>' : ''}${esc(mini.texto)}</div>`;

  // Variantes: nombre BASE del producto + chip violeta con la variante, así se
  // ve de qué producto es. Consecutivas del mismo producto van con ↳ enganchado.
  const nombreBase = r.esVariedad && r.producto?.nombre ? r.producto.nombre : r.nombre;
  const varChip = r.esVariedad
    ? `<span class="cc-chip cc-chip-varnt" title="Variante de ${esc(nombreBase)}"><span class="material-icons">palette</span>${esc(r.variedad || '(sin nombre)')}</span>`
    : '';

  return `<tr class="${cls}" data-idx="${i}">
    <td style="text-align:center">${checkbox}</td>
    <td style="text-align:center">
      <span class="cc-urg cc-urg-${r.tier}" data-tip="${esc(explicarUrgencia(r))}">${fmt(Math.round(r.urgencia), 0)}</span>
    </td>
    <td>
      <div class="cc-prod">
        ${esContinuacion ? '<span class="material-icons cc-var-arrow" title="Otra variante del producto de arriba">subdirectory_arrow_right</span>' : ''}
        <button type="button" class="cc-prod-btn" data-action="ver-catalogo" data-doc="${esc(String(r.doc_id))}"
                title="Abrir este producto en el Catálogo">${esc(nombreBase)}<span class="material-icons">open_in_new</span></button>
        ${varChip}${chipNivel}
      </div>
      ${chipAcciones ? `<div class="cc-prod-acc">${chipAcciones}</div>` : ''}
      ${detalles.length ? `<div class="cc-cob">${detalles.join(' · ')}</div>` : ''}
    </td>
    <td>
      <span class="badge badge-gray"${r.marca ? ` title="Marca: ${esc(r.marca)}"` : ''}>${esc(r.rubro || 'Sin rubro')}</span>
      ${(r.sub_rubro || r.proveedor) ? `<div class="cc-rubro-sub">${[r.sub_rubro, r.proveedor].filter(Boolean).map(esc).join(' · ')}</div>` : ''}
    </td>
    <td class="cc-stock${stk.total <= 0 ? ' is-cero' : ''}"><span class="cc-stock-val" data-tip="${esc(stockTitle)}">${esc(stk.texto)}</span>${minHtml}</td>
    <td style="text-align:right">${ritmo}</td>
    <td style="text-align:center">
      <input type="text" inputmode="numeric" class="cc-qty" data-idx="${i}" value="${r.qty}" title="${qtyTitle}"${r.registrado ? ' disabled' : ''} />
    </td>
    <td style="text-align:right">${costo}</td>
    <td style="text-align:right">${subtotal}</td>
    <td style="text-align:right;color:var(--text-muted)">${acumulado}</td>
  </tr>`;
}

// ── Pintado: resumen del plan ─────────────────────────────────────────────────
function paintPlan() {
  const el = document.getElementById('cc-plan');
  if (!el) return;
  const { items, total } = planSeleccionado();
  const disp = budgetActivo();
  const restante = disp - total;
  const pasado = restante < 0;
  el.innerHTML = `
    <div class="cc-plan-line"><span>Seleccionados</span><b>${items.length}</b></div>
    <div class="cc-plan-line"><span>Total plan</span><b>${money(total)}</b></div>
    <div class="cc-plan-line ${pasado ? 'cc-plan-over' : 'cc-plan-ok'}">
      <span>${pasado ? 'Te pasás por' : 'Te queda'}</span><b>${money(Math.abs(restante))}</b>
    </div>`;
}

// ── Ajustes de rentabilidad ───────────────────────────────────────────────────
function paintAjustes() {
  const el = document.getElementById('cc-ajustes');
  if (!el) return;
  if (!_state.ajustesOpen) { el.style.display = 'none'; el.innerHTML = ''; return; }
  const c = _state.comprasCfg;
  el.style.display = 'block';
  el.innerHTML = `
    <div class="cc-ajustes-grid">
      <div class="cc-reg-field">
        <label>Rentabilidad a separar (monto fijo)</label>
        <input id="cc-aj-monto" type="text" inputmode="numeric" value="${c.rentabilidad_monto != null ? fmt(c.rentabilidad_monto, 0) : ''}" placeholder="ej 250.000" />
      </div>
      <div class="cc-reg-field">
        <label>Piso % de las ventas</label>
        <input id="cc-aj-piso" type="text" inputmode="numeric" value="${c.rentabilidad_piso_pct != null ? c.rentabilidad_piso_pct : ''}" placeholder="ej 20" />
      </div>
      <div class="cc-reg-field">
        <label>Cobertura objetivo (días)</label>
        <input id="cc-aj-cob" type="text" inputmode="numeric" value="${c.cobertura_dias_objetivo != null ? c.cobertura_dias_objetivo : COBERTURA_DEFAULT}" placeholder="${COBERTURA_DEFAULT}" />
      </div>
      <div class="cc-reg-field">
        <label for="cc-aj-cuaderno" title="Ese día, lo anotado en el cuaderno y lo que está en espera del proveedor desde antes vuelven solos a la lista">El cuaderno y la pausa se refrescan</label>
        <select id="cc-aj-cuaderno">
          ${[1, 2, 3, 4, 5, 6, 0].map(d => `<option value="${d}"${diaDeRefresco(c) === d ? ' selected' : ''}>${d === 0 || d === 6 ? `Los ${DIAS_SEMANA[d]}s` : `Los ${DIAS_SEMANA[d]}`}</option>`).join('')}
          <option value="${SIN_REFRESCO}"${diaDeRefresco(c) === SIN_REFRESCO ? ' selected' : ''}>Nunca</option>
        </select>
      </div>
    </div>
    <div class="cc-ajustes-actions">
      <button class="cc-btn-ghost" data-action="ajustes-cancel">Cancelar</button>
      <button class="cc-btn-primary" data-action="ajustes-save">
        <span class="material-icons">save</span> Guardar
      </button>
    </div>
    <div class="cc-ajustes-hint">La rentabilidad efectiva es la mayor entre el monto fijo y el piso % de los ingresos del mes.</div>
    <div class="cc-ajustes-hint">El día que se refresca el cuaderno, lo anotado o puesto en espera antes de ese día que sigue faltando se desmarca solo y vuelve a su lugar en la lista (y lo que estaba en espera vuelve a contar en el presupuesto). Lo que marques ese mismo día o después queda como está hasta la semana que viene.</div>
    <div class="cc-ajustes-hint">La cobertura objetivo es hasta dónde mirás para adelante: con ${COBERTURA_DEFAULT} días, lo que tenga stock para más que eso no urge todavía. Subila para comprar con más anticipación (lo que más se vende sube en la lista y las cantidades sugeridas crecen); bajala para viajes más chicos y más seguidos.</div>`;
}

// ── Resumen por nivel ─────────────────────────────────────────────────────────
// Píldoras con cuánta plata pide cada nivel (a las cantidades actuales) y el
// aviso de productos sin costo cargado, que no se pueden presupuestar.
function paintResumen() {
  const el = document.getElementById('cc-tiers');
  if (!el) return;
  const todas = _state.rows.filter(r => !r.registrado);
  // Lo que está en espera no se puede comprar: no suma en la plata de cada nivel.
  const act = todas.filter(r => !r.enEspera);
  const totalDe = tier => {
    const list = act.filter(r => r.tier === tier && !r.sinCosto);
    return { n: list.length, total: list.reduce((t, r) => t + r.qty * r.cost, 0) };
  };
  const sisi = totalDe('sisi');
  const imp = totalDe('importante');
  const opc = totalDe('opcional');
  const sinCosto = act.filter(r => r.sinCosto);
  const sinCostoImp = sinCosto.filter(r => r.tier !== 'opcional').length;

  const pill = (cls, label, g) => g.n === 0 ? '' :
    `<div class="cc-tier-pill ${cls}">${label} <span>${g.n} · ${money(g.total)}</span></div>`;
  const warnCosto = sinCosto.length === 0 ? '' :
    `<div class="cc-tier-pill cc-tier-nocost" title="Cargales el costo en la columna Costo de la tabla — se guarda en el Catálogo">
       ${sinCosto.length} sin costo${sinCostoImp ? ` (${sinCostoImp} importante${sinCostoImp === 1 ? '' : 's'})` : ''}</div>`;
  const anotados = act.filter(r => r.anotado).length;
  if (anotados === 0) _state.filtroAnotados = false;
  const filtroOn = _state.filtroAnotados;
  const pillAnotados = anotados === 0 ? '' :
    `<button type="button" class="cc-tier-pill cc-tier-anotado${filtroOn ? ' is-on' : ''}" data-action="filtro-anotados"
       title="${filtroOn ? 'Mostrando solo lo del cuaderno. Click para ver la lista completa.' : 'Click para ver solo lo que ya está en el cuaderno'}">
       En el cuaderno <span>${anotados}</span>
       <span class="material-icons">${filtroOn ? 'filter_alt_off' : 'filter_alt'}</span></button>`;
  // Con el filtro del cuaderno puesto aparece la impresión: la hoja para llevar
  // al mayorista y anotar a mano cuánto se compró y se pagó de cada cosa.
  const enEspera = todas.filter(r => r.enEspera).length;
  if (enEspera === 0) _state.filtroEnEspera = false;
  const esperaOn = _state.filtroEnEspera;
  const pillEspera = enEspera === 0 ? '' :
    `<button type="button" class="cc-tier-pill cc-tier-pausa${esperaOn ? ' is-on' : ''}" data-action="filtro-en-espera"
       title="${esperaOn ? 'Mostrando solo lo que está en espera. Click para ver la lista completa.' : 'Click para ver solo lo que está en espera del proveedor'}">
       En espera <span>${enEspera}</span>
       <span class="material-icons">${esperaOn ? 'filter_alt_off' : 'filter_alt'}</span></button>`;
  const btnImprimir = (anotados === 0 || !filtroOn) ? '' :
    `<button type="button" class="cc-tier-pill cc-tier-print" data-action="imprimir-cuaderno"
       title="La lista del cuaderno en una hoja para imprimir o guardar como PDF, con columnas para anotar a mano lo comprado y lo pagado">
       <span class="material-icons">print</span> Imprimir lista</button>`;

  // Lo que está por la fecha del año, en su propia píldora: es plata aparte, de
  // otra decisión. Click para ver sólo eso.
  const epoca = act.filter(r => r.temporada);
  const totalEpoca = epoca.filter(r => !r.sinCosto).reduce((t, r) => t + r.qty * r.cost, 0);
  const epocaOn = !!_state.temporadaFiltro;
  const pillEpoca = epoca.length === 0 ? '' :
    `<button type="button" class="cc-tier-pill cc-tier-epoca${epocaOn ? ' is-on' : ''}" data-action="filtro-epoca"
       data-id="${esc(epocaOn ? _state.temporadaFiltro : (epoca[0].temporada?.id || ''))}"
       title="${epocaOn ? 'Mostrando solo lo de esa fecha. Click para ver la lista completa.' : 'Productos que están acá por la fecha del año que se viene'}">
       <span class="material-icons">event</span> Por la época <span>${epoca.length} · ${money(totalEpoca)}</span></button>`;

  el.innerHTML = pill('cc-tier-sisi', 'Sí o sí', sisi)
    + pill('cc-tier-imp', 'Importante', imp)
    + pill('cc-tier-opc', 'Puede esperar', opc)
    + pillEpoca
    + pillAnotados
    + btnImprimir
    + pillEspera
    + warnCosto;
}

// ── Imprimir la lista del cuaderno ────────────────────────────────────────────
// La hoja A4 para llevar al mayorista: lo anotado agrupado por rubro, con las
// cantidades y costos del plan, y columnas en blanco para tildar y anotar a
// mano cuánto se compró y cuánto se pagó. El armado del HTML es lógica pura
// (lista_cuaderno.js); acá solo se juntan los renglones y se abre la ventana.
function imprimirCuaderno() {
  const fecha = _state.filtroAnotados ? _state.cuadernoFecha : '';
  const items = _state.rows
    .filter(r => r.anotado && !r.registrado && (!fecha || r.anotado === fecha))
    .map(r => {
      const stk = stockRealDe(r);
      return {
        nombre: r.esVariedad && r.producto?.nombre ? r.producto.nombre : r.nombre,
        variedad: r.variedad,
        esVariedad: !!r.esVariedad,
        rubro: r.rubro,
        tier: r.tier,
        qty: r.qty,
        cost: r.cost,
        sinCosto: !!r.sinCosto,
        packSize: r.packSize,
        stockTexto: stk.texto,
        ritmo: r.vel_semana >= 1 ? `~${fmt(Math.round(r.vel_semana), 0)}/sem` : '',
      };
    });
  if (!items.length) return;
  const html = listaCuadernoHtml({ items, fecha: hoyAR() });
  const w = window.open('', '_blank');
  if (!w) {
    alertDialog({ title: 'Popups bloqueados', message: 'No se pudo abrir la hoja de impresión. Habilitá los popups para este sitio.', type: 'warning' });
    return;
  }
  w.document.open();
  w.document.write(html);
  w.document.close();
}

// ── Pintado: lo que se viene por almanaque ────────────────────────────────────
// La franja de arriba del todo: qué fecha se aproxima, cuántos días faltan y
// cuántos productos de la lista son por eso. Aparece a dos meses (lo que pidió
// el dueño) porque el mayorista no viene todas las semanas.
function paintTemporadas() {
  paintEstaciones();
  const el = document.getElementById('cc-epocas');
  if (!el) return;
  const s = _state;
  // Con el panel de fechas abierto, la franja diría lo mismo dos veces.
  if (s.fechasOpen) { el.innerHTML = ''; return; }
  const proximas = s.proximas || [];

  // Nunca se estudiaron las ventas: no hay nada que mostrar todavía, pero sí
  // algo para ofrecer.
  if (!proximas.length) {
    el.innerHTML = s.estudio ? '' : botonEstudiarHtml('Todavía no miré tus ventas viejas para saber qué se vende en cada fecha del año.');
    return;
  }

  const partes = [];
  for (const p of proximas.slice(0, 3)) {
    const n = s.rows.filter(r => r.temporada?.id === p.id && !r.registrado).length;
    const cuando = cuandoEs(p);
    const activo = s.temporadaFiltro === p.id;
    const ideas = ideasQueFaltan(p.id, peekCacheValue('catalogo:all') || []);
    partes.push(`
      <div class="cc-epoca${activo ? ' is-on' : ''}${p.enVenta ? ' cc-epoca-ya' : ''}">
        <div class="cc-epoca-head">
          ${taquitoHtml(p.referencia || p.fecha)}
          <button type="button" class="cc-epoca-tit" data-action="abrir-fecha" data-id="${esc(p.id)}"
                  title="Abrir ${esc(p.nombre)} y ver qué conviene comprar">
            <b>${esc(p.nombre)}</b>
            <span class="cc-epoca-cuando">${esc(fechaLinda(p.fecha))} · ${cuando}</span>
          </button>
          ${n > 0 ? `<button type="button" class="cc-epoca-filtro${activo ? ' is-on' : ''}" data-action="filtro-epoca" data-id="${esc(p.id)}"
             title="${activo ? 'Ver la lista completa' : 'Ver solo lo de esta fecha'}">
             <span class="material-icons">${activo ? 'filter_alt_off' : 'filter_alt'}</span> ${n} en la lista</button>`
            : '<span class="cc-epoca-vacio">nada que reponer para esta fecha</span>'}
        </div>
        ${p.nota ? `<div class="cc-epoca-nota">${esc(p.nota)}</div>` : ''}
        ${(!p.medida && n > 0) ? `<div class="cc-epoca-nota cc-epoca-corazonada">
            <span class="material-icons">lightbulb</span>
            ${p.estacion
              ? `Todavía no hay un ${esc(p.nombre.toLowerCase())} anterior registrado para medirlo: te marco lo que es de la temporada y está en cero, o lo que ya se está vendiendo.`
              : 'Todavía no tengo ventas tuyas de esta fecha para medirla: lo que ves es por el tipo de producto, no por lo que vendiste.'}
          </div>` : ''}
        ${ideas.length ? `<div class="cc-epoca-ideas">
            <span class="material-icons">shopping_bag</span>
            <span>Para esta fecha se suele vender, y no lo encontré en tu catálogo:
              <b>${ideas.slice(0, 6).map(esc).join(' · ')}</b></span>
          </div>` : ''}
      </div>`);
  }

  const viejo = s.estudio && !s.estudioVigente
    ? botonEstudiarHtml(`Lo que sé de las fechas es de hace un tiempo (última vez, hasta el ${fechaLinda(s.estudio.hasta || '')}).`)
    : (!s.estudio ? botonEstudiarHtml('Todavía no miré tus ventas viejas para saber qué se vende en cada fecha.') : '');

  el.innerHTML = `<div class="cc-epocas-wrap">${partes.join('')}</div>${viejo}`;
}

// ── Filtro Invierno / Verano ─────────────────────────────────────────────────
// Pedido del dueño (07/10/2026). Las dos estaciones siempre a la vista en la
// barra de arriba, con la que corresponde marcada sola: "en curso" si ya
// arrancó, "arranca en N días" cuando entra en los dos meses de aviso. Tocar
// una abre su detalle y deja la lista con lo que hace falta para esa
// temporada; volver a tocarla, la lista completa.
function paintEstaciones() {
  const el = document.getElementById('cc-estaciones');
  if (!el) return;
  const s = _state;
  const estaciones = fechasDelAnio(hoyAR()).filter(t => t.estacion);
  el.innerHTML = estaciones.map(t => {
    const temp = temporadaPorId(t.id);
    const on = s.temporadaFiltro === t.id;
    const cerca = !t.enVenta && t.diasFaltan <= t.plazoAviso;
    const estado = t.enVenta ? 'en curso'
      : cerca ? (t.diasFaltan === 1 ? 'arranca mañana' : `arranca en ${t.diasFaltan} días`)
        : `desde ${mesDe(t.fecha)}`;
    const n = s.rows.filter(r => r.temporada?.id === t.id && !r.registrado).length;
    const clase = ['cc-estacion', t.enVenta ? 'is-ya' : (cerca ? 'is-cerca' : ''), on ? 'is-on' : '']
      .filter(Boolean).join(' ');
    const titulo = on ? 'Ver la lista completa'
      : `${t.nombre}: ${t.enVenta ? `en curso hasta el ${fechaLinda(t.hasta)}` : `del ${fechaLinda(t.fecha)} al ${fechaLinda(t.hasta)}`}. Tocá para ver qué hace falta comprar.`;
    return `<button type="button" class="${clase}" data-action="abrir-fecha" data-id="${esc(t.id)}"
        aria-pressed="${on}" title="${esc(titulo)}">
      <span class="material-icons">${esc(temp?.icono || 'event')}</span>
      <span class="cc-estacion-txt"><b>${esc(t.nombre)}</b><span>${esc(estado)}</span></span>
      ${n > 0 ? `<span class="cc-estacion-n">${n}</span>` : ''}
    </button>`;
  }).join('');
}

// ── Menú "Sumar a una temporada" de cada fila ─────────────────────────────────
// El dueño ve un producto en la lista, toca el almanaque de la fila, elige la
// temporada y listo: queda guardado y la próxima vez que se acerque esa época
// el sistema lo trae solo. Primero las estaciones, después las fechas que se
// vienen en el año.
const _menuTemp = { idx: -1, el: null, boton: null };

function claveDeFila(r) {
  return claveProducto(r.producto?.nombre || r.nombre, r.variedad || '');
}

function abrirMenuTemporada(btn) {
  const i = Number(btn.dataset.idx);
  if (_menuTemp.el && _menuTemp.idx === i) { cerrarMenuTemporada(); return; }
  cerrarMenuTemporada();
  const s = _state;
  const r = s.rows[i];
  if (!r || !document.getElementById('cc-root')) return;
  const clave = claveDeFila(r);
  const todas = fechasDelAnio(hoyAR());
  const estaciones = todas.filter(t => t.estacion);
  const fechas = todas.filter(t => !t.estacion && !t.larga).slice(0, 6);

  const opcion = (t, icono) => {
    const manual = !!ajustesDeFecha(s.ajustes, t.id).suma[clave];
    const calculada = !manual && r.temporada?.id === t.id;
    const marcada = manual || calculada;
    const estado = manual ? 'sumado · tocá para sacarlo'
      : calculada ? 'ya está por sus ventas'
        : t.enVenta ? 'en curso' : cuandoEs(t);
    return `<button type="button" role="menuitemcheckbox" aria-checked="${marcada}"
        class="cc-mt-opt${marcada ? ' is-sel' : ''}" data-action="${manual ? 'quitar-fila-de-fecha' : 'sumar-fila-a-fecha'}"
        data-id="${esc(t.id)}" data-idx="${i}"${calculada ? ' disabled' : ''}>
      <span class="material-icons">${marcada ? 'check' : esc(icono)}</span>
      <span class="cc-mt-txt"><b>${esc(t.nombre)}</b><span>${esc(estado)}</span></span>
    </button>`;
  };

  const nombre = r.esVariedad && r.variedad ? `${r.producto?.nombre || r.nombre} · ${r.variedad}` : r.nombre;
  const menu = document.createElement('div');
  menu.className = 'cc-menu-temp';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Sumar a una temporada');
  menu.innerHTML = `
    <div class="cc-mt-tit">Sumar a una temporada<span>${esc(nombre)}</span></div>
    ${estaciones.map(t => opcion(t, temporadaPorId(t.id)?.icono || 'event')).join('')}
    ${fechas.length ? `<div class="cc-mt-sep">Fechas que se vienen</div>${fechas.map(t => opcion(t, 'event')).join('')}` : ''}`;
  // Colgado del body: adentro de la página, un ancestro con `transform` hace
  // que `position: fixed` se mida contra él y el menú quedaba corrido y debajo
  // de la barra lateral. Los clics van al mismo manejador que el resto.
  document.body.appendChild(menu);
  menu.addEventListener('click', onClick);
  _menuTemp.idx = i;
  _menuTemp.el = menu;
  _menuTemp.boton = btn;
  btn.setAttribute('aria-expanded', 'true');
  ubicarMenuTemporada();
  menu.querySelector('.cc-mt-opt:not([disabled])')?.focus({ preventScroll: true });
  document.addEventListener('mousedown', onMenuTempFuera, true);
  document.addEventListener('keydown', onMenuTempTecla, true);
  document.addEventListener('scroll', cerrarMenuTemporada, { capture: true, passive: true });
  window.addEventListener('resize', cerrarMenuTemporada);
}

// Pegado debajo del botón; si no entra abajo, arriba; nunca afuera de la
// pantalla por los costados (en el celular la fila ocupa todo el ancho).
function ubicarMenuTemporada() {
  const { el, boton } = _menuTemp;
  if (!el || !boton) return;
  const b = boton.getBoundingClientRect();
  const ancho = window.innerWidth || document.documentElement.clientWidth || 0;
  // En el celular la barra de navegación de abajo tapa el final de la
  // pantalla: el menú termina donde ella empieza.
  const barra = document.getElementById('bottomNav');
  const tapa = barra && getComputedStyle(barra).display !== 'none' ? barra.getBoundingClientRect().height : 0;
  const alto = (window.innerHeight || document.documentElement.clientHeight || 0) - tapa;
  if (alto > 0) el.style.maxHeight = `${Math.min(440, alto - 16)}px`;
  const m = el.getBoundingClientRect();
  let left = b.left;
  if (ancho && left + m.width > ancho - 8) left = ancho - 8 - m.width;
  if (left < 8) left = 8;
  let top = b.bottom + 6;
  if (alto && top + m.height > alto - 8) {
    // No entra abajo: arriba del botón, y si tampoco, lo más abajo posible
    // sin salirse (el menú tiene scroll propio).
    top = b.top - 6 - m.height > 8 ? b.top - 6 - m.height : Math.max(8, alto - 8 - m.height);
  }
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
}

function cerrarMenuTemporada() {
  document.removeEventListener('mousedown', onMenuTempFuera, true);
  document.removeEventListener('keydown', onMenuTempTecla, true);
  document.removeEventListener('scroll', cerrarMenuTemporada, { capture: true });
  window.removeEventListener('resize', cerrarMenuTemporada);
  _menuTemp.boton?.setAttribute('aria-expanded', 'false');
  _menuTemp.el?.remove();
  _menuTemp.el = null;
  _menuTemp.boton = null;
  _menuTemp.idx = -1;
}

function onMenuTempFuera(e) {
  if (_menuTemp.el?.contains(e.target) || _menuTemp.boton?.contains(e.target)) return;
  cerrarMenuTemporada();
}

function onMenuTempTecla(e) {
  if (!_menuTemp.el) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    const btn = _menuTemp.boton;
    cerrarMenuTemporada();
    btn?.focus({ preventScroll: true });
    return;
  }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const opciones = [..._menuTemp.el.querySelectorAll('.cc-mt-opt:not([disabled])')];
  if (!opciones.length) return;
  e.preventDefault();
  const i = opciones.indexOf(document.activeElement);
  const sig = e.key === 'ArrowDown' ? (i + 1) % opciones.length : (i <= 0 ? opciones.length - 1 : i - 1);
  opciones[sig].focus();
}

/** Suma (o saca) el producto de la fila a una temporada y avisa qué va a pasar. */
function sumarFilaAFecha(idFecha, i, quitar = false) {
  const s = _state;
  const r = s.rows[i];
  cerrarMenuTemporada();
  if (!r || !idFecha) return;
  const t = fechasDelAnio(hoyAR()).find(x => x.id === idFecha);
  const clave = claveDeFila(r);
  const nombre = r.producto?.nombre || r.nombre;
  if (quitar) {
    guardarAjuste(idFecha, clave, 'borrar');
    mostrarToast({
      tono: 'violeta', icono: 'event_busy', etiqueta: t?.nombre || 'Temporada',
      titulo: `${nombre} ya no está en ${t?.nombre || 'esa fecha'}`, duracion: 4000,
    });
    return;
  }
  const [n, c] = clave.split('||');
  guardarAjuste(idFecha, clave, 'sumar', { n: n || normClave(nombre), c: c || '' });
  // Si la temporada ya está a la vista, la fila aparece marcada al instante.
  // Si no, se dice desde cuándo la va a traer: sin esto, sumar algo al
  // invierno en octubre parece que no hizo nada.
  const visible = !!t && (t.enVenta || t.diasFaltan <= t.plazoAviso || s.fechasAbiertas.includes(t.id));
  const desde = t ? sumarDiasYmd(t.fecha, -(Number(t.plazoAviso) || 60)) : '';
  mostrarToast({
    tono: 'verde', icono: temporadaPorId(idFecha)?.icono || 'event_available',
    etiqueta: `Sumado a ${t?.nombre || 'la fecha'}`,
    titulo: nombre,
    detalleHtml: visible
      ? 'Ya figura en la lista con la marca de la temporada.'
      : `Te lo voy a traer solo a partir del ${esc(fechaLinda(desde))}, cuando haya que encargarlo.`,
    duracion: 5000,
  });
}

// ── Panel "Próximas fechas" ───────────────────────────────────────────────────
// Todas las fechas del año que mueven venta, como botones. Pedido del dueño
// (21/09): además del aviso automático a dos meses, quiso poder abrir cualquier
// fecha —aunque falte medio año— y ver qué convendría comprar y cuánto falta.
//
// El color dice de un vistazo en qué está cada una:
//   · naranja → ya se está vendiendo, la fecha es inminente;
//   · azul    → entra en los dos meses de aviso: es hora de encargar;
//   · gris    → todavía falta; se puede abrir igual, para ir mirando.
// Y el contorno punteado, que de esa fecha todavía no hay ventas para medirla.
function paintFechas() {
  const el = document.getElementById('cc-fechas');
  if (!el) return;
  const s = _state;
  if (!s.fechasOpen) { el.style.display = 'none'; el.innerHTML = ''; return; }
  el.style.display = 'block';

  const todas = fechasDelAnio(hoyAR());
  const porFecha = new Map();
  for (const r of s.rows) {
    if (r.registrado || !r.temporada) continue;
    const e = porFecha.get(r.temporada.id) || { n: 0, plata: 0 };
    e.n++;
    if (!r.sinCosto) e.plata += r.qty * r.cost;
    porFecha.set(r.temporada.id, e);
  }

  // Agrupadas por mes, con el mes escrito: es lo que el dueño mira para armar
  // el viaje al mayorista — no compra "para el Día de la Madre", compra "lo de
  // octubre".
  const botonHtml = (t) => {
    const est = estadoDeFecha(s.estudio, t);
    const datos = porFecha.get(t.id);
    const abierta = s.fechasAbiertas.includes(t.id);
    const elegida = s.temporadaFiltro === t.id;
    const cerca = t.diasFaltan <= t.plazoAviso;
    const clase = [
      'cc-fecha',
      t.enVenta ? 'is-ya' : (cerca ? 'is-cerca' : 'is-lejos'),
      est.medida ? '' : 'is-corazonada',
      elegida ? 'is-on' : '',
    ].filter(Boolean).join(' ');
    const cuando = cuandoEs(t);
    const pie = datos
      ? `${datos.n} para comprar${datos.plata > 0 ? ` · ${money(datos.plata)}` : ''}`
      : (abierta || cerca ? 'nada para reponer' : 'tocá para ver');
    return `<button type="button" class="${clase}" data-action="abrir-fecha" data-id="${esc(t.id)}"
        title="${esc(est.medida
          ? `Medido con tus ventas${est.veces > 1 ? ` (${est.veces} pasadas)` : ''}${est.colores?.length ? ` · colores que vuelan: ${est.colores.join(', ')}` : ''}`
          : 'Todavía no hay ventas tuyas de esta fecha: lo que salga es por el tipo de producto')}">
      ${taquitoHtml(t.referencia || t.fecha)}
      <span class="cc-fecha-txt">
        <span class="cc-fecha-nom">${esc(t.nombre)}</span>
        <span class="cc-fecha-cuando">${cuando}</span>
        <span class="cc-fecha-pie">${esc(pie)}</span>
      </span>
    </button>`;
  };

  const porMes = [];
  for (const t of todas) {
    const ref = t.referencia || t.fecha;
    const mes = mesDe(ref);
    const ultimo = porMes[porMes.length - 1];
    if (ultimo && ultimo.mes === mes) ultimo.items.push(t);
    else porMes.push({ mes, anio: ref.slice(0, 4), items: [t] });
  }
  const anioHoy = hoyAR().slice(0, 4);
  const botones = porMes.map(g => `
    <div class="cc-mes">
      <div class="cc-mes-tit">${esc(g.mes)}${g.anio !== anioHoy ? ` <span>${esc(g.anio)}</span>` : ''}</div>
      <div class="cc-mes-grid">${g.items.map(botonHtml).join('')}</div>
    </div>`).join('');

  const elegida = s.temporadaFiltro
    ? todas.find(t => t.id === s.temporadaFiltro) : null;

  el.innerHTML = `
    <div class="cc-fechas-head">
      <span class="material-icons">event</span>
      <b>Las fechas que mueven venta</b>
      <span class="cc-fechas-hint">Tocá una para ver qué convendría comprar. El aviso solo sale a dos meses; acá podés mirar cualquiera.</span>
      <button type="button" class="cc-icon-btn" data-action="fechas" title="Cerrar">
        <span class="material-icons">close</span>
      </button>
    </div>
    ${elegida ? detalleFechaHtml(elegida, porFecha.get(elegida.id)) : ''}
    <div class="cc-fechas-meses">${botones}</div>
    <div class="cc-fechas-leyenda">
      <span><i class="cc-pt is-ya"></i> ya se está vendiendo</span>
      <span><i class="cc-pt is-cerca"></i> hay que encargarlo</span>
      <span><i class="cc-pt is-lejos"></i> todavía falta</span>
      <span><i class="cc-pt is-corazonada"></i> sin ventas para medirla</span>
    </div>`;
}

// El renglón de abajo cuando hay una fecha abierta: qué es, qué se vende y qué
// se suele vender que el catálogo no tiene.
function detalleFechaHtml(t, datos) {
  const s = _state;
  const est = estadoDeFecha(s.estudio, t);
  const ideas = ideasQueFaltan(t.id, peekCacheValue('catalogo:all') || []);
  const partes = [];
  if (est.estacion) {
    partes.push(`<div class="cc-fecha-det-linea"><span class="material-icons">insights</span>
      La cantidad sale de lo que vendiste en el ${esc(t.nombre.toLowerCase())} de ${esc(String(est.estacion.anio))}, llevado al próximo mes. Lo que tenés de sobra no aparece.</div>`);
  } else if (t.estacion) {
    partes.push(`<div class="cc-fecha-det-linea"><span class="material-icons">lightbulb</span>
      Todavía no hay un ${esc(t.nombre.toLowerCase())} anterior registrado: te marco lo que es de la temporada y está en cero, o lo que ya se está vendiendo.</div>`);
  } else if (est.medida) {
    partes.push(`<div class="cc-fecha-det-linea"><span class="material-icons">insights</span>
      Sale de tus ventas${est.veces > 1 ? ` (medida ${est.veces} veces)` : ''}${
        est.colores?.length ? `. Lo que vuela: <b>${est.colores.map(esc).join(' · ')}</b>` : ''}</div>`);
  } else {
    partes.push(`<div class="cc-fecha-det-linea"><span class="material-icons">lightbulb</span>
      Todavía no tengo ventas tuyas de esta fecha: lo que aparece es por el tipo de producto, no por lo que vendiste.</div>`);
  }
  if (t.nota) partes.push(`<div class="cc-fecha-det-linea"><span class="material-icons">info</span>${esc(t.nota)}</div>`);
  if (ideas.length) {
    partes.push(`<div class="cc-fecha-det-linea"><span class="material-icons">shopping_bag</span>
      Se suele vender y no lo encontré en tu catálogo: <b>${ideas.slice(0, 8).map(esc).join(' · ')}</b></div>`);
  }
  const n = datos?.n || 0;
  const aj = ajustesDeFecha(s.ajustes, t.id);
  const nSuma = Object.keys(aj.suma).length;
  const nSaca = Object.keys(aj.saca).length;
  const sacados = Object.entries(aj.saca).map(([clave]) => clave);
  return `<div class="cc-fecha-det">
    <div class="cc-fecha-det-head">
      <b>${esc(t.nombre)}</b>
      <span>${esc(fechaLinda(t.fecha))} · ${esc(cuandoEs(t))}</span>
      ${n > 0
        ? `<span class="cc-fecha-det-n">${n} producto${n === 1 ? '' : 's'} en la lista${datos.plata > 0 ? ` · ${money(datos.plata)}` : ''}</span>`
        : '<span class="cc-fecha-det-n">no encontré nada que reponer para esta fecha</span>'}
      <button type="button" class="cc-btn-ghost" data-action="abrir-fecha" data-id="${esc(t.id)}">
        <span class="material-icons">filter_alt_off</span> Ver la lista completa
      </button>
    </div>
    ${partes.join('')}
    ${(nSuma || nSaca) ? `<div class="cc-fecha-det-linea">
      <span class="material-icons">edit</span>
      <span>Lo corregiste vos: ${nSuma ? `<b>${nSuma}</b> agregado${nSuma === 1 ? '' : 's'}` : ''}${(nSuma && nSaca) ? ' · ' : ''}${nSaca ? `<b>${nSaca}</b> sacado${nSaca === 1 ? '' : 's'}` : ''}.
      ${nSaca ? `<button type="button" class="cc-linkcito" data-action="ver-sacados" data-id="${esc(t.id)}">ver lo sacado</button>` : ''}</span>
    </div>` : ''}
    ${s.verSacados === t.id && sacados.length ? `<div class="cc-sacados">
      ${sacados.map(clave => `<span class="cc-sacado">${esc(nombreDeClave(clave))}
        <button type="button" data-action="devolver-a-fecha" data-id="${esc(t.id)}" data-clave="${esc(clave)}"
                title="Devolverlo a esta fecha">Devolver</button></span>`).join('')}
    </div>` : ''}
    ${agregarAFechaHtml(t)}
  </div>`;
}

// La clave es "nombre||color": para mostrarla alcanza con darla vuelta.
function nombreDeClave(clave) {
  const [nombre, color] = String(clave || '').split('||');
  return color ? `${nombre} · ${color}` : nombre;
}

// Buscador para sumar un producto a esta fecha. Busca en el catálogo entero,
// no sólo en la lista de compras: lo que hay que agregar es justamente lo que
// el sistema no trajo.
function agregarAFechaHtml(t) {
  const s = _state;
  const texto = s.buscarFecha.trim();
  const productos = peekCacheValue('catalogo:all') || [];
  const aj = ajustesDeFecha(s.ajustes, t.id);
  // Lo que ya está en la lista de esa fecha: no tiene sentido ofrecerlo.
  const enLaFecha = new Set(s.rows
    .filter(r => r.temporada?.id === t.id)
    .map(r => claveProducto(r.producto?.nombre || r.nombre, '')));

  const opcion = (p) => {
    const clave = claveProducto(p.nombre, '');
    return {
      nombre: p.nombre, clave, rubro: p.rubro || '',
      ya: !!aj.suma[clave] || enLaFecha.has(clave),
    };
  };

  let resultados = [];
  let sugeridas = false;
  if (texto.length >= 2) {
    const toks = normClave(texto).split(' ').filter(Boolean);
    for (const p of productos) {
      const hay = normClave([p.nombre, p.codigo, p.rubro, p.sub_rubro].filter(Boolean).join(' '));
      if (!toks.every(x => hay.includes(x))) continue;
      resultados.push(opcion(p));
      if (resultados.length >= 10) break;
    }
  } else {
    // Sin escribir nada ya hay algo para tocar. Se ofrece lo que se parece a lo
    // que la fecha ya mueve, del más vendido para abajo.
    //
    // Por SUBRUBRO, no por rubro: los rubros del local son LIBRERÍA (3.592
    // fichas) y MERCERÍA (1.866), así que sugerir "del mismo rubro" para el Día
    // de la Madre devolvía palitos de helado y folios. El subrubro —
    // PORTARETRATOS, BOLSA ORGANZA, TAZA— sí dice algo. El rubro sólo entra
    // cuando la fecha lo declara en sus pistas, y esos son los chicos y
    // específicos: REGALERÍA, JUGUETERÍA, COTILLON, NAVIDAD.
    sugeridas = true;
    const subrubros = new Set();
    for (const r of s.rows) {
      if (r.temporada?.id === t.id && r.sub_rubro) subrubros.add(normClave(r.sub_rubro));
    }
    const rubros = new Set((temporadaPorId(t.id)?.pistas?.rubros || []).map(normClave));
    const ventanas = obtenerVentanasVenta();
    // El rubro que la fecha declara manda sobre el subrubro heredado: para el
    // Día de la Madre, REGALERÍA antes que el papel que entró por PAPELERÍA.
    const delRubro = [], delSubrubro = [];
    const temp = temporadaPorId(t.id);
    for (const p of productos) {
      if (!p?.nombre) continue;
      // Lo que la fecha veta no se ofrece: un mouse no deja de ser un mouse
      // porque lo esté sugiriendo otra pantalla.
      if (estaExcluido(temp, { nombre: p.nombre, subRubro: p.sub_rubro || '' })) continue;
      const esRubro = rubros.has(normClave(p.rubro));
      const esSub = !esRubro && p.sub_rubro && subrubros.has(normClave(p.sub_rubro));
      if (!esRubro && !esSub) continue;
      const clave = claveProducto(p.nombre, '');
      if (enLaFecha.has(clave) || aj.suma[clave] || aj.saca[clave]) continue;
      const r = ritmoDe(ventanas, { nombre: normClave(p.nombre), color: '', docId: String(p.doc_id ?? '') });
      // Del rubro propio de la fecha entra aunque no haya vendido este mes: la
      // regalería rota despacio y el dueño igual la quiere a la vista. Del
      // subrubro heredado, sólo lo que se está vendiendo.
      if (esRubro) delRubro.push({ p, uds: r.unidades });
      else if (r.unidades > 0) delSubrubro.push({ p, uds: r.unidades });
    }
    const porVenta = (a, b) => b.uds - a.uds;
    delRubro.sort(porVenta);
    delSubrubro.sort(porVenta);
    resultados = [...delRubro, ...delSubrubro].slice(0, 6).map(x => opcion(x.p));
  }

  const lista = resultados.length ? `<div class="cc-agregar-res">
      ${resultados.map(r => `<button type="button" class="cc-agregar-opt" data-action="sumar-a-fecha"
          data-id="${esc(t.id)}" data-clave="${esc(r.clave)}" data-nombre="${esc(r.nombre)}"${r.ya ? ' disabled' : ''}>
          <span class="material-icons">${r.ya ? 'check' : 'add'}</span>
          <span class="cc-agregar-nom">${esc(r.nombre)}</span>
          <span class="cc-agregar-rub">${esc(r.rubro)}</span>
        </button>`).join('')}
    </div>`
    : (texto.length >= 2
        ? `<div class="cc-agregar-vacio">Nada del catálogo coincide con "${esc(texto)}"</div>`
        : '');

  return `<div class="cc-agregar">
    <div class="cc-agregar-tope">
      <span class="et-agregar">Sumale productos a esta fecha</span>
      ${sugeridas && resultados.length ? '<span class="cc-agregar-hint">lo que más se vende de los rubros de esta fecha</span>' : ''}
    </div>
    <div class="cc-agregar-campo">
      <span class="material-icons">search</span>
      <input id="cc-buscar-fecha" type="text" autocomplete="off" value="${esc(s.buscarFecha)}"
             placeholder="Buscar en el catálogo…" aria-label="Buscar producto para agregar a ${esc(t.nombre)}" />
      ${s.buscarFecha ? `<button type="button" class="cc-buscar-x" data-action="buscar-fecha-clear"
          aria-label="Limpiar"><span class="material-icons">close</span></button>` : ''}
    </div>
    ${lista}
  </div>`;
}

// Abre (o cierra) una fecha: calcula sus recomendaciones aunque todavía falte
// mucho, y deja la lista filtrada a eso.
function abrirFecha(id) {
  const s = _state;
  if (!id) return;
  if (s.temporadaFiltro === id) {      // ya estaba abierta: se cierra
    s.temporadaFiltro = '';
    paintFechas();
    paintTemporadas();
    paintTable();
    paintResumen();
    return;
  }
  // Abrir una fecha muestra lo que recomienda para ella, venga el click del
  // panel o del nombre en la franja de arriba: si el panel está cerrado, se
  // abre. Sin esto, tocar el nombre filtraba la lista y no se veía por qué.
  s.fechasOpen = true;
  s.temporadaFiltro = id;
  // Una fecha lejana no se calcula sola: recién cuando se la pide.
  if (!s.fechasAbiertas.includes(id) && !s.proximas.some(p => p.id === id)) {
    s.fechasAbiertas = [...s.fechasAbiertas, id];
    mezclarTemporadas();
    recalc(false);
  }
  paintFechas();
  paintTemporadas();
  paintTable();
  paintResumen();
  bajarALaLista();
}

// Al abrir una fecha, llevar la vista a la lista: el dueño toca el nombre para
// VER los productos, y si la tabla queda tres pantallas más abajo no los ve.
function bajarALaLista() {
  // Dos frames después de pintar, no antes: `paintTable` corrige el scroll por
  // su cuenta cuando la lista se achica (`window.scrollBy`), y si se scrollea
  // primero, esa corrección pisa el movimiento y la página no se mueve.
  const ir = () => {
    try {
      // A la tabla: el dueño toca la fecha para VER los productos.
      document.querySelector('.cc-table-card')
        ?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    } catch (_) { /* sin scroll no pasa nada grave */ }
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(ir));
  } else {
    setTimeout(ir, 0);
  }
}

function botonEstudiarHtml(texto) {
  const estudiando = _state.estudiando;
  return `<div class="cc-epoca-estudio">
    <span class="material-icons">auto_graph</span>
    <span>${esc(texto)}</span>
    <button type="button" class="cc-btn-ghost" data-action="estudiar-epocas"${estudiando ? ' disabled' : ''}>
      ${estudiando ? '<span class="material-icons cc-spin">sync</span> Mirando tus ventas…'
                   : '<span class="material-icons">auto_graph</span> Estudiar mis ventas'}
    </button>
  </div>`;
}

const MESES_LARGOS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const MESES_CORTOS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun',
  'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
function fechaLinda(ymdStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymdStr || ''));
  if (!m) return String(ymdStr || '');
  return `${Number(m[3])} de ${MESES_LARGOS[Number(m[2]) - 1] || ''}`;
}
function mesDe(ymdStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymdStr || ''));
  return m ? MESES_LARGOS[Number(m[2]) - 1] || '' : '';
}

// Taquito de almanaque: el mes arriba y el día abajo. El dueño pidió ver "para
// qué mes son" de un vistazo, y una línea de texto que dice "18 de octubre ·
// faltan 27 días" se lee, no se ve. Esto se ve de lejos.
function taquitoHtml(ymdStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymdStr || ''));
  if (!m) return '<span class="material-icons">event</span>';
  return `<span class="cc-taco" aria-hidden="true">
    <span class="cc-taco-mes">${esc(MESES_CORTOS[Number(m[2]) - 1] || '')}</span>
    <span class="cc-taco-dia">${Number(m[3])}</span>
  </span>`;
}

// ── Avisos: tope manual + presupuesto corto para lo SÍ O SÍ ───────────────────
function paintWarn() {
  const el = document.getElementById('cc-warn');
  if (!el) return;
  const s = _state;
  const partes = [];
  if (s.topeManual != null && s.topeManual > s.budget.gastableMes) {
    partes.push(`<div class="cc-warn"><span class="material-icons">warning_amber</span>
      El tope (${money(s.topeManual)}) supera lo que el colchón del mes permite gastar (${money(s.budget.gastableMes)}).</div>`);
  }
  const a = s.alloc;
  if (a && a.sisiCorto) {
    partes.push(`<div class="cc-warn cc-warn-danger"><span class="material-icons">priority_high</span>
      La plata no cubre ni ${MIN_COBERTURA_DIAS} días de lo SÍ O SÍ: necesitás como mínimo
      ${money(a.costoSisiUsado)} y hay ${money(budgetActivo())}. Comprá en orden, de arriba hacia abajo,
      hasta donde llegues.</div>`);
  } else if (a && a.degradado) {
    partes.push(`<div class="cc-warn"><span class="material-icons">content_cut</span>
      Para ${coberturaObjetivo()} días de lo SÍ O SÍ hacen falta ${money(a.costoSisiObjetivo)} y hay
      ${money(budgetActivo())}. Ajusté las cantidades para cubrir ~${a.diasUsados} días
      (${money(a.costoSisiUsado)}) sin dejar ningún imprescindible afuera.</div>`);
  }
  el.innerHTML = partes.join('');
}

// ── Eventos (delegados en el root, que se recrea en cada render completo) ──────
function bindEvents(root) {
  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);
  root.addEventListener('input', onInput);
  root.addEventListener('keydown', onKeydown);
  root.addEventListener('mouseover', onMouseOver);
  root.addEventListener('mouseout', onMouseOut);
}

function onClick(e) {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const s = _state;
  switch (action) {
    case 'period':
      s.period = btn.dataset.period;
      s.topeManual = null;
      { const t = document.getElementById('cc-tope'); if (t) t.value = ''; }
      recalc(true);
      break;
    case 'tope-clear':
      s.topeManual = null;
      { const t = document.getElementById('cc-tope'); if (t) t.value = ''; }
      recalc(true);
      break;
    case 'actualizar':
      actualizar(btn);
      break;
    case 'ajustes':
      s.ajustesOpen = !s.ajustesOpen;
      paintAjustes();
      break;
    case 'ajustes-cancel':
      s.ajustesOpen = false;
      paintAjustes();
      break;
    case 'ajustes-save':
      guardarAjustes();
      break;
    case 'registrar':
      registrarCompra(btn);
      break;
    case 'editar-plata': {
      const form = document.getElementById('cc-plata-form');
      if (!form) break;
      const abierto = form.style.display !== 'none';
      form.style.display = abierto ? 'none' : '';
      if (!abierto) {
        const inp = document.getElementById('cc-plata-input');
        if (inp) { inp.focus(); inp.select(); }
      }
      break;
    }
    case 'plata-save': {
      const v = parseNum((document.getElementById('cc-plata-input') || {}).value);
      if (v == null || v < 0) break;
      guardarPlataManual(v);
      break;
    }
    case 'plata-cancel': {
      const form = document.getElementById('cc-plata-form');
      if (form) form.style.display = 'none';
      break;
    }
    case 'plata-auto':
      guardarPlataManual(null);
      break;
    case 'anotar':
      toggleAnotado(Number(btn.dataset.idx));
      break;
    case 'dia-anterior':
    case 'dia-siguiente': {
      const destino = fechaVecina(opcionesDd(CAMPO_CUADERNO.k), s.cuadernoFecha,
        btn.dataset.action === 'dia-anterior' ? 'anterior' : 'siguiente');
      if (destino) elegirOpcionDd(CAMPO_CUADERNO.k, destino);
      btn.focus({ preventScroll: true });
      break;
    }
    case 'en-espera':
      toggleEnEspera(Number(btn.dataset.idx));
      break;
    case 'filtro-en-espera':
      s.filtroEnEspera = !s.filtroEnEspera;
      if (s.filtroEnEspera) s.filtroAnotados = false;
      paintTable();
      paintResumen();
      break;
    case 'filtro-anotados':
      s.filtroAnotados = !s.filtroAnotados;
      if (s.filtroAnotados) s.filtroEnEspera = false;
      paintTable();
      paintResumen();
      break;
    case 'cuaderno-deshacer':
      deshacerRefrescoCuaderno();
      break;
    case 'cuaderno-visto':
      cerrarAvisoCuaderno();
      break;
    case 'filtro-epoca': {
      const id = btn.dataset.id || '';
      s.temporadaFiltro = s.temporadaFiltro === id ? '' : id;
      paintTemporadas();
      paintFechas();
      paintTable();
      paintResumen();
      break;
    }
    case 'fechas':
      s.fechasOpen = !s.fechasOpen;
      paintFechas();
      break;
    case 'abrir-fecha':
      abrirFecha(btn.dataset.id || '');
      break;
    case 'sacar-de-fecha':
      sacarDeFecha(Number(btn.dataset.idx));
      break;
    case 'sumar-a-fecha':
      sumarAFecha(btn.dataset.id || '', btn.dataset.clave || '', btn.dataset.nombre || '');
      break;
    case 'menu-temporada':
      abrirMenuTemporada(btn);
      break;
    case 'sumar-fila-a-fecha':
      sumarFilaAFecha(btn.dataset.id || '', Number(btn.dataset.idx));
      break;
    case 'quitar-fila-de-fecha':
      sumarFilaAFecha(btn.dataset.id || '', Number(btn.dataset.idx), true);
      break;
    case 'devolver-a-fecha':
      devolverAFecha(btn.dataset.id || '', btn.dataset.clave || '');
      break;
    case 'ver-sacados':
      s.verSacados = s.verSacados === btn.dataset.id ? '' : btn.dataset.id;
      paintFechas();
      break;
    case 'buscar-fecha-clear':
      s.buscarFecha = '';
      paintFechas();
      document.getElementById('cc-buscar-fecha')?.focus();
      break;
    case 'estudiar-epocas':
      estudiarEpocas();
      break;
    case 'imprimir-cuaderno':
      imprimirCuaderno();
      break;
    case 'buscar-clear': {
      s.busqueda = '';
      const inp = document.getElementById('cc-buscar');
      if (inp) { inp.value = ''; inp.focus(); }
      guardarFiltros();
      paintTable();
      break;
    }
    case 'dd-toggle':
      if (_dd.abierto === btn.dataset.campo) cerrarDropdown();
      else abrirDropdown(btn.dataset.campo);
      break;
    case 'dd-opt':
      elegirOpcionDd(btn.dataset.campo, btn.dataset.valor || '');
      break;
    case 'filtros-clear':
      cerrarDropdown();
      s.filtros = filtrosVacios();
      s.cuadernoFecha = '';
      guardarFiltros();
      paintTable();
      break;
    case 'filtros-clear-todo': {
      // Desde el "nada coincide": saca los selects Y la búsqueda de una.
      s.filtros = filtrosVacios();
      s.busqueda = '';
      const inp = document.getElementById('cc-buscar');
      if (inp) inp.value = '';
      guardarFiltros();
      paintTable();
      break;
    }
    case 'ver-catalogo':
      window.__pendingCatalogoOpen = btn.dataset.doc;
      window.__catalogoVolverA = 'centro_compras';
      if (typeof window.navigateToPage === 'function') window.navigateToPage('catalogo');
      break;
  }
}

function onChange(e) {
  const s = _state;
  if (e.target.classList.contains('cc-check')) {
    const i = Number(e.target.dataset.idx);
    if (s.rows[i]) s.rows[i].checked = e.target.checked;
    paintPlan();
    return;
  }
  if (e.target.classList.contains('cc-qty')) {
    const i = Number(e.target.dataset.idx);
    const r = s.rows[i];
    if (!r) return;
    const v = parseNum(e.target.value);
    r.qty = v != null && v >= 0 ? Math.round(v) : 0;
    r.qtyManual = true;    // la asignación de presupuesto ya no le pisa la cantidad
    recalc(false);         // recomputa acumulado/corte sin tocar la selección manual
    return;
  }
  if (e.target.classList.contains('cc-cost')) {
    const i = Number(e.target.dataset.idx);
    const r = s.rows[i];
    if (!r) return;
    const v = parseNum(e.target.value);
    if (!(v > 0)) return;
    r.cost = v;
    r.sinCosto = false;
    // En variedades el input pide el costo del PACK; el catálogo guarda costo
    // por unidad suelta (convención de la valorización de stock).
    const costoUnidad = (r.esVariedad && r.packSize > 0) ? v / r.packSize : v;
    if (r.producto) r.producto.costo = costoUnidad;
    guardarCostoCatalogo(r.doc_id, costoUnidad);
    recalc(false);
    if (r.fits && !r.checked) {
      r.checked = true;
      paintTable();
      paintPlan();
    }
    return;
  }
  if (e.target.id === 'cc-medio') { s.medio = fuenteValida(e.target.value); return; }
  if (e.target.id === 'cc-fecha') { s.fecha = e.target.value || hoyAR(); return; }
}

let _topeTimer = null;
let _buscarTimer = null;
let _buscarFechaTimer = null;
function onInput(e) {
  const s = _state;
  if (e.target.id === 'cc-tope') {
    clearTimeout(_topeTimer);
    _topeTimer = setTimeout(() => {
      const v = parseNum(e.target.value);
      s.topeManual = (v != null && v > 0) ? v : null;
      recalc(true);
    }, 250);
    return;
  }
  if (e.target.id === 'cc-buscar') {
    clearTimeout(_buscarTimer);
    _buscarTimer = setTimeout(() => {
      s.busqueda = e.target.value.trim();
      guardarFiltros();
      paintTable();
    }, 150);
    return;
  }
  if (e.target.id === 'cc-buscar-fecha') {
    clearTimeout(_buscarFechaTimer);
    _buscarFechaTimer = setTimeout(() => {
      s.buscarFecha = e.target.value;
      paintFechas();
      // El repintado reemplaza el input: hay que devolverle el foco y el cursor.
      const inp = document.getElementById('cc-buscar-fecha');
      if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
    }, 200);
    return;
  }
  if (e.target.id === 'cc-prov') { s.proveedor = e.target.value; return; }
  // Lupa adentro del desplegable: filtra las opciones del panel abierto.
  if (e.target.classList.contains('cc-dd-input')) {
    if (_dd.abierto === e.target.dataset.campo) repintarListaDd(e.target.dataset.campo);
  }
}

// ── Actualizar (re-fetch stock/ritmo + Balance) ───────────────────────────────
async function actualizar(btn) {
  const s = _state;
  btn.classList.add('cc-spin');
  try {
    const [alertas, diasDoc, balCfg] = await Promise.all([
      refrescarAlertas({ silent: true }),
      loadDiasMes(_db, s.ym),
      loadBalanceConfig(_db),
    ]);
    s.alertasBase = alertas;
    s.diasDoc = diasDoc || { ym: s.ym, dias: {} };
    s.balCfg = balCfg || {};
    s.budget = computeBudget(s.balCfg, s.diasDoc, s.comprasCfg, s.ym);
    s.rows = buildRows(fuentesCompra(alertas, s.comprasCfg), s.comprasCfg);
    mezclarTemporadas();
    recalc(true);
  } catch (e) {
    console.error('[centro_compras] actualizar:', e);
  } finally {
    btn.classList.remove('cc-spin');
  }
}

// ── Guardar ajustes ───────────────────────────────────────────────────────────
async function guardarAjustes() {
  const s = _state;
  const monto = parseNum((document.getElementById('cc-aj-monto') || {}).value) || 0;
  const piso = parseNum((document.getElementById('cc-aj-piso') || {}).value) || 0;
  const cob = Math.max(1, Math.round(parseNum((document.getElementById('cc-aj-cob') || {}).value) || COBERTURA_DEFAULT));
  const partial = {
    rentabilidad_monto: monto,
    rentabilidad_piso_pct: piso,
    cobertura_dias_objetivo: cob,
  };
  const selCuaderno = document.getElementById('cc-aj-cuaderno');
  if (selCuaderno) {
    const dia = diaDeRefresco({ cuaderno_refresco_dia: selCuaderno.value });
    if (dia !== diaDeRefresco(s.comprasCfg)) {
      partial.cuaderno_refresco_dia = dia;
      // El día nuevo arranca la semana que viene. Si no, pasar del lunes al
      // miércoles un jueves desmarcaría lo anotado el lunes para el viaje de hoy.
      const corte = ultimoDiaDeRefresco(hoyAR(), dia);
      if (corte) partial.cuaderno_refrescado = corte;
    }
  }
  s.comprasCfg = { ...s.comprasCfg, ...partial };
  try {
    await saveComprasConfig(_db, partial);
  } catch (e) {
    console.error('[centro_compras] guardar ajustes:', e);
    await alertDialog({ title: 'No se pudo guardar', message: 'Revisá la conexión e intentá de nuevo.', type: 'error' });
    return;
  }
  // La cobertura cambia las cantidades sugeridas → reconstruir filas.
  s.budget = computeBudget(s.balCfg, s.diasDoc, s.comprasCfg, s.ym);
  s.rows = buildRows(fuentesCompra(s.alertasBase, s.comprasCfg), s.comprasCfg);
  mezclarTemporadas();
  s.ajustesOpen = false;
  paintAjustes();
  recalc(true);
}

// Persiste el costo cargado desde la tabla en el producto del Catálogo, para que
// quede para siempre (acá, en Catálogo y en la próxima compra). Falla en silencio:
// la fila ya quedó presupuestada en memoria igual.
function guardarCostoCatalogo(docId, costo) {
  if (!_db || !docId) return;
  updateDoc(doc(_db, 'catalogo', String(docId)), { costo, ultima_actualizacion: serverTimestamp() })
    .catch(e => console.warn('[centro_compras] no se pudo guardar el costo en catálogo:', e));
}

// ── Registrar compra ──────────────────────────────────────────────────────────
async function registrarCompra(btn) {
  const s = _state;
  const { items, total } = planSeleccionado();
  if (!items.length) {
    await alertDialog({ title: 'Nada seleccionado', message: 'Marcá al menos un producto con costo cargado.', type: 'warning' });
    return;
  }
  const fecha = s.fecha || hoyAR();
  const proveedor = (document.getElementById('cc-prov')?.value || s.proveedor || '').trim();
  const medio = fuenteValida((document.getElementById('cc-medio') || {}).value || s.medio);

  const ok = await confirmDialog({
    title: 'Registrar compra',
    message: `Vas a registrar <b>${items.length}</b> producto(s) por <b>${money(total)}</b>`
      + `${proveedor ? ` en <b>${esc(proveedor)}</b>` : ''} (${MEDIOS.find(m => m.k === medio)?.label}) el ${fecha}.`
      + `<br><br>Queda como gasto de inversión en el Balance del día y baja el presupuesto.`,
    confirmText: 'Registrar',
    cancelText: 'Cancelar',
  });
  if (!ok) return;

  const ymF = fecha.slice(0, 7);
  const DD = fecha.slice(8, 10);
  const lineas = items.map(r => ({
    proveedor: proveedor || 'Compra',
    rubro: r.rubro || '',
    medio,
    monto: r.qty * r.cost,
    origen: 'centro_compras',
    doc_id: r.doc_id,
  }));

  btn.disabled = true;
  try {
    // Re-leer el día justo antes de escribir (el array se reemplaza entero, no se
    // mergea) para no pisar una edición hecha desde el Balance.
    const mesDoc = await loadDiasMes(_db, ymF);
    const dia = (mesDoc?.dias?.[DD]) || { fecha, ingresos: [], compras: [] };
    dia.compras = [...(dia.compras || []), ...lineas];
    await saveDiasMes(_db, ymF, { dias: { [DD]: dia } });
  } catch (e) {
    console.error('[centro_compras] registrar:', e);
    btn.disabled = false;
    await alertDialog({ title: 'No se pudo registrar', message: 'Revisá la conexión e intentá de nuevo.', type: 'error' });
    return;
  }
  btn.disabled = false;

  // Update en vivo: marcar filas registradas, subir lo comprado, bajar el semáforo.
  // La marca del cuaderno se limpia sola: si se registró la compra, ya no hay
  // nada pendiente de conseguir.
  const idsReg = new Set(items.map(r => r.doc_id));
  const anotDel = {};
  const espDel = {};
  s.rows.forEach(r => {
    if (idsReg.has(r.doc_id)) {
      r.registrado = true;
      r.checked = false;
      if (r.anotado) { anotDel[keyAnotado(r)] = deleteField(); r.anotado = null; }
      if (r.enEspera) { espDel[keyAnotado(r)] = deleteField(); r.enEspera = null; }
    }
  });
  if (Object.keys(espDel).length) {
    const mapa = { ...(s.comprasCfg.en_espera || {}) };
    for (const k of Object.keys(espDel)) delete mapa[k];
    s.comprasCfg = { ...s.comprasCfg, en_espera: mapa };
    saveComprasConfig(_db, { en_espera: espDel })
      .catch(e => console.warn('[centro_compras] limpiar esperas compradas:', e));
  }
  if (Object.keys(anotDel).length) {
    const mapa = { ...(s.comprasCfg.anotados || {}) };
    for (const k of Object.keys(anotDel)) delete mapa[k];
    s.comprasCfg = { ...s.comprasCfg, anotados: mapa };
    saveComprasConfig(_db, { anotados: anotDel })
      .catch(e => console.warn('[centro_compras] limpiar anotados comprados:', e));
  }
  // Reflejar la compra en el diasDoc en memoria (por si se registra otra en la
  // sesión) — solo si la fecha cae en el mes del semáforo.
  if (ymF === s.ym) {
    if (!s.diasDoc.dias) s.diasDoc.dias = {};
    const diaMem = s.diasDoc.dias[DD] || { fecha, ingresos: [], compras: [] };
    diaMem.compras = [...(diaMem.compras || []), ...lineas];
    s.diasDoc.dias[DD] = diaMem;
  }
  // Recomputar el presupuesto completo (respeta el monto manual si está activo).
  s.budget = computeBudget(s.balCfg, s.diasDoc, s.comprasCfg, s.ym);

  // Reset de selección: con el presupuesto que quedó, el plan se rearma con lo
  // que todavía entra (si no, quedan tildadas filas que ya no alcanza a pagar).
  recalc(true);
}
