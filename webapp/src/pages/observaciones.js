/**
 * Página: Observaciones
 * Notas compartidas entre cajeros (POS + web) en tiempo real.
 * Cualquier usuario puede crear y leer; admin puede eliminar cualquiera.
 */

import {
  collection, doc, getDocs, query, orderBy, onSnapshot,
} from 'firebase/firestore';
import { addDoc, updateDoc } from '../firestore_rapido.js';

import { getSession } from '../auth.js';
import { confirmDialog, alertDialog, escHtml } from '../components/dialogs.js';

const COL = 'observaciones';
let _unsub = null;

// Última firma usada desde la web (por navegador). Si el turno se detecta solo
// esto no se usa; sirve cuando no hay ninguna PC reportando.
const LS_FIRMA = 'obs:firma';

/**
 * Quién está atendiendo ahora, según el heartbeat que cada POS escribe en
 * `pcs/{pc_id}` cada 30 s.
 *
 * En la web siempre se entra con el usuario Administrador, así que firmar con
 * el usuario de la sesión hacía que TODAS las notas quedaran a nombre de
 * "Administrador". El turno real lo sabe el POS: lo leemos de ahí.
 *
 * Se toma la PC vista más recientemente (dentro de los últimos 10 minutos).
 * Devuelve '' si no hay ninguna reportando.
 */
async function cajeroDeTurno(db) {
  try {
    const snap = await getDocs(collection(db, 'pcs'));
    const LIMITE_MS = 10 * 60 * 1000;
    const ahora = Date.now();
    let mejor = null;
    snap.forEach(d => {
      const data = d.data() || {};
      const nombre = String(data.turno_actual || data.cajero_actual || '').trim();
      if (!nombre) return;
      const visto = Date.parse(String(data.last_seen || '')) || 0;
      if (!visto || ahora - visto > LIMITE_MS) return;
      if (!mejor || visto > mejor.visto) mejor = { nombre, visto };
    });
    return mejor ? mejor.nombre : '';
  } catch (err) {
    console.warn('[obs] no se pudo leer el turno activo', err);
    return '';
  }
}

export async function renderObservaciones(container, db) {
  // Stop previous listener si se re-renderiza
  if (_unsub) { try { _unsub(); } catch(_){} _unsub = null; }

  const session = getSession() || {};
  const isAdmin = String(session.role || '') === 'admin';
  const myName  = session.display || session.username || 'Web';

  container.innerHTML = `
    <div style="max-width:880px;margin:0 auto;padding:16px 8px">

      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px;flex-wrap:wrap;gap:8px">
        <div>
          <h2 style="margin:0;font-size:20px;font-weight:700">Observaciones</h2>
          <p style="margin:4px 0 0;color:var(--text-muted);font-size:13px">
            Notas compartidas entre cajeros (POS + web). Sincronización en tiempo real.
          </p>
        </div>
        <button id="btnNuevaObs" style="
          background:var(--primary);color:white;border:none;border-radius:8px;
          padding:10px 18px;font-size:14px;font-weight:600;cursor:pointer;
          display:flex;align-items:center;gap:6px;font-family:inherit
        ">
          <span class="material-icons" style="font-size:18px">edit_note</span> Nueva observación
        </button>
      </div>

      <!-- Filtros -->
      <div style="display:flex;gap:10px;margin-bottom:14px;flex-wrap:wrap">
        <input id="obsBuscar" type="text" placeholder="Buscar en las observaciones..."
          style="flex:1;min-width:220px;padding:9px 12px;border:1.5px solid var(--border);border-radius:8px;font-size:14px;font-family:inherit;background:var(--card-bg)" />
        <select id="obsFiltroContexto" style="padding:9px 12px;border:1.5px solid var(--border);border-radius:8px;font-size:14px;font-family:inherit;background:var(--card-bg)">
          <option value="">Todos</option>
          <option value="general">General</option>
          <option value="sale">Ventas (Varios)</option>
        </select>
      </div>

      <div id="obsCount" style="color:var(--text-muted);font-size:13px;margin-bottom:8px">—</div>

      <div id="obsLista" style="display:flex;flex-direction:column;gap:10px">
        <div style="text-align:center;padding:40px;color:var(--text-muted)">
          <span class="material-icons" style="font-size:40px;display:block;margin-bottom:8px">hourglass_empty</span>
          Cargando observaciones...
        </div>
      </div>

      <!-- Modal nueva observación -->
      <div id="obsModal" style="
        display:none;position:fixed;inset:0;background:rgba(0,0,0,0.5);
        z-index:1000;align-items:center;justify-content:center;padding:16px
      ">
        <div style="background:var(--card-bg);border-radius:12px;max-width:520px;width:100%;padding:22px;box-shadow:0 20px 50px rgba(0,0,0,0.3)">
          <h3 style="margin:0 0 12px;font-size:18px">Nueva observación</h3>
          <textarea id="obsTextarea" placeholder="Ej: falta tijera escolar, llegó pedido del proveedor…"
            style="width:100%;box-sizing:border-box;min-height:140px;padding:10px 12px;border:1.5px solid var(--border);border-radius:8px;font-family:inherit;font-size:14px;resize:vertical;background:var(--card-bg)"></textarea>

          <label style="display:block;margin-top:12px;font-size:11px;font-weight:700;letter-spacing:0.4px;color:var(--text-muted);text-transform:uppercase">
            Firmada por
          </label>
          <input id="obsAutor" type="text" placeholder="Nombre del cajero"
            style="width:100%;box-sizing:border-box;margin-top:5px;padding:9px 12px;border:1.5px solid var(--border);border-radius:8px;font-family:inherit;font-size:14px;background:var(--card-bg)" />
          <p id="obsAutorHint" style="margin:5px 0 0;font-size:11.5px;color:var(--text-muted)"></p>

          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
            <button id="obsCancelar" style="background:transparent;border:1px solid var(--border);color:var(--text);padding:9px 16px;border-radius:8px;cursor:pointer;font-family:inherit">Cancelar</button>
            <button id="obsGuardar" style="background:var(--primary);border:none;color:white;padding:9px 18px;border-radius:8px;cursor:pointer;font-family:inherit;font-weight:600">Guardar</button>
          </div>
        </div>
      </div>

    </div>
  `;

  let items = [];

  const render = () => {
    const search   = (document.getElementById('obsBuscar').value || '').toLowerCase().trim();
    const ctxFil   = document.getElementById('obsFiltroContexto').value;
    const filtered = items.filter(o => {
      if (o.deleted) return false;
      if (ctxFil && String(o.context || 'general') !== ctxFil) return false;
      if (search) {
        const blob = `${o.text || ''} ${o.created_by_name || ''}`.toLowerCase();
        if (!blob.includes(search)) return false;
      }
      return true;
    });

    const cntEl = document.getElementById('obsCount');
    cntEl.textContent = `${filtered.length} observación${filtered.length === 1 ? '' : 'es'}`;

    const list = document.getElementById('obsLista');
    if (!filtered.length) {
      list.innerHTML = `<div style="text-align:center;padding:36px;color:var(--text-muted);background:var(--card-bg);border-radius:10px;border:1px dashed var(--border)">
        <span class="material-icons" style="font-size:42px;display:block;margin-bottom:6px;opacity:0.6">sticky_note_2</span>
        No hay observaciones.
      </div>`;
      return;
    }

    list.innerHTML = filtered.map(o => {
      const ctx    = String(o.context || 'general');
      const text   = String(o.text || '');
      // Parsear prefijo "[Varios] nombre: cuerpo" para destacar el item
      const matchVarios = text.match(/^\[Varios\]\s*([^:]+):\s*(.+)$/i);
      const matchOtro   = !matchVarios ? text.match(/^\[([^\]]+)\]\s*(.+)$/) : null;
      const esVarios    = !!matchVarios;
      const itemNombre  = esVarios ? matchVarios[1].trim() : (matchOtro ? matchOtro[1].trim() : null);
      const cuerpo      = esVarios ? matchVarios[2].trim() : (matchOtro ? matchOtro[2].trim() : text);

      const border = esVarios ? '#a78bfa' : (ctx === 'sale' ? '#f59e0b' : 'var(--border)');
      const tag    = esVarios ? 'VARIOS' : (ctx === 'sale' ? 'Venta' : 'General');
      const tagBg  = esVarios ? '#7c3aed' : (ctx === 'sale' ? '#b45309' : '#475569');
      const when   = o.created_at || '';
      const author = o.created_by_name || 'Cajero';
      const pc     = o.pc_id ? `<span style="color:var(--text-muted)"> · ${o.pc_id}</span>` : '';

      // Vinculación a la venta: si hay sale_id mostramos "Venta #X",
      // si es de tipo 'sale' pero quedó huérfana (obs vieja antes del fix) avisamos.
      let saleRef = '';
      if (o.sale_id) {
        saleRef = `<div style="color:var(--tint-orange-fg);font-size:12px;margin-top:6px">Venta #${o.sale_id}</div>`;
      } else if (ctx === 'sale') {
        saleRef = `<div style="color:var(--text-muted);font-size:11px;margin-top:6px;font-style:italic">Sin venta vinculada (obs antigua)</div>`;
      }

      const delBtn = isAdmin
        ? `<button class="obs-del" data-id="${o.id}" style="background:transparent;color:var(--tint-red-fg);border:1px solid var(--border);padding:3px 10px;border-radius:6px;font-size:12px;cursor:pointer;font-family:inherit">Eliminar</button>`
        : '';
      return `
        <div style="background:var(--card-bg);border:1px solid ${border};border-left:4px solid ${border};border-radius:10px;padding:12px 14px">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;color:var(--text-muted)">
              <span style="background:${tagBg};color:#fff;font-size:9px;font-weight:800;padding:2px 7px;border-radius:5px;letter-spacing:.5px">${tag}</span>
              ${esVarios && itemNombre ? `<b style="color:var(--text);font-size:13px">${escapeHtml(itemNombre)}</b>` : ''}
              <span><b style="color:var(--text)">${escapeHtml(author)}</b> · ${escapeHtml(when)}${pc}</span>
            </div>
            ${delBtn}
          </div>
          <div style="font-size:14px;color:var(--text);white-space:pre-wrap">${escapeHtml(cuerpo)}</div>
          ${saleRef}
        </div>`;
    }).join('');

    if (isAdmin) {
      list.querySelectorAll('.obs-del').forEach(btn => {
        btn.addEventListener('click', () => softDelete(btn.dataset.id));
      });
    }
  };

  const softDelete = async (id) => {
    if (!await confirmDialog({ title: 'Eliminar observación', message: '¿Eliminar esta observación?', confirmText: 'Eliminar', danger: true })) return;
    try {
      await updateDoc(doc(db, COL, id), { deleted: true });
      // Se guarda por REST: el listener lo trae después. La lista no espera.
      items = items.map(it => (it.id === id ? { ...it, deleted: true } : it));
      render();
    } catch (e) {
      alertDialog({ title: 'Error', message: 'No se pudo eliminar: ' + escHtml(e.message), type: 'error' });
    }
  };

  // Listener en tiempo real
  const q = query(collection(db, COL), orderBy('created_at', 'desc'));
  _unsub = onSnapshot(q, (snap) => {
    items = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    render();
  }, (err) => {
    console.error('Observaciones listener:', err);
    document.getElementById('obsLista').innerHTML =
      `<div style="text-align:center;padding:30px;color:var(--tint-red-fg)">Error cargando observaciones.</div>`;
  });

  // Eventos
  document.getElementById('obsBuscar').addEventListener('input', render);
  document.getElementById('obsFiltroContexto').addEventListener('change', render);

  const modal = document.getElementById('obsModal');
  const ta    = document.getElementById('obsTextarea');
  const autorInput = document.getElementById('obsAutor');
  const autorHint  = document.getElementById('obsAutorHint');

  document.getElementById('btnNuevaObs').addEventListener('click', async () => {
    ta.value = '';
    modal.style.display = 'flex';
    setTimeout(() => ta.focus(), 30);

    // Precargar con el turno activo del POS. Mientras se resuelve dejamos lo
    // último que se usó desde este navegador, para no mostrar el campo vacío.
    let ultima = '';
    try { ultima = localStorage.getItem(LS_FIRMA) || ''; } catch (_) {}
    autorInput.value = ultima;
    autorHint.textContent = 'Buscando quién está de turno...';

    const turno = await cajeroDeTurno(db);
    // Si el usuario ya empezó a escribir su nombre, no se lo pisamos.
    if (turno && autorInput.value === ultima) autorInput.value = turno;
    autorHint.textContent = turno
      ? `Detectado del POS: ${turno}. Cambialo si lo anota otra persona.`
      : 'Ninguna PC está reportando turno ahora. Escribí quién lo anota.';
  });
  document.getElementById('obsCancelar').addEventListener('click', () => {
    modal.style.display = 'none';
  });
  document.getElementById('obsGuardar').addEventListener('click', async () => {
    const text = ta.value.trim();
    if (!text) { ta.focus(); return; }
    // Firma: lo que quedó en el campo (turno detectado o corregido a mano).
    // Sólo cae al usuario de la sesión si el campo quedó vacío.
    const autor = autorInput.value.trim() || myName;
    try {
      const now = new Date().toLocaleString('sv-SE', { timeZone: 'America/Argentina/Buenos_Aires' });
      const nueva = {
        text,
        context: 'general',
        sale_id: null,
        sale_item_id: null,
        created_by_id: null,
        created_by_name: autor,
        pc_id: 'web',
        created_at: now,
        deleted: false,
      };
      const ref = await addDoc(collection(db, COL), nueva);
      // Se guarda por REST: el listener la trae después. La lista no espera.
      if (!items.some(it => it.id === ref.id)) items = [{ id: ref.id, ...nueva }, ...items];
      render();
      try { localStorage.setItem(LS_FIRMA, autor); } catch (_) {}
      modal.style.display = 'none';
    } catch (e) {
      alertDialog({ title: 'Error', message: 'No se pudo guardar: ' + escHtml(e.message), type: 'error' });
    }
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}
