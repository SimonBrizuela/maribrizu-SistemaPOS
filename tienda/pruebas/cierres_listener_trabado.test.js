// @vitest-environment jsdom
/**
 * Cerrar y abrir la caja desde el panel con el listener del SDK trabado.
 *
 * El 10-12 la caja 207 quedó cerrada en la base a las 08:49, pero el panel
 * seguía mostrando "Cerrar caja" y nunca ofrecía "Abrir caja": la pantalla se
 * redibuja con lo que tiene el store, y el listener tardaba minutos en traer el
 * cierre que se acababa de escribir por REST.
 *
 * Acá el store queda congelado con la caja abierta (el listener nunca avisa) y
 * las escrituras van a una base falsa por la REST. La pantalla tiene que pasar
 * a "Sin caja abierta" apenas se cierra, y a la caja nueva apenas se abre.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const nube = vi.hoisted(() => ({
  base: {}, lotes: [], avisos: [], restCaida: false, sdkTransacciones: 0,
}));

vi.mock('firebase/firestore', () => {
  class Timestamp {
    constructor(ms) { this.ms = ms; this.seconds = Math.floor(ms / 1000); }
    static fromDate(d) { return new Timestamp(d.getTime()); }
    static now() { return new Timestamp(Date.now()); }
    toDate() { return new Date(this.ms); }
  }
  const leer = (ref) => (nube.base[ref._col] || {})[ref.id];
  return {
    Timestamp,
    doc: (_db, col, id) => ({ _col: col, id: String(id) }),
    collection: (_db, col) => ({ _col: col }),
    query: (col) => col,
    orderBy: () => ({}), limit: () => ({}), where: () => ({}),
    getDocs: async () => ({ docs: [], empty: true, size: 0, forEach() {} }),
    getDoc: async (ref) => ({ exists: () => leer(ref) !== undefined, data: () => leer(ref) }),
    getDocFromCache: async () => { throw new Error('sin cache'); },
    runTransaction: async (_db, fn) => {
      nube.sdkTransacciones++;
      return fn({
        get: async (ref) => ({ exists: () => leer(ref) !== undefined, data: () => leer(ref) }),
        set: (ref, datos) => { (nube.base[ref._col] ||= {})[ref.id] = datos; },
      });
    },
    setDoc: async () => {}, updateDoc: async () => {}, deleteField: () => ({}),
    writeBatch: () => ({ set() {}, update() {}, delete() {}, commit: async () => {} }),
    serverTimestamp: () => 'AHORA', onSnapshot: () => () => {},
  };
});
vi.mock('../../webapp/src/firebase.js', () => ({ db: {}, app: {}, storage: {} }));
// El listener nunca avisa: es el caso del 10-12.
vi.mock('../../webapp/src/store.js', () => ({
  ensureCollections: () => {}, onStoreChange: () => () => {},
  initStore: async () => {}, storeListo: async () => {},
}));
vi.mock('../../webapp/src/components/dialogs.js', async (original) => ({
  ...(await original()),
  alertDialog: (opciones) => { nube.avisos.push(opciones); },
}));
// La REST contra la base falsa.
vi.mock('../../webapp/src/tienda_espejo.js', async (original) => ({
  ...(await original()),
  leerDocRest: async (col, id) => {
    if (nube.restCaida) return null;
    const datos = (nube.base[col] || {})[id];
    return datos === undefined ? { existe: false, datos: null } : { existe: true, datos };
  },
  consultarRest: async ({ coleccion, donde = null }) => {
    if (nube.restCaida) return null;
    return Object.entries(nube.base[coleccion] || {})
      .filter(([, d]) => !donde || Object.entries(donde).every(([k, v]) => d[k] === v))
      .map(([id, datos]) => ({ id, datos }));
  },
  escribirLote: async (_db, escrituras) => {
    for (const e of escrituras) {
      const col = (nube.base[e.col] ||= {});
      if (e.tipo === 'crear' && col[e.id] !== undefined) {
        const err = new Error('Document already exists'); err.estado = 'ALREADY_EXISTS'; throw err;
      }
    }
    for (const e of escrituras) {
      const col = nube.base[e.col];
      col[e.id] = e.tipo === 'actualizar' ? { ...(col[e.id] || {}), ...e.datos } : { ...e.datos };
    }
    nube.lotes.push(escrituras);
  },
}));
vi.mock('../../webapp/src/config.js', async (original) => ({
  ...(await original()),
  getFechaInicio: async () => '2026-01-01',
  getFechaInicioDate: async () => new Date('2026-01-01T00:00:00-03:00'),
  consultarRapido: async (opciones) => {
    const filas = Object.entries(nube.base[opciones.coleccion] || {})
      .map(([id, datos]) => ({ id, datos }))
      .sort((a, b) => b.datos.register_id - a.datos.register_id);
    return filas.slice(0, opciones.limite || filas.length);
  },
}));

const ts = (iso) => ({ toDate: () => new Date(iso), seconds: Math.floor(new Date(iso) / 1000) });

function sembrar() {
  const cierre207 = {
    register_id: 207, pc_id: 'LIBRERIA-1', cajero: 'Web', monto_inicial: 30000,
    fecha_apertura: ts('2026-12-07T20:26:30-03:00'), fecha_cierre: '',
    retiros: [], total_retiros: 0, updated_at: '2026-12-07T23:26:30.000Z',
  };
  const renglon = {
    num_venta: 1, fecha: '09/12/2026', hora: '10:00:00', producto: 'CUADERNO',
    cantidad: 1, subtotal: 1500, monto_efectivo: 1500, monto_transferencia: 0,
    tipo_pago: 'Efectivo', cash_register_id: 207,
    fecha_dt: ts('2026-12-09T10:00:00-03:00'),
  };
  const activa = { status: 'open', id: 207, updated_at: '2026-12-07T23:26:30.000Z' };
  nube.base = {
    cierres_caja: { 207: { ...cierre207 } },
    caja_activa: { current: { ...activa } },
    ventas_por_dia: { 'PC1_1_0': renglon },
  };
  return { cierre207, renglon, activa };
}

let contenedor;
let cache;

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  document.body.innerHTML = '';
  contenedor = document.createElement('div');
  document.body.appendChild(contenedor);
  nube.lotes = []; nube.avisos = []; nube.restCaida = false; nube.sdkTransacciones = 0;

  // El store tal como lo dejó el listener antes de cerrar: caja 207 abierta.
  const { cierre207, renglon, activa } = sembrar();
  cache = await import('../../webapp/src/cache.js');
  const fijo = (key, data) => { cache.pinCacheKey(key); cache.setCacheValue(key, data); };
  fijo('cierres:caja', [{ id: '207', doc_id: '207', ...cierre207 }]);
  fijo('caja_activa:current', { doc_id: 'current', ...activa });
  fijo('historial:ventas_dia:v3', [{ ...renglon, _pc_id: 'PC1' }]);
  fijo('catalogo:all', []);
  fijo('gastos:all', []);
});

const hasta = async (condicion, vueltas = 400) => {
  for (let i = 0; i < vueltas; i++) {
    if (condicion()) return true;
    await new Promise(r => setTimeout(r, 0));
  }
  return condicion();
};

async function pantalla() {
  const mod = await import('../../webapp/src/pages/cierres.js');
  await mod.renderCierres(contenedor, {});
  return contenedor;
}

async function cerrarDesdeLaPantalla() {
  const c = await pantalla();
  c.querySelector('#btn-cerrar-caja-web').click();
  document.querySelector('#btn-confirm-cerrar').click();
  await hasta(() => contenedor.querySelector('#btn-abrir-caja-web'));
  return c;
}

describe('cerrar la caja con el listener trabado', () => {
  it('la pantalla pasa a "Sin caja abierta" y ofrece abrir la siguiente', async () => {
    const c = await cerrarDesdeLaPantalla();
    expect(c.querySelector('#btn-cerrar-caja-web')).toBe(null);
    expect(c.querySelector('#btn-abrir-caja-web').textContent).toContain('Abrir caja #208');
    expect(c.textContent).toContain('Sin caja abierta');
  });

  it('la base queda cerrada con sus totales', async () => {
    await cerrarDesdeLaPantalla();
    expect(nube.base.caja_activa.current.status).toBe('closed');
    const cierre = nube.base.cierres_caja['207'];
    expect(cierre.fecha_cierre).not.toBe('');
    expect(cierre.total_ventas).toBe(1500);
    expect(cierre.pendiente_conteo).toBe(true);
  });

  it('cuando el listener por fin trae el cierre, la pantalla sigue igual', async () => {
    const c = await cerrarDesdeLaPantalla();
    cache.setCacheValue('cierres:caja', [{ id: '207', doc_id: '207', ...nube.base.cierres_caja['207'] }]);
    cache.setCacheValue('caja_activa:current', { doc_id: 'current', ...nube.base.caja_activa.current });
    const mod = await import('../../webapp/src/pages/cierres.js');
    await mod.renderCierres(c, {});
    expect(c.querySelector('#btn-abrir-caja-web').textContent).toContain('Abrir caja #208');
  });

  it('un cambio más nuevo de una PC gana sobre lo escrito en el panel', async () => {
    const c = await cerrarDesdeLaPantalla();
    // Una PC abrió la 208 después del cierre del panel.
    cache.setCacheValue('caja_activa:current', {
      doc_id: 'current', status: 'open', id: 208, updated_at: '2099-01-01T00:00:00.000Z',
    });
    cache.setCacheValue('cierres:caja', [
      { id: '208', doc_id: '208', register_id: 208, fecha_apertura: ts('2099-01-01T00:00:00Z'),
        fecha_cierre: '', monto_inicial: 0, cajero: 'PC', updated_at: '2099-01-01T00:00:00.000Z' },
      { id: '207', doc_id: '207', ...nube.base.cierres_caja['207'] },
    ]);
    const mod = await import('../../webapp/src/pages/cierres.js');
    await mod.renderCierres(c, {});
    expect(c.querySelector('#btn-cerrar-caja-web')).not.toBe(null);
    expect(c.querySelector('#btn-abrir-caja-web')).toBe(null);
  });
});

describe('abrir la caja con el listener trabado', () => {
  async function abrirLaSiguiente() {
    const c = await cerrarDesdeLaPantalla();
    c.querySelector('#btn-abrir-caja-web').click();
    document.querySelector('#abrir-monto').value = '30000';
    document.querySelector('#btn-confirm-abrir').click();
    await hasta(() => contenedor.querySelector('#btn-cerrar-caja-web'));
    return c;
  }

  it('la pantalla muestra la caja nueva abierta sin esperar al listener', async () => {
    const c = await abrirLaSiguiente();
    expect(c.querySelector('.cj-caja--abierta h3').textContent).toContain('#208');
    expect(c.querySelector('#btn-abrir-caja-web')).toBe(null);
  });

  it('escribe por REST en un solo lote, sin pisar un cierre', async () => {
    await abrirLaSiguiente();
    const lote = nube.lotes.at(-1);
    expect(lote.map(e => `${e.tipo}:${e.col}/${e.id}`)).toEqual([
      'crear:cierres_caja/208', 'reemplazar:caja_activa/current',
    ]);
    expect(nube.base.caja_activa.current).toMatchObject({ status: 'open', id: 208, initial_amount: 30000 });
    expect(nube.sdkTransacciones).toBe(0);
  });

  it('si otra PC ya abrió una caja, no escribe nada y avisa', async () => {
    const c = await cerrarDesdeLaPantalla();
    nube.base.caja_activa.current = { status: 'open', id: 208, updated_at: '2099-01-01T00:00:00.000Z' };
    const antes = nube.lotes.length;
    c.querySelector('#btn-abrir-caja-web').click();
    document.querySelector('#btn-confirm-abrir').click();
    await hasta(() => nube.avisos.length);
    expect(nube.lotes.length).toBe(antes);
    expect(nube.avisos.some(a => a.type === 'error' && a.message.includes('Ya hay una caja abierta (#208)'))).toBe(true);
  });

  it('si la REST no responde, abre con la transacción del SDK', async () => {
    const c = await cerrarDesdeLaPantalla();
    nube.restCaida = true;
    c.querySelector('#btn-abrir-caja-web').click();
    document.querySelector('#btn-confirm-abrir').click();
    await hasta(() => contenedor.querySelector('#btn-cerrar-caja-web'));
    expect(nube.sdkTransacciones).toBe(1);
    expect(nube.base.cierres_caja['208']).toMatchObject({ register_id: 208, fecha_cierre: '' });
  });
});

describe('al arrancar, con la foto de la sesión anterior', () => {
  // La foto vieja: la caja 205 abierta. En la base ya se cerró y la abierta es la 208.
  async function conFotoVieja() {
    nube.base.cierres_caja = {
      205: { register_id: 205, fecha_apertura: ts('2026-12-04T20:00:00-03:00'), fecha_cierre: ts('2026-12-05T20:00:00-03:00'), monto_inicial: 0, retiros: [] },
      208: { register_id: 208, cajero: 'Web', monto_inicial: 30000, fecha_apertura: new Date('2026-12-10T08:56:09-03:00'), fecha_cierre: '', retiros: [], updated_at: '2026-12-10T11:56:09.856Z' },
    };
    nube.base.caja_activa = { current: { status: 'open', id: 208, updated_at: '2026-12-10T11:56:09.856Z' } };
    // Keys sin snapshot del listener todavía, hidratadas con la sesión anterior.
    vi.resetModules();
    cache = await import('../../webapp/src/cache.js');
    for (const k of ['cierres:caja', 'caja_activa:current']) cache.pinCacheKey(k);
    cache.hydrateCacheValue('cierres:caja', [{ id: '205', doc_id: '205', register_id: 205, fecha_apertura: ts('2026-12-04T20:00:00-03:00'), fecha_cierre: '', monto_inicial: 0, retiros: [] }]);
    cache.hydrateCacheValue('caja_activa:current', { doc_id: 'current', status: 'open', id: 205 });
    const fijo = (key, data) => { cache.pinCacheKey(key); cache.setCacheValue(key, data); };
    fijo('historial:ventas_dia:v3', []); fijo('catalogo:all', []); fijo('gastos:all', []);
  }

  it('muestra la caja abierta de verdad, preguntándole al servidor', async () => {
    await conFotoVieja();
    const c = await pantalla();
    expect(c.querySelector('.cj-caja--abierta h3').textContent).toContain('#208');
  });

  it('si el servidor no contesta, no deja cerrar ni abrir con la foto vieja', async () => {
    await conFotoVieja();
    nube.restCaida = true;
    const c = await pantalla();
    const btn = c.querySelector('#btn-cerrar-caja-web');
    expect(btn.disabled).toBe(true);
    btn.click();
    expect(document.querySelector('#btn-confirm-cerrar')).toBe(null);
  });
});

describe('cerrar una caja que ya no es la abierta', () => {
  it('avisa y no escribe nada', async () => {
    const c = await pantalla();
    // Mientras tanto otra PC cerró la 207 y abrió la 208.
    nube.base.caja_activa.current = { status: 'open', id: 208, updated_at: '2026-12-10T11:56:09.856Z' };
    c.querySelector('#btn-cerrar-caja-web').click();
    document.querySelector('#btn-confirm-cerrar').click();
    await hasta(() => nube.avisos.length);
    expect(nube.lotes).toEqual([]);
    expect(nube.avisos[0].message).toContain('La caja abierta ahora es la #208');
  });
});
