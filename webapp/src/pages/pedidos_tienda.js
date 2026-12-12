/**
 * Pedidos de la tienda online.
 *
 * La otra mitad del aviso: pedidos_watcher.js hace sonar la campana cuando entra
 * un pedido, y esta pantalla es donde se trabaja. Sin ella el aviso no lleva a
 * ningun lado.
 *
 * Esta pensada para el mostrador, no para un escritorio: el pedido se lee de
 * arriba abajo en el orden en que hace falta (quien es, como lo recibe, que
 * lleva, cuanto es) y cada tarjeta tiene un solo boton grande que lo empuja al
 * paso siguiente. Elegir el estado de una lista desplegable obliga a saber cual
 * viene despues; el boton ya lo sabe.
 */
import { collection, doc, onSnapshot, query, orderBy, limit } from 'firebase/firestore';
import { updateDoc, runTransaction, getDoc } from '../firestore_rapido.js';
import { marcarVisto } from '../pedidos_watcher.js';
import { registrarEntrega } from '../entregar_pedido.js';
import { enlaceAviso, whatsappDe } from '../avisos_pedido.js';
import { imprimirPedido } from '../ticket_pedido.js';
import { leerDocRapido } from '../config.js';
import { avisarAlCliente } from '../avisos_cliente.js';
import { verFotoGrande } from '../components/dialogs.js';
import { auth } from '../auth.js';
// Los botones de esta pantalla son los mismos que los de las otras dos de la
// sección. Sin esta línea salían sin estilo: la hoja la importaban solo el
// catálogo y la configuración, y entrar directo a Pedidos no la cargaba nunca.
import '../styles/tienda.css';

// El camino normal de un pedido. `cancelado` queda afuera a proposito: no es un
// paso, es una salida.
const FLUJO = {
  nuevo:      { etiqueta: 'Nuevo',        color: '#2f7a3d', icono: 'fiber_new',        siguiente: 'preparando' },
  preparando: { etiqueta: 'Preparando',   color: '#0d6efd', icono: 'inventory',        siguiente: 'listo' },
  listo:      { etiqueta: 'Listo',        color: '#7b3fa6', icono: 'check_circle',     siguiente: null },
  en_camino:  { etiqueta: 'En camino',    color: '#fd7e14', icono: 'local_shipping',   siguiente: 'entregado' },
  entregado:  { etiqueta: 'Entregado',    color: '#6c757d', icono: 'done_all',         siguiente: null },
  cancelado:  { etiqueta: 'Cancelado',    color: '#dc3545', icono: 'cancel',           siguiente: null },
};

// Un pedido listo sigue caminos distintos segun como lo reciba el cliente: el
// que retira se entrega en el mostrador, el de delivery todavia tiene que salir.
function siguienteDe(pedido) {
  if (pedido.estado === 'listo') {
    return pedido?.entrega?.modo === 'delivery' ? 'en_camino' : 'entregado';
  }
  return FLUJO[pedido.estado]?.siguiente || null;
}

const ETIQUETA_ACCION = {
  preparando: 'Empezar a preparar',
  listo:      'Marcar listo',
  en_camino:  'Salió el reparto',
  entregado:  'Entregado',
};

// El color del botón no siempre es el del estado al que lleva. "Entregado" en
// gris —el gris con el que después se marca el pedido cerrado— parece un botón
// apagado, justo el que cierra la venta.
const COLOR_ACCION = { ...Object.fromEntries(
  Object.entries(FLUJO).map(([k, v]) => [k, v.color])), entregado: '#2f7a3d' };

const FILTROS = [
  { clave: 'pendientes', texto: 'Pendientes', estados: ['nuevo', 'preparando', 'listo', 'en_camino'] },
  { clave: 'nuevo',      texto: 'Nuevos',     estados: ['nuevo'] },
  { clave: 'cobrar',     texto: 'Sin cobrar', estados: null, cumple: p => faltaCobrar(p) },
  { clave: 'entregado',  texto: 'Entregados', estados: ['entregado'] },
  { clave: 'todos',      texto: 'Todos',      estados: null },
];

function entraEnFiltro(f, p) {
  if (f?.cumple) return f.cumple(p);
  return !f?.estados || f.estados.includes(p.estado);
}

/* ── El cobro en la caja ─────────────────────────────────────────────────── */

// Minutos que dura la marca de "lo está cobrando esta caja" (MINUTOS_MARCA en
// pos_system/models/pedido_tienda.py): pasado ese tiempo sin renovar, la caja
// se colgó o cerró la pantalla.
const MINUTOS_MARCA = 5;

function fechaDe(marca) {
  if (!marca) return null;
  const f = marca.toDate ? marca.toDate() : new Date(marca);
  return Number.isNaN(f.getTime()) ? null : f;
}

function cobrado(p) { return p?.cobro?.estado === 'hecho'; }

/** Venta TIENDA registrada por el panel antes del 16-09: no pasa por la caja. */
function registradoPorElPanel(p) {
  return p?.venta_registrada === true && String(p?.venta_id || '').startsWith('TIENDA_') && !cobrado(p);
}

export function faltaCobrar(p) {
  return p?.estado === 'entregado' && !cobrado(p) && !registradoPorElPanel(p);
}

export function cobrandoAhora(p, ahora = Date.now()) {
  if (p?.cobro?.estado !== 'en_curso') return false;
  const desde = fechaDe(p.cobro.desde);
  return !desde || (ahora - desde.getTime()) < MINUTOS_MARCA * 60_000;
}

function quienTexto(m) {
  const pc = m?.pc_nombre || m?.pc_id || 'una caja';
  return m?.cajero ? `${pc} (${m.cajero})` : pc;
}

function etiquetaPago(pago) {
  if (pago?.payment_type === 'cash') return 'efectivo';
  if (pago?.payment_type === 'mixed') return 'pago mixto';
  return String(pago?.payment_subtype || 'transferencia').toLowerCase();
}

/** Cómo va el cobro del pedido en las cajas del POS. */
export function bloqueCobro(p) {
  const chip = (fondo, color, icono, html) => `
    <div style="display:flex;align-items:center;gap:8px;background:${fondo};color:${color};
                border-radius:8px;padding:8px 11px;font-size:13px">
      <span class="material-icons" style="font-size:17px">${icono}</span><span>${html}</span>
    </div>`;
  const partes = [];
  if (cobrandoAhora(p)) {
    partes.push(chip('#fdf2e0', '#9a5b00', 'point_of_sale', `<b>Lo está cobrando ${esc(quienTexto(p.cobro))}</b>`));
  } else if (faltaCobrar(p)) {
    partes.push(chip('#fbeee5', '#a3441a', 'point_of_sale', '<b>Falta cobrarlo en la caja</b> · se cobra desde el POS, pestaña Pedidos web'));
  } else if (cobrado(p)) {
    const venta = p.cobro.venta_local ? ` · venta #${esc(p.cobro.venta_local)}` : '';
    partes.push(chip('#e8f5e9', '#1e5a2b', 'point_of_sale',
      `<b>Cobrado en ${esc(quienTexto(p.cobro))}</b> · ${esc(etiquetaPago(p.cobro.pago))}${venta}`));
  } else if (registradoPorElPanel(p)) {
    partes.push(chip('var(--bg)', 'var(--text-muted)', 'receipt_long', 'Venta registrada por el panel'));
  }
  const saltados = Array.isArray(p?.stock_saltados) ? p.stock_saltados : [];
  if (saltados.length) {
    const detalle = saltados.slice(0, 4)
      .map(x => `${esc(x.nombre || x.producto_id || 'renglón')}: ${esc(x.motivo || '')}`).join('; ');
    partes.push(chip('#fdf2e0', '#9a5b00', 'inventory_2',
      `<b>Sin descontar del stock (${saltados.length})</b> · ${detalle}. Corregilo a mano en el catálogo.`));
  }
  if (p?.anulado && p?.estado === 'cancelado') {
    partes.push(chip('#fbe9e7', '#a3271a', 'undo',
      `<b>Entrega anulada</b> por ${esc(quienTexto(p.anulado))}: ${esc(p.anulado.motivo || '')}. El stock volvió.`));
  }
  if (p?.factura?.estado === 'emitida') {
    const f = p.factura;
    const numero = `${String(f.punto_venta || 1).padStart(5, '0')}-${String(f.numero || 0).padStart(8, '0')}`;
    partes.push(chip('#e8f5e9', '#1e5a2b', 'receipt', `<b>Facturado</b> · ${esc(f.tipo || '')} ${numero}`));
  }
  return partes.join('');
}

let _unsub = null;
let _pedidos = [];
let _filtro = 'pendientes';
let _busqueda = '';
let _db = null;
let _config = {};
// id del pedido -> { url, tipo }. Lo que adjuntaron los clientes.
let _comprobantes = new Map();
let _unsubComprobantes = null;
// id del pedido -> lo que anotó el repartidor al entregarlo (foto, si cobró).
let _entregas = new Map();
let _unsubEntregas = null;

function cleanup() {
  _unsub?.();
  _unsub = null;
  _unsubComprobantes?.();
  _unsubComprobantes = null;
  _unsubEntregas?.();
  _unsubEntregas = null;
}

/**
 * El comprobante que adjunto el cliente, dentro de la tarjeta del pedido.
 *
 * Se muestra la imagen chica y se abre en grande al tocarla; el PDF va como
 * enlace, que es como se lee comodo. No se valida nada: el numero lo mira una
 * persona contra el homebanking, que es lo unico que confirma que entro.
 */
function bloqueComprobante(p) {
  const c = _comprobantes.get(p.id);
  if (!c) {
    if (p?.pago?.modo !== 'transferencia') return '';
    return `<span style="color:var(--text-muted);font-size:12.5px">
              <span class="material-icons" style="font-size:15px;vertical-align:-3px">hourglass_empty</span>
              Sin comprobante todavía
            </span>`;
  }

  return `
    <a href="${esc(c.url)}" target="_blank" rel="noopener" class="comprobante-chip"
       title="Abrir el comprobante en grande">
      ${c.tipo === 'pdf'
        ? '<span class="material-icons" style="font-size:19px">picture_as_pdf</span>'
        : `<img src="${esc(c.url)}" alt="" loading="lazy">`}
      <b>Comprobante ${c.tipo === 'pdf' ? 'en PDF' : 'adjuntado'}</b>
      <span class="material-icons" style="font-size:15px">open_in_new</span>
    </a>`;
}

/** Los comprobantes llegan en vivo: uno puede entrar con la pantalla abierta. */
function escucharComprobantes() {
  _unsubComprobantes?.();
  _unsubComprobantes = onSnapshot(
    collection(_db, 'tienda_comprobantes'),
    snap => {
      _comprobantes = new Map(snap.docs.map(d => {
        const v = d.data() || {};
        return [d.id, { url: v.url || '', tipo: v.tipo || 'imagen' }];
      }));
      pintarLista();
    },
    err => console.warn('[pedidos] comprobantes:', err?.code || err),
  );
}

/**
 * Lo que entregó el repartidor desde su pantalla (`/reparto` en la tienda):
 * cuándo, si cobró el efectivo, la foto de la entrega y si el stock todavía no
 * salió (lo descuenta cualquier caja abierta del POS).
 */
function bloqueEntregaReparto(p) {
  const e = _entregas.get(p.id);
  if (p.entregado_por !== 'reparto' && !e) return '';
  const cobro = e?.cobrado === true
    ? ' · cobró en efectivo'
    : e?.cobrado === false ? ' · <b style="color:#9a5b00">no cobró el efectivo</b>' : '';
  return `
    <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;background:#e8f5e9;color:#1e5a2b;
                border-radius:8px;padding:8px 11px;font-size:13px">
      <span class="material-icons" style="font-size:17px">two_wheeler</span>
      <span><b>Lo entregó el repartidor</b>${p.entregado_en ? ` · ${esc(cuando(p.entregado_en))}` : ''}${cobro}</span>
      ${p.venta_pendiente === true ? `
        <span style="background:#fff;color:#9a5b00;font-size:11.5px;font-weight:700;padding:2px 8px;border-radius:99px"
              title="Lo descuenta la primera caja del POS que esté abierta">
          Descontando el stock</span>` : ''}
      ${e?.foto?.url ? `
        <button type="button" data-act="foto-entrega" data-url="${esc(e.foto.url)}" title="Ver la foto de la entrega"
                style="margin-left:auto;width:44px;height:44px;padding:0;border:1px solid #b9dcc0;border-radius:6px;overflow:hidden;cursor:zoom-in">
          <img src="${esc(e.foto.url)}" alt="Foto de la entrega" loading="lazy" style="width:100%;height:100%;object-fit:cover;display:block">
        </button>` : ''}
    </div>`;
}

/** Las entregas del repartidor llegan en vivo, como los comprobantes. */
function escucharEntregas() {
  _unsubEntregas?.();
  _unsubEntregas = onSnapshot(
    query(collection(_db, 'tienda_entregas'), orderBy('entregado_en', 'desc'), limit(200)),
    snap => {
      _entregas = new Map(snap.docs.map(d => [d.id, d.data() || {}]));
      pintarLista();
    },
    err => console.warn('[pedidos] entregas del repartidor:', err?.code || err),
  );
}

/* ── Formato ─────────────────────────────────────────────────────────────── */

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function pesos(n) {
  return '$' + Math.round(Number(n) || 0).toLocaleString('es-AR');
}

function cantidadDe(item) {
  return item.unidad === 'metro'
    ? `${Number(item.cantidad).toFixed(1).replace('.', ',')} m`
    : `${Math.round(item.cantidad)}`;
}

/** "hace 4 min" · "14:30" · "ayer 14:30" */
function cuando(marca) {
  if (!marca) return '';
  const fecha = marca.toDate ? marca.toDate() : new Date(marca);
  if (Number.isNaN(fecha.getTime())) return '';

  const minutos = Math.floor((Date.now() - fecha.getTime()) / 60000);
  if (minutos < 1) return 'recién';
  if (minutos < 60) return `hace ${minutos} min`;

  const hora = fecha.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
  const hoy = new Date();
  if (fecha.toDateString() === hoy.toDateString()) return hora;

  const ayer = new Date(hoy);
  ayer.setDate(hoy.getDate() - 1);
  if (fecha.toDateString() === ayer.toDateString()) return `ayer ${hora}`;

  return `${fecha.toLocaleDateString('es-AR', { day: 'numeric', month: 'short' })} ${hora}`;
}

/* ── Acciones ────────────────────────────────────────────────────────────── */

/**
 * Deja anotado que al cliente ya se le avisó de este estado.
 *
 * Sin esto, el botón dice "Avisarle al cliente" para siempre y no hay forma de
 * saber si se le avisó o no — que es justo lo que uno quiere saber cuando
 * alguien llama preguntando.
 */
async function marcarImpreso(id) {
  try {
    await updateDoc(doc(_db, 'tienda_pedidos', id), { impreso: true });
    cambiarEnPantalla(id, { impreso: true });
  } catch (e) {
    console.warn('[pedidos] no se pudo anotar la impresión:', e);
  }
}

async function marcarAvisado(id, estado) {
  try {
    await updateDoc(doc(_db, 'tienda_pedidos', id), { avisado: estado });
    cambiarEnPantalla(id, { avisado: estado });
  } catch (e) {
    console.warn('[pedidos] no se pudo anotar el aviso:', e);
  }
}

/**
 * Por qué un pedido, tal como está en la base, no puede pasar a `estado`.
 * Null si se puede.
 *
 * La tarjeta que se toca puede ser vieja. Con dos PCs en el mostrador, una
 * entrega el pedido y la otra —que todavía lo ve "listo"— lo cancela: quedaba
 * cancelado con la venta registrada y el stock descontado, y el cupón
 * recuperaba un uso. Al revés también: una cancela y la otra avanza el pedido
 * desde la tarjeta vieja, y el pedido cancelado vuelve a la fila.
 */
export function motivoParaNoMover(pedido, estado) {
  if (pedido.venta_registrada || pedido.stock_descontado) return 'ya se entregó y el stock salió';
  if (pedido.estado === 'entregado') return 'ya se entregó';
  if (pedido.estado === 'cancelado' && estado !== 'cancelado') return 'está cancelado';
  // Una caja lo tomó para "entregar y cobrar" en el mostrador: cancelarlo o
  // moverlo desde acá dejaría ese cobro a medias.
  if (cobrandoAhora(pedido)) return `lo está cobrando ${quienTexto(pedido.cobro)}`;
  return null;
}

/**
 * La tarjeta con lo que hay de verdad en la base, sin esperar al próximo
 * snapshot. Se usa después de un rechazo: lo que se tocó era una tarjeta
 * vieja, y dejarla como estaba invita a tocarla de nuevo.
 */
/**
 * Lo guardado va por REST (firestore_rapido) y el listener lo trae un momento
 * después: la tarjeta se pone al día ya, con lo que se escribió.
 */
function cambiarEnPantalla(id, cambios) {
  const p = _pedidos.find(x => x.id === id);
  if (p) refrescarPedido(id, { ...p, ...cambios });
}

/** Relee el pedido del servidor y lo pinta (después de una transacción). */
async function releerPedido(id) {
  try {
    const snap = await getDoc(doc(_db, 'tienda_pedidos', id));
    if (snap.exists()) refrescarPedido(id, snap.data());
  } catch (e) {
    console.warn('[pedidos] no se pudo releer el pedido; lo trae el listener:', e);
  }
}

function refrescarPedido(id, datos) {
  const i = _pedidos.findIndex(p => p.id === id);
  if (i === -1) return;
  _pedidos[i] = { id, ...datos };
  pintarContadores();
  pintarLista();
}

/**
 * Cambia el estado releyendo el pedido en la misma transacción, no con un
 * `updateDoc` a ciegas: si desde otra PC ya lo entregaron o lo cancelaron, se
 * avisa y no se toca. Devuelve si el cambio quedó hecho.
 */
async function cambiarEstado(id, estado) {
  if (estado === 'entregado') return entregarPedido(id);
  const ref = doc(_db, 'tienda_pedidos', id);
  let resultado;
  try {
    resultado = await runTransaction(_db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) throw new Error('el pedido ya no existe');
      const pedido = snap.data() || {};
      const rechazo = motivoParaNoMover(pedido, estado);
      if (rechazo) return { rechazo, pedido };
      tx.update(ref, { estado, visto: true });
      return {};
    });
  } catch (e) {
    console.warn('[pedidos] no se pudo cambiar el estado:', e);
    alert('No se pudo cambiar el estado del pedido.');
    return false;
  }
  if (resultado.rechazo) {
    alert(`No se ${estado === 'cancelado' ? 'canceló' : 'cambió'} el pedido: ${resultado.rechazo}.`);
    refrescarPedido(id, resultado.pedido);
    return false;
  }
  // La notificación al celular del cliente, sin esperarla.
  avisarAlCliente(id);
  await releerPedido(id);
  return true;
}

/**
 * Entregar es vender: la cuenta vive en `entregar_pedido.js`, compartida con el
 * registro de lo que entrega el repartidor. Acá queda lo que se le dice a quien
 * tocó el botón.
 */
async function entregarPedido(id) {
  let resultado;
  try {
    // Quién lo entregó queda en el historial de stock y en el registro del pedido.
    const u = auth?.currentUser;
    resultado = await registrarEntrega(_db, id, { usuario: String(u?.displayName || u?.email || 'Panel') });
  } catch (e) {
    console.warn('[pedidos] no se pudo entregar el pedido:', e);
    alert('No se pudo marcar el pedido como entregado: ' + (e?.message || e) + '\nNo se descontó el stock.');
    return false;
  }
  if (!resultado.ok) {
    alert(`No se marcó como entregado: el pedido ${resultado.rechazo}.\nNo se descontó el stock.`);
    refrescarPedido(id, resultado.pedido);
    return false;
  }
  if (resultado.saltados.length) {
    alert('Pedido entregado, pero ' + resultado.saltados.length + ' renglón(es) no se descontaron del stock: '
      + resultado.saltados.map(s => s.motivo).join(' · '));
  }
  await releerPedido(id);
  return true;
}

/* ── Pintado ─────────────────────────────────────────────────────────────── */

function visibles() {
  const filtro = FILTROS.find(f => f.clave === _filtro);
  const texto = _busqueda.trim().toLowerCase();

  return _pedidos.filter(p => {
    if (!entraEnFiltro(filtro, p)) return false;
    if (!texto) return true;
    return [p.codigo, p?.cliente?.nombre, p?.cliente?.telefono, p?.entrega?.direccion]
      .filter(Boolean).some(v => String(v).toLowerCase().includes(texto));
  });
}

function tarjeta(p) {
  const flujo = FLUJO[p.estado] || FLUJO.nuevo;
  const siguiente = siguienteDe(p);
  const entrega = p.entrega || {};
  const esDelivery = entrega.modo === 'delivery';
  const aviso = enlaceAviso(p, { direccionLocal: 'Av. Alfonsina Storni 168' });

  // El mismo número que arma el botón "Avisarle": antes acá se agregaba el 549
  // solo a los cortos, y "+54 351 619 4411" salía sin el 9, a un celular que
  // no existe.
  const whatsapp = whatsappDe(p);
  const mensaje = encodeURIComponent(
    `Hola ${p?.cliente?.nombre || ''}, te escribimos de Librería Liceo por tu pedido ${p.codigo || ''}.`);

  // El teléfono se muestra siempre que haya uno, sirva o no para WhatsApp. El
  // checkout lo acepta desde seis dígitos y `whatsappDe` devuelve null abajo de
  // ocho: con un fijo de Córdoba —"4234567", siete dígitos— la tarjeta se
  // quedaba sin ningún teléfono y el mostrador no tenía cómo llamar al cliente.
  const telefono = String(p?.cliente?.telefono || '').trim();

  const destino = esDelivery
    ? (entrega.coordenadas
        ? `https://maps.google.com/?q=${entrega.coordenadas.lat},${entrega.coordenadas.lng}`
        : `https://maps.google.com/?q=${encodeURIComponent(entrega.direccion || '')}`)
    : null;

  const items = (p.items || []).map(i => `
    <div style="display:grid;grid-template-columns:44px 1fr auto;gap:8px;align-items:baseline;font-size:13px;padding:3px 0">
      <b style="color:var(--text-muted);font-variant-numeric:tabular-nums">${esc(cantidadDe(i))}</b>
      <span>${esc(i.nombre)}${i.variedad ? `<span style="color:var(--text-muted)"> · ${esc(i.variedad)}</span>` : ''}${
        i.es_pack ? `<span style="color:var(--text-muted)"> · pack de ${i.pack_contenido}</span>` : ''}</span>
      <span style="font-weight:600;white-space:nowrap">${pesos(i.subtotal ?? i.precio * i.cantidad)}</span>
    </div>`).join('');

  return `
    <div class="pedido-card" data-id="${esc(p.id)}"
         style="background:var(--surface);border:1px solid var(--border);border-left:4px solid ${flujo.color};
                border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:12px">

      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <span style="font-family:ui-monospace,monospace;font-weight:800;font-size:17px;letter-spacing:2px">${esc(p.codigo || '—')}</span>
        <span style="background:${flujo.color};color:#fff;font-size:11px;font-weight:700;padding:2px 9px;border-radius:99px;
                     text-transform:uppercase;letter-spacing:.4px">${flujo.etiqueta}</span>
        ${p.visto === false ? '<span style="background:#dc3545;color:#fff;font-size:10px;font-weight:700;padding:2px 7px;border-radius:99px">SIN VER</span>' : ''}
        <span style="margin-left:auto;color:var(--text-muted);font-size:12.5px">${esc(cuando(p.creado))}</span>
      </div>

      <div style="display:flex;flex-wrap:wrap;gap:8px 18px;font-size:13.5px">
        <span><span class="material-icons" style="font-size:16px;vertical-align:-3px;color:var(--text-muted)">person</span>
          <b>${esc(p?.cliente?.nombre || 'Sin nombre')}</b></span>
        ${!telefono ? '' : whatsapp
          ? `<a href="https://wa.me/${esc(whatsapp)}?text=${mensaje}"
                target="_blank" rel="noopener" style="color:#2f7a3d;font-weight:600;text-decoration:none">
              <span class="material-icons" style="font-size:16px;vertical-align:-3px">chat</span>
              ${esc(telefono)}</a>`
          : `<span style="color:var(--text-muted)">
              <span class="material-icons" style="font-size:16px;vertical-align:-3px">call</span>
              ${esc(telefono)}</span>`}
      </div>

      <div style="background:var(--bg);border-radius:8px;padding:10px 12px;font-size:13px;display:flex;flex-direction:column;gap:4px">
        <span>
          <span class="material-icons" style="font-size:16px;vertical-align:-3px;color:var(--text-muted)">${
            esDelivery ? 'local_shipping' : 'storefront'}</span>
          <b>${esDelivery ? 'Envío a domicilio' : 'Retira en el local'}</b>
          ${esDelivery && entrega.distancia_km ? `<span style="color:var(--text-muted)"> · ${
            String(entrega.distancia_km).replace('.', ',')} km</span>` : ''}
        </span>
        ${esDelivery ? `
          <span>${esc(entrega.direccion || 'Sin dirección')}${
            entrega.referencia ? `<span style="color:var(--text-muted)"> · ${esc(entrega.referencia)}</span>` : ''}</span>
          <a href="${destino}" target="_blank" rel="noopener"
             style="color:var(--primary);font-weight:600;text-decoration:none;font-size:12.5px">
            <span class="material-icons" style="font-size:15px;vertical-align:-3px">map</span> Ver en el mapa</a>` : ''}
        <span style="color:var(--text-muted)">
          Paga con ${p?.pago?.modo === 'transferencia' ? 'transferencia' : 'efectivo'}
        </span>
        ${bloqueComprobante(p)}
      </div>

      <div>${items}</div>

      ${p.nota ? `
        <div style="background:#fdf2e0;color:#9a5b00;border-radius:8px;padding:8px 11px;font-size:13px;line-height:1.45">
          <span class="material-icons" style="font-size:15px;vertical-align:-3px">sticky_note_2</span>
          ${esc(p.nota)}
        </div>` : ''}

      ${bloqueEntregaReparto(p)}

      ${bloqueCobro(p)}

      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;border-top:1px solid var(--border);padding-top:10px">
        <div style="font-size:13px;color:var(--text-muted)">
          Productos ${pesos(p.subtotal)} ·
          ${esDelivery
            ? (entrega.envio_gratis
                ? '<b style="color:#2f7a3d">envío sin cargo (cupón)</b>'
                : entrega.envio_a_confirmar
                  ? '<b style="color:#9a5b00">envío a confirmar</b>'
                  : `envío ${pesos(p.envio)}`)
            : 'sin envío'}
          ${Number(p.descuento) > 0 && !entrega.envio_gratis
            ? ` · <b style="color:#2f7a3d">cupón ${esc(p.cupon?.codigo || '')} −${pesos(p.descuento)}</b>`
            : ''}
        </div>
        <div style="margin-left:auto;font-size:19px;font-weight:800">${pesos(p.total)}</div>
      </div>

      <div style="display:flex;gap:8px;flex-wrap:wrap">
        ${siguiente ? `
          <button class="pc-btn" data-act="avanzar" data-estado="${siguiente}"
                  style="flex:1;min-width:170px;justify-content:center;background:${COLOR_ACCION[siguiente]};
                         color:#fff;border:none;font-weight:700">
            <span class="material-icons" style="font-size:18px">${FLUJO[siguiente].icono}</span>
            ${ETIQUETA_ACCION[siguiente]}
          </button>` : ''}
        ${aviso ? `
          <a class="pc-btn ${p.avisado === p.estado ? '' : 'avisar-pendiente'}"
             href="${esc(aviso)}" target="_blank" rel="noopener"
             data-act="avisar" style="justify-content:center;min-width:150px">
            <span class="material-icons" style="font-size:18px">chat</span>
            ${p.avisado === p.estado ? 'Volver a avisar' : 'Avisarle al cliente'}
          </a>` : ''}
        <button class="pc-btn" data-act="imprimir" style="justify-content:center">
          <span class="material-icons" style="font-size:18px">print</span> Imprimir
        </button>
        ${p.estado !== 'cancelado' && p.estado !== 'entregado' ? `
          <button class="pc-btn danger" data-act="cancelar" style="justify-content:center">
            <span class="material-icons" style="font-size:18px">cancel</span> Cancelar
          </button>` : ''}
      </div>
    </div>`;
}

function pintarLista() {
  const caja = document.getElementById('pedidosLista');
  if (!caja) return;

  const lista = visibles();

  if (!lista.length) {
    caja.innerHTML = `
      <div class="empty-state">
        <span class="material-icons">receipt_long</span>
        <p>${_busqueda ? 'Ningún pedido coincide con la búsqueda.'
                       : 'No hay pedidos en este estado.'}</p>
      </div>`;
    return;
  }

  caja.innerHTML = lista.map(tarjeta).join('');
}

function pintarContadores() {
  const barra = document.getElementById('pedidosFiltros');
  if (!barra) return;

  barra.querySelectorAll('[data-filtro]').forEach(boton => {
    const f = FILTROS.find(x => x.clave === boton.dataset.filtro);
    const n = _pedidos.filter(p => entraEnFiltro(f, p)).length;
    boton.querySelector('.cuenta').textContent = n;
    boton.classList.toggle('active', boton.dataset.filtro === _filtro);
  });
}

/* ── Entrada ─────────────────────────────────────────────────────────────── */

export async function renderPedidosTienda(container, db) {
  cleanup();
  // Al irse de la pantalla se cortan las dos escuchas. Quedaban abiertas, y la
  // de pedidos marca "visto" lo que llega: un pedido nuevo entraba mientras se
  // miraba otra pantalla y el aviso rojo se apagaba sin que nadie lo viera.
  window.__limpiarPagina = cleanup;
  _db = db;

  // Los comprobantes de transferencia que adjuntaron los clientes. Se leen
  // aparte del pedido: viven en su propia coleccion para que el cliente no
  // tenga que poder escribir en el documento del pedido.
  escucharComprobantes();
  // Lo que anotó el repartidor al entregar (foto, cobro), también aparte.
  escucharEntregas();

  // El nombre, la dirección y el teléfono del local van en el encabezado del
  // ticket. Se leen del cache del SDK y se revalidan atrás: si fallan, el ticket
  // sale igual, sin encabezado.
  leerDocRapido(doc(db, 'tienda_config', 'settings'),
                { etiqueta: 'tienda_config/settings', vacio: {} })
    .then(datos => { _config = datos || {}; })
    .catch(() => {});

  container.innerHTML = `
    <div class="filter-bar" id="pedidosFiltros"
         style="margin-bottom:16px;flex-wrap:wrap;gap:8px;align-items:center">
      ${FILTROS.map(f => `
        <button class="pc-btn" data-filtro="${f.clave}" style="gap:7px">
          ${f.texto} <span class="cuenta"
            style="background:var(--bg);border-radius:99px;padding:1px 7px;font-size:11.5px;font-weight:700">0</span>
        </button>`).join('')}
      <input type="text" id="pedidosBuscar" placeholder="Código, nombre, teléfono o dirección…"
             style="flex:1;min-width:200px;max-width:320px;padding:6px 10px;border:1px solid var(--border);
                    border-radius:6px;font-size:13px" />
    </div>

    <div id="pedidosLista" style="display:flex;flex-direction:column;gap:12px">
      <div class="empty-state"><span class="material-icons">hourglass_empty</span><p>Cargando pedidos…</p></div>
    </div>`;

  // Los pedidos de la visita anterior siguen en memoria: se pintan ya y el
  // snapshot los corrige cuando llega. Volver a Pedidos era esperar de nuevo la
  // consulta entera para ver, casi siempre, exactamente lo mismo.
  if (_pedidos.length) {
    pintarContadores();
    pintarLista();
  }

  // ── Eventos ──
  document.getElementById('pedidosFiltros').addEventListener('click', ev => {
    const boton = ev.target.closest('[data-filtro]');
    if (!boton) return;
    _filtro = boton.dataset.filtro;
    pintarContadores();
    pintarLista();
  });

  const buscador = document.getElementById('pedidosBuscar');
  buscador.addEventListener('input', () => {
    _busqueda = buscador.value;
    pintarLista();
  });

  document.getElementById('pedidosLista').addEventListener('click', async ev => {
    const boton = ev.target.closest('[data-act]');
    if (!boton) return;
    const id = boton.closest('[data-id]')?.dataset.id;
    if (!id) return;

    if (boton.dataset.act === 'foto-entrega') {
      verFotoGrande(boton.dataset.url);
      return;
    }

    if (boton.dataset.act === 'avisar') {
      // El enlace abre WhatsApp solo; acá únicamente se anota que ya se avisó
      // de este estado, para que el botón no quede pidiendo lo mismo.
      const p = _pedidos.find(x => x.id === id);
      if (p) marcarAvisado(id, p.estado);
      return;
    }

    if (boton.dataset.act === 'imprimir') {
      const p = _pedidos.find(x => x.id === id);
      if (p) {
        imprimirPedido(p, _config);
        // Queda anotado que se imprimio: el POS usa el mismo campo, asi que un
        // pedido impreso desde aca no se vuelve a imprimir solo alla.
        marcarImpreso(id);
      }
      return;
    }

    // El botón se apaga mientras se escribe y, si no salió, se vuelve a
    // prender: el snapshot solo repinta cuando algo cambió en la base, y con
    // un fallo de red no cambió nada.
    if (boton.dataset.act === 'avanzar') {
      boton.disabled = true;
      if (!await cambiarEstado(id, boton.dataset.estado)) boton.disabled = false;
      return;
    }

    if (boton.dataset.act === 'cancelar') {
      const p = _pedidos.find(x => x.id === id);
      if (!confirm(`¿Cancelar el pedido ${p?.codigo || ''} de ${p?.cliente?.nombre || ''}?`)) return;
      boton.disabled = true;
      if (!await cambiarEstado(id, 'cancelado')) boton.disabled = false;
    }
  });

  // ── Datos en vivo ──
  // Se escucha en vez de leer una vez: mientras alguien mira esta pantalla puede
  // entrar un pedido, y tiene que aparecer solo. Es la pantalla donde mas
  // importa.
  _unsub = onSnapshot(
    query(collection(db, 'tienda_pedidos'), orderBy('creado', 'desc'), limit(200)),
    snap => {
      _pedidos = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      pintarContadores();
      pintarLista();

      // Estar en esta pantalla es haberlos visto: se apaga el aviso rojo para
      // que la campana no vuelva a sonar por algo que ya se miro. Solo con la
      // pantalla a la vista: un aviso que llega justo después de irse no cuenta.
      if (!document.getElementById('pedidosLista')) return;
      _pedidos.filter(p => p.visto === false).forEach(p => marcarVisto(p.id));
    },
    err => {
      console.warn('[pedidos] se cortó la escucha:', err);
      const caja = document.getElementById('pedidosLista');
      if (caja) {
        caja.innerHTML = `
          <div class="empty-state">
            <span class="material-icons">cloud_off</span>
            <p>No se pudieron cargar los pedidos. Revisá la conexión.</p>
          </div>`;
      }
    },
  );
}
