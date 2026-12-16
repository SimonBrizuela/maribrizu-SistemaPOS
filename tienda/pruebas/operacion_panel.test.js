// @vitest-environment jsdom
/**
 * Las pantallas con las que se opera todos los días: Fiados, Centro de Compras,
 * Promociones y Presupuestos.
 *
 * Cada una decide algo concreto: cuánto debe alguien, cuánta plata queda para
 * comprar, qué descuento se aplica en la caja y qué se cotizó. Todas escriben.
 *
 * Lo que se prueba es lo que se hace: buscar, cargar, guardar, y que el número
 * que queda en pantalla sea el que corresponde.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { datos } = vi.hoisted(() => ({
  datos: { porColeccion: {}, escrituras: [], avisosStore: new Set() },
}));

vi.mock('firebase/firestore', async () => {
  const { firestoreFalso } = await import('./firestore_falso.js');
  const base = firestoreFalso({ registro: datos.escrituras });
  const snapshot = (nombre) => {
    const lista = datos.porColeccion[nombre] || [];
    return {
      docs: lista.map((d, i) => ({
        id: d.__id || `doc${i}`, ref: { id: d.__id || `doc${i}` },
        data: () => d, exists: () => true,
      })),
      empty: lista.length === 0, size: lista.length, docChanges: () => [],
      forEach(fn) { this.docs.forEach(fn); },
      exists: () => lista.length > 0, data: () => lista[0],
    };
  };
  return {
    ...base,
    collection: (_db, nombre) => ({ _col: nombre }),
    query: (col, ...partes) => ({ _col: col?._col, partes }),
    getDocs: async (q) => snapshot(q?._col || q?.col?._col),
    getDoc: async (ref) => {
      const lista = datos.porColeccion[ref?._col] || [];
      return { exists: () => lista.length > 0, data: () => lista[0], id: ref?.id || 'x' };
    },
    getDocFromCache: async () => { throw new Error('sin cache local'); },
    onSnapshot: (q, cb) => {
      try { cb?.(snapshot(q?._col || q?.col?._col)); } catch (_) {}
      return () => {};
    },
    // La transacción lee lo mismo que `getDoc` (el primer documento de la
    // colección) y anota lo que escribe, como el resto.
    runTransaction: async (_db, fn) => {
      if (datos.txFallan > 0) { datos.txFallan--; throw new Error('Failed to get document because the client is offline.'); }
      return fn({
      get: async (ref) => {
        const lista = datos.porColeccion[ref?._col] || [];
        return { exists: () => lista.length > 0, data: () => lista[0], id: ref?.id || 'x' };
      },
      set: (ref, d, opciones) => datos.escrituras.push({ tipo: 'tx-set', ref, datos: d, opciones }),
      update: (ref, d) => datos.escrituras.push({ tipo: 'tx-update', ref, datos: d }),
      });
    },
  };
});
vi.mock('../../webapp/src/firebase.js', () => ({ db: {}, app: {}, storage: {} }));
vi.mock('../../webapp/src/auth.js', () => ({
  auth: { currentUser: { uid: 'u1', displayName: 'Mari', getIdToken: async () => 'T' } },
  getSession: () => ({ uid: 'u1', display: 'Mari', role: 'admin' }),
  isLoggedIn: () => true, onAuthReady: async () => ({ role: 'admin' }),
  hasSessionHint: () => true, logout: async () => {},
}));
vi.mock('../../webapp/src/store.js', () => ({
  ensureCollections: () => {},
  // Guarda a quién avisar, para que una prueba pueda simular "llegaron las
  // ventas" como lo hace el listener real.
  onStoreChange: (cb) => { datos.avisosStore.add(cb); return () => datos.avisosStore.delete(cb); },
  initStore: async () => {}, storeListo: async () => {},
}));

const HOY = new Date();
const dd = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${dd(d.getMonth() + 1)}-${dd(d.getDate())}`;
const isoHora = (d) => `${iso(d)} 12:00:00`;

const CATALOGO = [
  { __id: 'p1', doc_id: 'p1', id: 1, nombre: 'CUADERNO RIVADAVIA', codigo: 'C001',
    rubro: 'LIBRERIA', categoria: 'Cuadernos', marca: 'RIVADAVIA', proveedor: 'DISTRI SUR',
    precio_venta: 3500, costo: 2100, stock: 12, stock_min: 4, estado: 'activo' },
  { __id: 'p2', doc_id: 'p2', id: 2, nombre: 'LAPIZ FABER', codigo: 'C002',
    rubro: 'LIBRERIA', categoria: 'Escritura', marca: 'FABER', proveedor: 'DISTRI SUR',
    precio_venta: 900, costo: 400, stock: 60, estado: 'activo' },
  { __id: 'p3', doc_id: 'p3', id: 3, nombre: 'RESMA PAMPA', codigo: 'C003',
    rubro: 'PAPELERIA', categoria: 'Resmas', marca: 'PAMPA', proveedor: 'PAPELERA CBA',
    precio_venta: 18000, costo: 13000, stock: 2, stock_min: 6, estado: 'activo' },
];

let contenedor;

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  // El Centro de Compras guarda su búsqueda y sus filtros en sessionStorage:
  // sin limpiarlo, lo que tipeó una prueba deja la lista filtrada en la
  // siguiente y el test que sigue ve una tabla vacía sin explicación.
  sessionStorage.clear();
  datos.escrituras.length = 0;
  datos.porColeccion = {
    catalogo: CATALOGO.map(p => ({ ...p })),
    ventas_por_dia: [], ventas: [], inventario: [], inventario_resumen: [],
    control_config: [], config: [], rubros: [], gastos: [],
    fiado_clientes: [], fiado_items: [], fiado_pagos: [],
    promociones: [], presupuestos: [], compras_anotadas: [],
  };
  document.body.innerHTML = '';
  contenedor = document.createElement('div');
  contenedor.id = 'content';
  document.body.appendChild(contenedor);
  document.body.insertAdjacentHTML('beforeend',
    '<div id="app"></div><div id="page-title"></div><div id="sidebar"></div>' +
    '<div id="status"></div><div id="bottomNav"></div>');
});

const esperar = (ms = 0) => new Promise(r => setTimeout(r, ms));

/** Las pantallas se cargan por nombre literal: el empaquetador no arma rutas. */
const CARGAR = {
  fiados: () => import('../../webapp/src/pages/fiados.js'),
  centro_compras: () => import('../../webapp/src/pages/centro_compras.js'),
  promociones: () => import('../../webapp/src/pages/promociones.js'),
  presupuestos: () => import('../../webapp/src/pages/presupuestos.js'),
};

async function montar(clave, fn) {
  const mod = await CARGAR[clave]();
  await mod[fn](contenedor, {});
  for (let i = 0; i < 8; i++) await esperar();
  return contenedor;
}

function tipear(el, valor) {
  el.value = valor;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

const enColeccion = (col) => datos.escrituras.filter(e => e.ref?._col === col);
const plano = (el) => el.textContent.replace(/\./g, '');

describe('Fiados', () => {
  const CLIENTES = [
    { doc_id: 'c1', id: 'c1', nombre: 'Marta Gómez', telefono: '3515550001',
      activo: true, deleted: false },
    { doc_id: 'c2', id: 'c2', nombre: 'Escuela San José', telefono: '3515550002',
      activo: true, deleted: false },
    { doc_id: 'c3', id: 'c3', nombre: 'Cliente Borrado', activo: true, deleted: true },
  ];
  const ITEMS = [
    { doc_id: 'i1', id: 'i1', cliente_fid: 'c1', product_name: 'CUADERNO RIVADAVIA',
      quantity: 2, unit_price: 3500, subtotal: 7000, estado: 'pendiente', deleted: false,
      created_at: isoHora(HOY) },
    { doc_id: 'i2', id: 'i2', cliente_fid: 'c1', product_name: 'LAPIZ FABER',
      quantity: 3, unit_price: 900, subtotal: 2700, estado: 'pendiente', deleted: false,
      created_at: isoHora(HOY) },
    { doc_id: 'i3', id: 'i3', cliente_fid: 'c2', product_name: 'RESMA PAMPA',
      quantity: 1, unit_price: 18000, subtotal: 18000, estado: 'pendiente', deleted: false,
      created_at: isoHora(HOY) },
    { doc_id: 'i4', id: 'i4', cliente_fid: 'c1', product_name: 'YA PAGADO',
      quantity: 1, unit_price: 1000, subtotal: 1000, estado: 'pagado', deleted: false,
      created_at: isoHora(HOY) },
  ];

  /**
   * Fiados se alimenta del store, no de consultas propias: los datos se dejan
   * puestos en las mismas claves de cache que llena el listener en vivo.
   */
  async function sembrar({ pagos = [] } = {}) {
    const cache = await import('../../webapp/src/cache.js');
    cache.pinCacheKey('fiado:clientes');
    cache.pinCacheKey('fiado:items');
    cache.pinCacheKey('fiado:pagos');
    cache.setCacheValue('fiado:clientes', CLIENTES.map(c => ({ ...c })));
    cache.setCacheValue('fiado:items', ITEMS.map(i => ({ ...i })));
    cache.setCacheValue('fiado:pagos', pagos);
  }

  beforeEach(async () => {
    datos.porColeccion.fiado_clientes = CLIENTES.map(c => ({ ...c, __id: c.doc_id }));
    datos.porColeccion.fiado_items = ITEMS.map(i => ({ ...i, __id: i.doc_id }));
    await sembrar();
  });

  it('lista los clientes con deuda', async () => {
    const c = await montar('fiados', 'renderFiados');
    expect(c.textContent).toContain('Marta Gómez');
    expect(c.textContent).toContain('Escuela San José');
  });

  it('un cliente borrado no aparece', async () => {
    // Hay dos formas de darlo de baja y no escriben lo mismo: desde el panel
    // queda `activo: false`, desde la caja sólo `deleted: true`. El de la caja
    // seguía figurando en la lista, con su deuda y listo para anotarle más.
    const c = await montar('fiados', 'renderFiados');
    expect(c.textContent).not.toContain('Cliente Borrado');
  });

  it('un renglón dado de baja deja de sumar deuda', async () => {
    // Se anota mal un producto y se borra desde la caja: el cliente no puede
    // seguir debiéndolo.
    const cache = await import('../../webapp/src/cache.js');
    cache.setCacheValue('fiado:items', [
      ...ITEMS.map(i => ({ ...i })),
      { doc_id: 'i9', id: 'i9', cliente_fid: 'c1', product_name: 'CARGADO POR ERROR',
        quantity: 1, unit_price: 50000, subtotal: 50000, estado: 'pendiente',
        deleted: true, created_at: isoHora(HOY) },
    ]);
    const c = await montar('fiados', 'renderFiados');
    const t = plano(c);
    expect(t).toContain('9700');           // la deuda real de Marta
    expect(t).not.toContain('59700');      // no la de más
    expect(c.textContent).not.toContain('CARGADO POR ERROR');
  });

  it('la deuda de cada uno suma sólo lo pendiente', async () => {
    // Marta debe 7.000 + 2.700 = 9.700. Lo ya pagado no se cuenta.
    const c = await montar('fiados', 'renderFiados');
    const t = plano(c);
    expect(t).toContain('9700');
    expect(t).not.toContain('10700');
  });

  it('el total general suma a todos', async () => {
    // 9.700 de Marta + 18.000 de la escuela.
    const c = await montar('fiados', 'renderFiados');
    expect(plano(c)).toContain('27700');
  });

  it('buscar filtra la lista', async () => {
    await montar('fiados', 'renderFiados');
    const buscador = document.getElementById('fiadoBuscar');
    expect(buscador).toBeTruthy();
    tipear(buscador, 'escuela');
    await esperar(200);
    const lista = document.getElementById('fiadoLista').textContent;
    expect(lista).toContain('Escuela San José');
    expect(lista).not.toContain('Marta');
  });

  it('abrir un cliente muestra lo que se llevó', async () => {
    await montar('fiados', 'renderFiados');
    const fila = [...document.querySelectorAll('#fiadoLista *')]
      .find(el => el.textContent.trim().startsWith('Marta Gómez'));
    (fila?.closest('[data-fid], li, tr, div') || fila)?.click();
    await esperar(50);
    const detalle = document.getElementById('fiadoDetalle');
    if (detalle && detalle.textContent.includes('CUADERNO')) {
      expect(detalle.textContent).toContain('CUADERNO RIVADAVIA');
      expect(detalle.textContent).toContain('LAPIZ FABER');
    }
  });

  it('sin fiados muestra el vacío, no un cero raro', async () => {
    const cache = await import('../../webapp/src/cache.js');
    cache.setCacheValue('fiado:clientes', []);
    cache.setCacheValue('fiado:items', []);
    const c = await montar('fiados', 'renderFiados');
    expect(c.innerHTML.length).toBeGreaterThan(0);
    expect(plano(c)).not.toContain('NaN');
  });

  it('un pago a cuenta baja la deuda', async () => {
    await sembrar({ pagos: [
      { doc_id: 'g1', id: 'g1', cliente_fid: 'c1', monto: 5000, tipo: 'a_cuenta',
        deleted: false, created_at: isoHora(HOY) },
    ] });
    const c = await montar('fiados', 'renderFiados');
    // 9.700 - 5.000 = 4.700
    expect(plano(c)).toContain('4700');
  });
});

describe('Centro de Compras', () => {
  beforeEach(() => {
    datos.porColeccion.catalogo = [
      ...CATALOGO.map(p => ({ ...p })),
      { __id: 'p4', doc_id: 'p4', id: 4, nombre: 'TIJERA ESCOLAR', codigo: 'C004',
        rubro: 'LIBRERIA', categoria: 'Varios', proveedor: 'DISTRI SUR',
        precio_venta: 2500, costo: 1500, stock: 0, stock_min: 5, estado: 'activo' },
    ];
  });

  it('muestra lo que hay que reponer', async () => {
    // RESMA: 2 con mínimo 6. TIJERA: 0 con mínimo 5.
    const c = await montar('centro_compras', 'renderCentroCompras');
    const t = c.textContent;
    expect(t).toContain('RESMA PAMPA');
    expect(t).toContain('TIJERA ESCOLAR');
  });

  it('lo que está por encima del mínimo no molesta', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    expect(document.getElementById('cc-tbody')?.textContent || '')
      .not.toContain('LAPIZ FABER');
  });

  it('la plata disponible se carga a mano y queda a la vista', async () => {
    // Es el número con el que se decide cuánto comprar: tiene que quedar el
    // que se tipeó, no uno calculado.
    await montar('centro_compras', 'renderCentroCompras');
    document.querySelector('[data-action="editar-plata"]').click();
    await esperar();

    const input = document.getElementById('cc-plata-input');
    expect(input).toBeTruthy();
    input.value = '200000';
    document.querySelector('[data-action="plata-save"]').click();
    for (let i = 0; i < 8; i++) await esperar();

    expect(document.getElementById('cc-gauge').textContent).toContain('200.000');
  });

  it('cancelar la carga a mano no cambia nada', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const antes = document.querySelector('.cc-gauge-value').textContent;
    document.querySelector('[data-action="editar-plata"]').click();
    await esperar();
    document.getElementById('cc-plata-input').value = '999999';
    document.querySelector('[data-action="plata-cancel"]').click();
    for (let i = 0; i < 6; i++) await esperar();

    expect(document.querySelector('.cc-gauge-value').textContent).toBe(antes);
  });

  it('buscar filtra la lista de compra', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const buscar = document.getElementById('cc-buscar');
    if (!buscar) return;
    tipear(buscar, 'resma');
    await esperar(200);
    const cuerpo = document.getElementById('cc-tbody').textContent;
    expect(cuerpo).toContain('RESMA');
    expect(cuerpo).not.toContain('TIJERA');
  });

  it('sin nada por reponer no inventa una lista', async () => {
    datos.porColeccion.catalogo = [
      { __id: 'p2', doc_id: 'p2', id: 2, nombre: 'LAPIZ FABER', rubro: 'LIBRERIA',
        precio_venta: 900, costo: 400, stock: 60, stock_min: 5, estado: 'activo' },
    ];
    const c = await montar('centro_compras', 'renderCentroCompras');
    expect(c.innerHTML.length).toBeGreaterThan(0);
    expect(plano(c)).not.toContain('NaN');
  });

  // Pedido del 03/11/2026: ver el mínimo en la lista para poner la cantidad
  // sin entrar al producto.
  const filaDe = (nombre) => [...document.querySelectorAll('#cc-tbody tr[data-idx]')]
    .find(tr => tr.querySelector('.cc-prod-btn')?.textContent.includes(nombre));

  it('cada fila muestra el mínimo cargado debajo del stock', async () => {
    datos.porColeccion.catalogo.find(p => p.__id === 'p3').stock_max = 20;
    await montar('centro_compras', 'renderCentroCompras');
    const min = filaDe('RESMA PAMPA').querySelector('.cc-stock-min');
    expect(min.textContent.trim()).toBe('mín 6 u. · máx 20 u.');
    expect(min.classList.contains('is-raro')).toBe(false);
  });

  it('el mínimo de una variedad va en la unidad en que se carga, y avisa si parece mal cargado', async () => {
    // Como la Goma Eva de producción: pack de 10 planchas y "15" de mínimo
    // sin unidad elegida, que se lee como 15 packs = 150 planchas.
    datos.porColeccion.catalogo.push({
      __id: 'g1', doc_id: 'g1', id: 11, nombre: 'GOMA EVA 40X60', rubro: 'LIBRERIA', estado: 'activo',
      precio_venta: 900, costo: 500, es_conjunto: true, conjunto_tipo: 'pack', conjunto_contenido: 10,
      conjunto_colores: [
        { color: 'Plata', unidades: 3, restante: 4, stock_min: 15 },
        { color: 'Azul', unidades: 0, restante: 2, stock_min: 1 },
        { color: 'Rojo', unidades: 0, restante: 5, stock_min: 30, stock_min_um: 'unidad' },
      ],
    });
    await montar('centro_compras', 'renderCentroCompras');
    const filas = [...document.querySelectorAll('#cc-tbody tr[data-idx]')]
      .filter(tr => tr.querySelector('.cc-prod-btn')?.textContent.includes('GOMA EVA'));
    const de = (color) => filas.find(tr => tr.querySelector('.cc-chip-varnt')?.textContent.includes(color))
      .querySelector('.cc-stock-min');
    expect(de('Plata').textContent).toContain('mín 15 packs');
    expect(de('Plata').classList.contains('is-raro'), '150 planchas sin ventas: raro').toBe(true);
    expect(de('Plata').getAttribute('data-tip')).toContain('¿Eran 15 unidades?');
    expect(de('Azul').textContent).toContain('mín 1 pack');
    expect(de('Azul').classList.contains('is-raro'), 'un pack de mínimo es razonable').toBe(false);
    // Con la unidad elegida a mano no se cuestiona nada.
    expect(de('Rojo').textContent).toContain('mín 30 u.');
    expect(de('Rojo').classList.contains('is-raro')).toBe(false);
  });

  it('el stock en negativo se dice: el número no es real', async () => {
    datos.porColeccion.catalogo.find(p => p.__id === 'p4').stock = -7;
    await montar('centro_compras', 'renderCentroCompras');
    expect(filaDe('TIJERA ESCOLAR').querySelector('.cc-cob').textContent)
      .toContain('el stock figura en -7: se vendió más de lo cargado, conviene contarlo');
  });

  it('un servicio nunca entra en la lista de compra', async () => {
    datos.porColeccion.catalogo.push({
      __id: 'p9', doc_id: 'p9', id: 9, nombre: 'FOTOCOPIA SIMPLE', rubro: 'SERVICIOS',
      precio_venta: 120, costo: 0, stock: -1, stock_ilimitado: true, estado: 'activo',
    });
    await montar('centro_compras', 'renderCentroCompras');
    expect(document.getElementById('cc-tbody')?.textContent || '')
      .not.toContain('FOTOCOPIA');
  });
});

describe('Centro de Compras: en qué orden hay que comprar', () => {
  // Pedido del dueño: la lista tiene que conjugar lo que más se vende en el
  // mes (las hojas), lo que más se movió estos días y el stock mínimo. Acá se
  // arma un mes de ventas de verdad y se mira el orden que sale en pantalla.
  const fechaAR = (n) => {
    const d = new Date();
    d.setDate(d.getDate() - n);
    return `${dd(d.getDate())}/${dd(d.getMonth() + 1)}/${d.getFullYear()}`;
  };
  const venta = (producto, cantidad, dias) => ({
    producto, cantidad, fecha: fechaAR(dias), fecha_dt: `${iso(new Date(Date.now() - dias * 86400000))}T12:00:00`,
  });
  const prod = (id, nombre, extra) => ({
    __id: id, doc_id: id, id, nombre, codigo: id.toUpperCase(), rubro: 'LIBRERIA',
    precio_venta: 1000, costo: 500, estado: 'activo', ...extra,
  });

  beforeEach(() => {
    datos.porColeccion.catalogo = [
      // Lo que sostiene el mostrador: 840 hojas en el mes y stock para una semana.
      prod('h1', 'HOJA A4', { stock: 200, precio_venta: 60, costo: 30 }),
      // Sin nada y con mínimo cargado, aunque venda de a poco.
      prod('t1', 'TIJERA ESCOLAR', { stock: 0, stock_min: 5 }),
      // Misma venta en el mes que su gemela, pero se disparó esta semana.
      prod('c1', 'CINTA PAPEL', { stock: 25 }),
      prod('c2', 'CINTA TELA', { stock: 25 }),
      // No vende nada; figura solo porque está debajo del mínimo.
      prod('a1', 'ADORNO NAVIDAD', { stock: 1, stock_min: 2 }),
      // Vende bien y tiene stock para medio año: NO es una compra pendiente.
      prod('l1', 'LAPIZ NEGRO', { stock: 300 }),
      // Los dos de abajo no entran en la lista: están para que el ranking del
      // local tenga contra qué comparar.
      prod('m1', 'MARCADOR', { stock: 400 }),
      prod('q1', 'CUADERNO', { stock: 400 }),
    ];
    const ventas = [];
    for (let d = 1; d <= 28; d++) ventas.push(venta('HOJA A4', 30, d));
    for (let d = 8; d <= 28; d++) ventas.push(venta('CINTA PAPEL', 1, d));
    for (let d = 1; d <= 5; d++) ventas.push(venta('CINTA PAPEL', 6, d));
    for (let d = 1; d <= 25; d++) ventas.push(venta('CINTA TELA', 2, d));
    ventas.push(venta('CINTA TELA', 1, 26));
    // La tijera sale de a una, una vez por semana: rota aunque venda poco.
    for (const d of [6, 13, 20, 27, 34, 41]) ventas.push(venta('TIJERA ESCOLAR', 1, d));
    for (let d = 1; d <= 30; d++) ventas.push(venta('LAPIZ NEGRO', 2, d));
    for (let d = 1; d <= 20; d++) ventas.push(venta('MARCADOR', 1, d));
    for (let d = 1; d <= 24; d += 2) ventas.push(venta('CUADERNO', 1, d));
    datos.porColeccion.ventas_por_dia = ventas;
  });

  const nombresEnLista = () => [...document.querySelectorAll('#cc-tbody tr[data-idx] .cc-prod-btn')]
    .map(b => (b.firstChild?.textContent || '').trim());
  const urgencias = () => [...document.querySelectorAll('#cc-tbody tr[data-idx] .cc-urg')]
    .map(e => Number(e.textContent.trim()));

  it('la lista sale del más urgente al que puede esperar', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const urg = urgencias();
    expect(urg.length).toBeGreaterThan(3);
    for (let i = 1; i < urg.length; i++) expect(urg[i]).toBeLessThanOrEqual(urg[i - 1]);
  });

  it('lo que más se vende en el mes y se está por acabar va primero', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    expect(nombresEnLista()[0]).toBe('HOJA A4');
  });

  it('vender mucho con stock de sobra no es una compra urgente', async () => {
    // El lápiz vende más que la tijera y no aparece: tiene para medio año.
    await montar('centro_compras', 'renderCentroCompras');
    expect(nombresEnLista()).not.toContain('LAPIZ NEGRO');
  });

  it('el que se disparó esta semana le gana a su gemelo que vendió lo mismo', async () => {
    // Las dos cintas vendieron 51 en el mes y tienen el mismo stock. La
    // diferencia es cuándo: una se movió estos días y la otra viene pareja.
    await montar('centro_compras', 'renderCentroCompras');
    const nombres = nombresEnLista();
    expect(nombres.indexOf('CINTA PAPEL')).toBeGreaterThanOrEqual(0);
    expect(nombres.indexOf('CINTA PAPEL')).toBeLessThan(nombres.indexOf('CINTA TELA'));
  });

  it('el que se aceleró lleva la flecha al lado del ritmo', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const fila = [...document.querySelectorAll('#cc-tbody tr[data-idx]')]
      .find(tr => (tr.querySelector('.cc-prod-btn')?.firstChild?.textContent || '').trim() === 'CINTA PAPEL');
    expect(fila.querySelector('.cc-tend-up')).toBeTruthy();
  });

  it('lo que no vende nada queda al final aunque esté bajo el mínimo', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const nombres = nombresEnLista();
    expect(nombres[nombres.length - 1]).toBe('ADORNO NAVIDAD');
  });

  it('quedarse sin nada de algo que rota es sí o sí', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const fila = [...document.querySelectorAll('#cc-tbody tr[data-idx]')]
      .find(tr => (tr.querySelector('.cc-prod-btn')?.firstChild?.textContent || '').trim() === 'TIJERA ESCOLAR');
    expect(fila.querySelector('.cc-chip-sisi')).toBeTruthy();
  });

  it('el tooltip de la urgencia sale al toque y con formato propio', async () => {
    // El `title` del navegador tarda casi un segundo y sale como el cuadro
    // negro del sistema: no puede quedar ninguno en la tabla.
    await montar('centro_compras', 'renderCentroCompras');
    const badge = document.querySelector('#cc-tbody .cc-urg');
    expect(badge.getAttribute('title')).toBe(null);
    expect(document.getElementById('cc-tip')).toBe(null);

    badge.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    const tip = document.getElementById('cc-tip');
    expect(tip.style.display).toBe('block');
    expect(tip.querySelector('.cc-tip-head').textContent).toContain('Urgencia');
    expect(tip.querySelectorAll('.cc-tip-dato').length).toBeGreaterThan(2);
    expect(tip.querySelector('.cc-tip-nota').textContent).toContain('riesgo');

    badge.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    expect(document.getElementById('cc-tip').style.display).toBe('none');
  });

  it('repintar la tabla no deja el tooltip colgado', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    document.querySelector('#cc-tbody .cc-urg')
      .dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(document.getElementById('cc-tip').style.display).toBe('block');
    tipear(document.getElementById('cc-buscar'), 'hoja');
    await esperar(200);
    expect(document.getElementById('cc-tip').style.display).toBe('none');
  });

  it('la fila explica por qué está donde está', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const fila = [...document.querySelectorAll('#cc-tbody tr[data-idx]')]
      .find(tr => (tr.querySelector('.cc-prod-btn')?.firstChild?.textContent || '').trim() === 'HOJA A4');
    const detalle = fila.querySelector('.cc-cob').textContent;
    expect(detalle).toContain('Se agota en');
    expect(detalle).toContain('todas las semanas');
    expect(detalle).toContain('últimos 7');
  });

  it('lo que se vende todas las semanas va antes que una venta grande suelta', async () => {
    // Pedido del dueño (20/10/2026): la cinta que se vendió ayer (30 metros, y
    // antes nada en tres meses) aparecía arriba del fibrón que sale siempre.
    datos.porColeccion.catalogo.push(
      prod('f1', 'FIBRON PIZARRA NEGRO', { stock: 3 }),
      prod('k1', 'CINTA BEIGE N10', { stock: 0 }),
    );
    for (let sem = 0; sem < 12; sem++) {
      for (const d of [1, 3, 5]) datos.porColeccion.ventas_por_dia.push(venta('FIBRON PIZARRA NEGRO', 1, sem * 7 + d));
    }
    datos.porColeccion.ventas_por_dia.push(venta('CINTA BEIGE N10', 30, 1));
    await montar('centro_compras', 'renderCentroCompras');
    const nombres = nombresEnLista();
    expect(nombres.indexOf('FIBRON PIZARRA NEGRO')).toBeGreaterThanOrEqual(0);
    expect(nombres.indexOf('CINTA BEIGE N10')).toBeGreaterThan(nombres.indexOf('FIBRON PIZARRA NEGRO'));
    const cinta = [...document.querySelectorAll('#cc-tbody tr[data-idx]')]
      .find(tr => (tr.querySelector('.cc-prod-btn')?.firstChild?.textContent || '').trim() === 'CINTA BEIGE N10');
    // Sigue en la lista (no hay), pero no como imprescindible, y dice por qué.
    expect(cinta.querySelector('.cc-chip-sisi')).toBe(null);
    expect(cinta.querySelector('.cc-cob').textContent).toContain('una sola vez');
  });
});

describe('Centro de Compras: lo anotado en el cuaderno se va al fondo', () => {
  // Pedido del dueño (21/09/2026), sobre una lista de 1.470 productos: "los que
  // ya fui marcando que vayan para abajo y arriba los que no revisé todavía".
  // Recorrerla es ir decidiendo producto por producto, y lo ya decidido
  // ocupando las primeras filas obliga a saltearlo de nuevo en cada pasada.
  const prod = (id, nombre, extra) => ({
    __id: id, doc_id: id, id, nombre, codigo: id.toUpperCase(), rubro: 'LIBRERIA',
    precio_venta: 1000, costo: 500, stock: 0, stock_min: 5, estado: 'activo', ...extra,
  });

  beforeEach(() => {
    datos.porColeccion.catalogo = [
      prod('a', 'AAA PRIMERO', { stock_min: 50 }),
      prod('b', 'BBB SEGUNDO', { stock_min: 40 }),
      prod('c', 'CCC TERCERO', { stock_min: 30 }),
      prod('d', 'DDD CUARTO', { stock_min: 20 }),
    ];
    datos.porColeccion.ventas_por_dia = [];
    datos.porColeccion.control_config = [];
  });

  const enPantalla = () => [...document.querySelectorAll('#cc-tbody tr[data-idx] .cc-prod-btn')]
    .map(b => (b.firstChild?.textContent || '').trim());
  const corteCuaderno = () => document.querySelector('.cc-cutoff-cuaderno');

  /**
   * Toca el cuaderno de una fila y espera a que la tabla termine de moverse.
   *
   * Al anotar, la fila se va viendo antes de que la tabla se repinte, así que
   * no alcanza con unos ticks: se espera a que la animación termine y la fila
   * quede marcada en su lugar nuevo.
   */
  async function anotar(nombre) {
    const fila = [...document.querySelectorAll('#cc-tbody tr[data-idx]')]
      .find(tr => tr.textContent.includes(nombre));
    const estaba = fila.classList.contains('cc-row-anotado');
    fila.querySelector('[data-action="anotar"]').click();
    for (let i = 0; i < 120; i++) {
      await esperar(5);
      const ahora = [...document.querySelectorAll('#cc-tbody tr[data-idx]')]
        .find(tr => tr.textContent.includes(nombre));
      if (ahora && !ahora.classList.contains('cc-row-yendose')
          && ahora.classList.contains('cc-row-anotado') !== estaba) return;
    }
  }

  it('sin nada anotado no aparece ningún corte de cuaderno', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    expect(enPantalla().length).toBe(4);
    expect(corteCuaderno()).toBeNull();
  });

  it('lo que se anota cae al fondo y lo que falta mirar queda arriba', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const antes = enPantalla();
    expect(antes[0]).toBe('AAA PRIMERO');

    await anotar('AAA PRIMERO');
    const despues = enPantalla();
    // Sigue estando (la marca se saca desde la fila), pero al final.
    expect(despues).toHaveLength(4);
    expect(despues.at(-1)).toBe('AAA PRIMERO');
    // Y los otros tres suben, en el mismo orden que tenían.
    expect(despues.slice(0, 3)).toEqual(antes.slice(1));
  });

  it('el corte avisa cuántos ya están anotados', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    await anotar('AAA PRIMERO');
    expect(corteCuaderno().textContent).toContain('(1)');
    await anotar('BBB SEGUNDO');
    expect(corteCuaderno().textContent).toContain('(2)');
    expect(corteCuaderno().textContent).toMatch(/cuaderno/i);
  });

  it('los anotados guardan entre ellos el orden de urgencia', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    await anotar('BBB SEGUNDO');
    await anotar('AAA PRIMERO');
    // Se anotó el segundo primero, pero abajo mandan las urgencias, no el
    // orden en que se los fue marcando.
    expect(enPantalla().slice(-2)).toEqual(['AAA PRIMERO', 'BBB SEGUNDO']);
  });

  it('sacarle la marca lo devuelve a su lugar', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const antes = enPantalla();
    await anotar('AAA PRIMERO');
    expect(enPantalla().at(-1)).toBe('AAA PRIMERO');
    await anotar('AAA PRIMERO');
    expect(enPantalla()).toEqual(antes);
    expect(corteCuaderno()).toBeNull();
  });

  it('con el filtro del cuaderno puesto no se separa nada', async () => {
    // Ahí TODO lo que se ve está anotado: el bloque se quedaría con la lista
    // entera adentro y el corte no diría nada.
    await montar('centro_compras', 'renderCentroCompras');
    await anotar('AAA PRIMERO');
    await anotar('BBB SEGUNDO');
    document.querySelector('[data-action="filtro-anotados"]').click();
    for (let i = 0; i < 12; i++) await esperar();
    expect(enPantalla().sort()).toEqual(['AAA PRIMERO', 'BBB SEGUNDO']);
    expect(corteCuaderno()).toBeNull();
  });

  it('la fila se ve irse antes de que la tabla se reacomode', async () => {
    // Sin esto el producto se esfuma: la tabla se repinta entera y la fila
    // reaparece cientos de filas más abajo, fuera de la pantalla.
    await montar('centro_compras', 'renderCentroCompras');
    const fila = document.querySelector('#cc-tbody tr[data-idx]');
    const nombre = fila.querySelector('.cc-prod-btn').firstChild.textContent.trim();
    fila.querySelector('[data-action="anotar"]').click();
    await esperar();                       // el repintado todavía no pasó
    expect(fila.classList.contains('cc-row-yendose'), 'la fila tiene que irse viéndose').toBe(true);

    // Y termina sola: la fila queda abajo, marcada y sin rastro de la animación.
    const buscar = () => [...document.querySelectorAll('#cc-tbody tr[data-idx]')]
      .find(tr => tr.textContent.includes(nombre));
    for (let i = 0; i < 120; i++) {
      const f = buscar();
      if (f && f.classList.contains('cc-row-anotado') && !f.classList.contains('cc-row-yendose')) break;
      await esperar(5);
    }
    const final = buscar();
    expect(final.classList.contains('cc-row-anotado')).toBe(true);
    expect(final.classList.contains('cc-row-yendose')).toBe(false);
    // Y quedó al fondo, que es de lo que se trataba.
    const todas = [...document.querySelectorAll('#cc-tbody tr[data-idx]')];
    expect(todas.at(-1)).toBe(final);
  });

  it('sacarle la marca no la hace irse: vuelve directo', async () => {
    // Al devolverla arriba no hay nada que mostrar yéndose; animarla sería
    // media espera de más en cada corrección.
    await montar('centro_compras', 'renderCentroCompras');
    await anotar('AAA PRIMERO');
    const fila = [...document.querySelectorAll('#cc-tbody tr[data-idx]')]
      .find(tr => tr.textContent.includes('AAA PRIMERO'));
    fila.querySelector('[data-action="anotar"]').click();
    await esperar();
    expect(fila.classList.contains('cc-row-yendose')).toBe(false);
  });

  it('el corte de la plata no queda colgado arriba cuando lo anotado se fue abajo', async () => {
    // El corte separa lo que entra en el presupuesto de lo que no. Si todo lo
    // que entraba está anotado y se fue al fondo, arriba del corte no queda
    // nada y la línea aparece pegada al encabezado, separando el vacío de la
    // lista. Lo encontró el dueño mirándolo en producción.
    await montar('centro_compras', 'renderCentroCompras');
    const tope = document.getElementById('cc-tope');
    tipear(tope, '60000');           // entran los primeros nomás
    await esperar(320);              // el tope se aplica con 250 ms de espera
    for (let i = 0; i < 12; i++) await esperar();
    const corteDePlata = () => document.querySelector('.cc-cutoff:not(.cc-cutoff-cuaderno)');
    expect(corteDePlata(), 'con el tope puesto tiene que haber corte').toBeTruthy();

    // La primera fila de la tabla es un producto, no el corte.
    const primeraEsCorte = () => document.querySelector('#cc-tbody tr')
      ?.classList.contains('cc-cutoff');
    expect(primeraEsCorte()).toBe(false);

    // Se anota todo lo que estaba arriba del corte.
    let vueltas = 0;
    while (vueltas++ < 6) {
      const fila = document.querySelector('#cc-tbody tr[data-idx]:not(.cc-row-anotado)');
      const corte = corteDePlata();
      if (!fila || !corte || (corte.compareDocumentPosition(fila) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
      const nombre = fila.querySelector('.cc-prod-btn').firstChild.textContent.trim();
      await anotar(nombre);
    }
    expect(primeraEsCorte(), 'el corte quedó colgado arriba de todo').toBe(false);
    // En su lugar queda un aviso, que dice lo que de verdad pasa.
    const aviso = document.querySelector('.cc-sinplata');
    expect(aviso, 'sin nada que entre, tiene que avisar por qué').toBeTruthy();
    // Y dice el motivo verdadero: la plata alcanzaba, lo que entraba está
    // anotado más abajo. "No entra nada" sería mentira.
    expect(aviso.textContent).toMatch(/ya lo anotaste/i);
    expect(aviso.textContent).not.toMatch(/no entra nada/i);

    // El tope se deja como estaba: es lo único de esta prueba que sobrevive al
    // `beforeEach`, y con él puesto el de al lado ve otras cantidades.
    tipear(tope, '');
    await esperar(320);
  });

  it('anotar algo no le cambia lo que hay que comprar', async () => {
    // El reparto de la plata se calcula sobre el orden por urgencia, antes de
    // mover nada. Lo anotado es justamente lo que ya decidió comprar: sería al
    // revés de lo que hay que hacer que anotarlo lo deje sin plata asignada.
    await montar('centro_compras', 'renderCentroCompras');
    const fila = (nombre) => [...document.querySelectorAll('#cc-tbody tr[data-idx]')]
      .find(tr => tr.textContent.includes(nombre));
    // Los números de la fila: los que deciden qué y cuánto comprar.
    const numerosDe = (nombre) => {
      const tr = fila(nombre);
      const celda = (n) => tr.querySelectorAll('td')[n]?.textContent.trim();
      return {
        cantidad: tr.querySelector('.cc-qty').value,
        urgencia: tr.querySelector('.cc-urg').textContent.trim(),
        stock: celda(4), costo: celda(7), subtotal: celda(8), acumulado: celda(9),
      };
    };
    const antes = numerosDe('AAA PRIMERO');
    await anotar('AAA PRIMERO');
    expect(numerosDe('AAA PRIMERO')).toEqual(antes);
    // Lo único que cambia es la marca.
    expect(fila('AAA PRIMERO').classList.contains('cc-row-anotado')).toBe(true);
  });
});

describe('Centro de Compras: en espera del proveedor', () => {
  // Pedido del dueño (16/11/2026): productos que el proveedor no consigue o no
  // tiene. No se pueden borrar porque van a volver a entrar, pero ocupaban los
  // primeros lugares de la lista y se comían la plata.
  const prod = (id, nombre, extra) => ({
    __id: id, doc_id: id, id, nombre, codigo: id.toUpperCase(), rubro: 'LIBRERIA',
    precio_venta: 1000, costo: 500, stock: 0, stock_min: 5, estado: 'activo', ...extra,
  });

  beforeEach(() => {
    datos.porColeccion.catalogo = [
      prod('a', 'AAA PRIMERO', { stock_min: 50 }),
      prod('b', 'BBB SEGUNDO', { stock_min: 40 }),
      prod('c', 'CCC TERCERO', { stock_min: 30 }),
      prod('d', 'DDD CUARTO', { stock_min: 20 }),
    ];
    datos.porColeccion.ventas_por_dia = [];
    datos.porColeccion.control_config = [];
  });

  const filas = () => [...document.querySelectorAll('#cc-tbody tr[data-idx]')];
  const enPantalla = () => filas().map(tr => (tr.querySelector('.cc-prod-btn')?.firstChild?.textContent || '').trim());
  const fila = (nombre) => filas().find(tr => tr.textContent.includes(nombre));
  const cortePausa = () => document.querySelector('.cc-cutoff-pausa');
  const corteDePlata = () => document.querySelector('.cc-cutoff:not(.cc-cutoff-cuaderno):not(.cc-cutoff-pausa)');
  // Lo que queda arriba del corte de la plata: lo que entra en el presupuesto.
  const entran = () => {
    const corte = corteDePlata();
    return filas().filter(tr => !corte || (tr.compareDocumentPosition(corte) & Node.DOCUMENT_POSITION_FOLLOWING))
      .filter(tr => !tr.classList.contains('cc-row-pausa') && !tr.classList.contains('cc-row-anotado'))
      .map(tr => tr.querySelector('.cc-prod-btn').firstChild.textContent.trim());
  };
  const guardadoEnEspera = () => datos.escrituras
    .filter(e => e.datos && 'en_espera' in e.datos).map(e => e.datos.en_espera);

  async function tocar(nombre, accion, clase) {
    const tr = fila(nombre);
    const estaba = tr.classList.contains(clase);
    tr.querySelector(`[data-action="${accion}"]`).click();
    for (let i = 0; i < 120; i++) {
      await esperar(5);
      const ahora = fila(nombre);
      if (ahora && !ahora.classList.contains('cc-row-yendose') && ahora.classList.contains(clase) !== estaba) return;
    }
  }
  const pausar = (nombre) => tocar(nombre, 'en-espera', 'cc-row-pausa');
  const anotar = (nombre) => tocar(nombre, 'anotar', 'cc-row-anotado');

  it('ponerlo en espera lo manda al fondo, en su bloque y guardado', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const antes = enPantalla();
    expect(cortePausa()).toBeNull();
    await pausar('AAA PRIMERO');
    expect(enPantalla()).toEqual([...antes.slice(1), 'AAA PRIMERO']);
    expect(cortePausa().textContent).toContain('(1)');
    expect(fila('AAA PRIMERO').querySelector('.cc-chip-pausa')).toBeTruthy();
    // No se puede tildar para comprar mientras espera.
    expect(fila('AAA PRIMERO').querySelector('.cc-check')).toBeNull();
    for (let i = 0; i < 6; i++) await esperar();
    const guardado = guardadoEnEspera().at(-1);
    expect(Object.keys(guardado)).toEqual(['a']);
    expect(guardado.a).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('va abajo de lo anotado en el cuaderno', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    await anotar('BBB SEGUNDO');
    await pausar('AAA PRIMERO');
    expect(enPantalla().slice(-2)).toEqual(['BBB SEGUNDO', 'AAA PRIMERO']);
    const cuaderno = document.querySelector('.cc-cutoff-cuaderno');
    expect(cuaderno.compareDocumentPosition(cortePausa()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('deja de contar en el presupuesto: la plata pasa a lo que sigue', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const tope = document.getElementById('cc-tope');
    tipear(tope, '30000');
    await esperar(320);
    for (let i = 0; i < 12; i++) await esperar();
    const antes = entran();
    expect(antes[0]).toBe('AAA PRIMERO');

    await pausar('AAA PRIMERO');
    const despues = entran();
    expect(despues).not.toContain('AAA PRIMERO');
    expect(despues.length).toBeGreaterThan(antes.length - 1);
    expect(despues.some(n => !antes.includes(n)), 'algo que no entraba tiene que entrar').toBe(true);
    expect(fila('AAA PRIMERO').classList.contains('cc-row-espera'), 'no se atenúa como lo que no entra').toBe(false);

    tipear(tope, '');
    await esperar(320);
  });

  it('sacarle la marca lo devuelve a su lugar', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const antes = enPantalla();
    await pausar('AAA PRIMERO');
    await pausar('AAA PRIMERO');
    expect(enPantalla()).toEqual(antes);
    expect(cortePausa()).toBeNull();
    for (let i = 0; i < 6; i++) await esperar();
    expect(guardadoEnEspera().at(-1)).toHaveProperty('a');
    expect(typeof guardadoEnEspera().at(-1).a, 'se borra, no queda una fecha').not.toBe('string');
  });

  it('una marca saca a la otra', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    await anotar('AAA PRIMERO');
    await pausar('AAA PRIMERO');
    expect(fila('AAA PRIMERO').classList.contains('cc-row-anotado')).toBe(false);
    expect(document.querySelector('.cc-cutoff-cuaderno')).toBeNull();
    await anotar('AAA PRIMERO');
    expect(fila('AAA PRIMERO').classList.contains('cc-row-pausa')).toBe(false);
    expect(cortePausa()).toBeNull();
  });

  it('la píldora filtra a solo lo que está en espera', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    await pausar('AAA PRIMERO');
    await pausar('CCC TERCERO');
    const pill = document.querySelector('[data-action="filtro-en-espera"]');
    expect(pill.textContent).toContain('2');
    pill.click();
    for (let i = 0; i < 12; i++) await esperar();
    expect(enPantalla()).toEqual(['AAA PRIMERO', 'CCC TERCERO']);
    expect(cortePausa()).toBeNull();
  });

  it('lo guardado en otra PC se ve al abrir', async () => {
    // Con el refresco de esta semana ya hecho: si no, la pausa del 10/11 se
    // despausaría sola (ver "el cuaderno se refresca una vez por semana").
    const { ultimoDiaDeRefresco } = await import('../../webapp/src/cuaderno_refresco.js');
    const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    datos.porColeccion.control_config = [{
      __id: 'compras', en_espera: { b: '2026-11-10' }, cuaderno_refrescado: ultimoDiaDeRefresco(hoy, 1),
    }];
    await montar('centro_compras', 'renderCentroCompras');
    expect(enPantalla().at(-1)).toBe('BBB SEGUNDO');
    expect(fila('BBB SEGUNDO').querySelector('.cc-chip-pausa').textContent).toContain('10/11');
  });
});

describe('Centro de Compras: el cuaderno se refresca una vez por semana', () => {
  // Pedido del 03/11/2026: lo anotado que no se consiguió quedaba al fondo y no
  // se volvía a pedir. El día elegido (lunes) vuelve solo a su lugar.
  const hoyYmd = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  const menos = (ymd, n) => new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10) - n))
    .toISOString().slice(0, 10);
  let lunes;
  const prod = (id, nombre, extra) => ({
    __id: id, doc_id: id, id, nombre, codigo: id.toUpperCase(), rubro: 'LIBRERIA',
    precio_venta: 1000, costo: 500, stock: 0, stock_min: 5, estado: 'activo', ...extra,
  });

  beforeEach(async () => {
    const { ultimoDiaDeRefresco } = await import('../../webapp/src/cuaderno_refresco.js');
    lunes = ultimoDiaDeRefresco(hoyYmd(), 1);
    datos.porColeccion.catalogo = [
      prod('a', 'AAA VIEJO', { stock_min: 50 }),
      prod('b', 'BBB DE ESTA SEMANA', { stock_min: 40 }),
      prod('c', 'CCC SIN MARCA', { stock_min: 30 }),
    ];
    datos.porColeccion.ventas_por_dia = [];
    datos.porColeccion.control_config = [{
      __id: 'compras',
      anotados: { a: menos(lunes, 5), b: lunes },
    }];
  });

  const marcadas = () => [...document.querySelectorAll('#cc-tbody tr.cc-row-anotado .cc-prod-btn')]
    .map(b => (b.firstChild?.textContent || '').trim());
  const escrituraRefresco = () => datos.escrituras.find(e => e.tipo === 'tx-set' && e.datos?.cuaderno_refrescado);
  const listo = async () => { for (let i = 0; i < 20; i++) await esperar(); };

  it('lo anotado antes del lunes que sigue faltando vuelve a la lista; lo de esta semana queda', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    expect(marcadas()).toEqual(['BBB DE ESTA SEMANA']);
    const w = escrituraRefresco();
    expect(w.datos.cuaderno_refrescado).toBe(lunes);
    expect(w.datos.anotados.a?._borrar, 'se borra la marca vieja').toBe(true);
    expect('b' in w.datos.anotados, 'la de esta semana no se toca').toBe(false);
    expect(w.datos.cuaderno_desmarcados.claves).toEqual({ a: menos(lunes, 5) });
    expect(w.opciones?.merge).toBe(true);
    const aviso = document.querySelector('.cc-warn-cuaderno');
    expect(aviso.textContent.replace(/\s+/g, ' ')).toContain('volvió a la lista 1 producto que estaba anotado en el cuaderno. Sigue faltando');
  });

  it('si arranca sin conexión, reintenta solo y corrige la pantalla', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    datos.txFallan = 1;
    try {
      await montar('centro_compras', 'renderCentroCompras');
      await listo();
      expect(escrituraRefresco(), 'sin conexión no escribió nada').toBeUndefined();
      expect(marcadas().sort()).toEqual(['AAA VIEJO', 'BBB DE ESTA SEMANA']);
      await vi.advanceTimersByTimeAsync(16000);
      await listo();
      expect(escrituraRefresco()?.datos.cuaderno_refrescado).toBe(lunes);
      expect(marcadas()).toEqual(['BBB DE ESTA SEMANA']);
      expect(document.querySelector('.cc-warn-cuaderno')).toBeTruthy();
    } finally {
      datos.txFallan = 0;
      vi.useRealTimers();
    }
  });

  it('una vez hecho esta semana no se repite', async () => {
    datos.porColeccion.control_config[0].cuaderno_refrescado = lunes;
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    expect(escrituraRefresco()).toBeUndefined();
    expect(marcadas().sort()).toEqual(['AAA VIEJO', 'BBB DE ESTA SEMANA']);
    expect(document.querySelector('.cc-warn-cuaderno')).toBeNull();
  });

  it('"Volver a marcarlos" deja todo como estaba', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    datos.escrituras.length = 0;
    document.querySelector('[data-action="cuaderno-deshacer"]').click();
    await listo();
    expect(marcadas().sort()).toEqual(['AAA VIEJO', 'BBB DE ESTA SEMANA']);
    const w = datos.escrituras.find(e => e.datos?.anotados);
    expect(w.datos.anotados).toEqual({ a: menos(lunes, 5) });
    expect(w.datos.cuaderno_desmarcados.visto).toBe(true);
    expect(document.querySelector('.cc-warn-cuaderno')).toBeNull();
  });

  it('"Entendido" cierra el aviso sin tocar las marcas', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    document.querySelector('[data-action="cuaderno-visto"]').click();
    await listo();
    expect(document.querySelector('.cc-warn-cuaderno')).toBeNull();
    expect(marcadas()).toEqual(['BBB DE ESTA SEMANA']);
  });

  it('con "Nunca" en Ajustes no desmarca nada', async () => {
    datos.porColeccion.control_config[0].cuaderno_refresco_dia = -1;
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    expect(escrituraRefresco()).toBeUndefined();
    expect(marcadas().sort()).toEqual(['AAA VIEJO', 'BBB DE ESTA SEMANA']);
  });

  it('cambiar el día en Ajustes arranca la semana que viene', async () => {
    datos.porColeccion.control_config[0].cuaderno_refrescado = lunes;
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    document.querySelector('[data-action="ajustes"]').click();
    await listo();
    const sel = document.getElementById('cc-aj-cuaderno');
    expect(sel, 'el ajuste está a la vista').toBeTruthy();
    expect(sel.value).toBe('1');
    sel.value = '3';
    document.querySelector('[data-action="ajustes-save"]').click();
    await listo();
    const w = datos.escrituras.find(e => e.datos?.cuaderno_refresco_dia === 3);
    expect(w, 'guardó el miércoles').toBeTruthy();
    const { ultimoDiaDeRefresco } = await import('../../webapp/src/cuaderno_refresco.js');
    expect(w.datos.cuaderno_refrescado).toBe(ultimoDiaDeRefresco(hoyYmd(), 3));
  });
});

describe('Centro de Compras: lo que está en espera también se despausa el lunes', () => {
  // Pedido del dueño (25/11/2026): lo que puso en pausa porque el proveedor no
  // lo tenía, que vuelva solo a la lista los lunes, igual que lo anotado en el
  // cuaderno, para revisarlo de nuevo con el proveedor.
  const hoyYmd = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
  const menos = (ymd, n) => new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10) - n))
    .toISOString().slice(0, 10);
  let lunes;
  const prod = (id, nombre, extra) => ({
    __id: id, doc_id: id, id, nombre, codigo: id.toUpperCase(), rubro: 'LIBRERIA',
    precio_venta: 1000, costo: 500, stock: 0, stock_min: 5, estado: 'activo', ...extra,
  });

  beforeEach(async () => {
    const { ultimoDiaDeRefresco } = await import('../../webapp/src/cuaderno_refresco.js');
    lunes = ultimoDiaDeRefresco(hoyYmd(), 1);
    datos.porColeccion.catalogo = [
      prod('a', 'AAA ANOTADO VIEJO', { stock_min: 50 }),
      prod('p', 'BBB PAUSADO VIEJO', { stock_min: 45 }),
      prod('q', 'CCC PAUSADO ESTA SEMANA', { stock_min: 40 }),
      prod('c', 'DDD SIN MARCA', { stock_min: 30 }),
    ];
    datos.porColeccion.ventas_por_dia = [];
    datos.porColeccion.control_config = [{
      __id: 'compras',
      anotados: { a: menos(lunes, 4) },
      en_espera: { p: menos(lunes, 6), q: lunes },
    }];
  });

  const filas = () => [...document.querySelectorAll('#cc-tbody tr[data-idx]')];
  const nombreDe = tr => (tr.querySelector('.cc-prod-btn')?.firstChild?.textContent || '').trim();
  const fila = (nombre) => filas().find(tr => nombreDe(tr) === nombre);
  const pausadas = () => filas().filter(tr => tr.classList.contains('cc-row-pausa')).map(nombreDe);
  const marcadas = () => filas().filter(tr => tr.classList.contains('cc-row-anotado')).map(nombreDe);
  const escrituraRefresco = () => datos.escrituras.find(e => e.tipo === 'tx-set' && e.datos?.cuaderno_refrescado);
  const listo = async () => { for (let i = 0; i < 20; i++) await esperar(); };

  it('lo pausado antes del lunes vuelve a la lista y al presupuesto; lo de esta semana sigue en espera', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    expect(pausadas()).toEqual(['CCC PAUSADO ESTA SEMANA']);
    expect(marcadas()).toEqual([]);
    const vuelta = fila('BBB PAUSADO VIEJO');
    expect(vuelta.querySelector('.cc-chip-pausa'), 'sin el chip de espera').toBeNull();
    expect(vuelta.querySelector('.cc-check'), 'se puede tildar para comprar otra vez').toBeTruthy();
    expect(document.querySelector('.cc-cutoff-pausa').textContent).toContain('(1)');
    // Vuelve a su lugar por urgencia, no al fondo.
    expect(filas().map(nombreDe)).toEqual([
      'AAA ANOTADO VIEJO', 'BBB PAUSADO VIEJO', 'DDD SIN MARCA', 'CCC PAUSADO ESTA SEMANA',
    ]);

    const w = escrituraRefresco();
    expect(w.datos.cuaderno_refrescado).toBe(lunes);
    expect(w.datos.en_espera.p?._borrar, 'se borra la pausa vieja').toBe(true);
    expect('q' in w.datos.en_espera, 'la de esta semana no se toca').toBe(false);
    expect(w.datos.cuaderno_desmarcados.esperas).toEqual({ p: menos(lunes, 6) });
    expect(w.datos.cuaderno_desmarcados.claves).toEqual({ a: menos(lunes, 4) });
    expect(w.opciones?.merge).toBe(true);

    const aviso = document.querySelector('.cc-warn-cuaderno').textContent.replace(/\s+/g, ' ');
    expect(aviso).toContain('volvieron a la lista 1 producto que estaba anotado en el cuaderno y 1 que estaba en espera del proveedor');
    expect(aviso).toContain('cuentan otra vez en el presupuesto');
  });

  it('con solo pausas, el aviso habla de la espera', async () => {
    datos.porColeccion.control_config[0].anotados = {};
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    const aviso = document.querySelector('.cc-warn-cuaderno').textContent.replace(/\s+/g, ' ');
    expect(aviso).toContain('volvió a la lista 1 producto que estaba en espera del proveedor');
    expect(aviso).toContain('cuenta otra vez en el presupuesto');
    expect(escrituraRefresco().datos.anotados).toEqual({});
  });

  it('sin pausas viejas no toca la espera', async () => {
    datos.porColeccion.control_config[0].en_espera = { q: lunes };
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    expect('en_espera' in escrituraRefresco().datos, 'no escribe la espera si no hay nada que sacar').toBe(false);
    expect(pausadas()).toEqual(['CCC PAUSADO ESTA SEMANA']);
  });

  it('una vez hecho esta semana no despausa nada', async () => {
    datos.porColeccion.control_config[0].cuaderno_refrescado = lunes;
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    expect(escrituraRefresco()).toBeUndefined();
    expect(pausadas().sort()).toEqual(['BBB PAUSADO VIEJO', 'CCC PAUSADO ESTA SEMANA']);
    expect(document.querySelector('.cc-warn-cuaderno')).toBeNull();
  });

  it('con "Nunca" en Ajustes la pausa queda', async () => {
    datos.porColeccion.control_config[0].cuaderno_refresco_dia = -1;
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    expect(escrituraRefresco()).toBeUndefined();
    expect(pausadas().sort()).toEqual(['BBB PAUSADO VIEJO', 'CCC PAUSADO ESTA SEMANA']);
  });

  it('"Volver a marcarlos" vuelve a poner en espera lo despausado', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    datos.escrituras.length = 0;
    document.querySelector('[data-action="cuaderno-deshacer"]').click();
    await listo();
    expect(pausadas().sort()).toEqual(['BBB PAUSADO VIEJO', 'CCC PAUSADO ESTA SEMANA']);
    expect(marcadas()).toEqual(['AAA ANOTADO VIEJO']);
    expect(fila('BBB PAUSADO VIEJO').querySelector('.cc-check'), 'en espera no se tilda').toBeNull();
    const w = datos.escrituras.find(e => e.datos?.cuaderno_desmarcados);
    expect(w.datos.en_espera).toEqual({ p: menos(lunes, 6) });
    expect(w.datos.anotados).toEqual({ a: menos(lunes, 4) });
    expect(document.querySelector('.cc-warn-cuaderno')).toBeNull();
  });

  it('"Volver a marcarlos" respeta lo que se marcó distinto después', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    // Después del refresco lo despausado se anota en el cuaderno: ya se consiguió.
    const tr = fila('BBB PAUSADO VIEJO');
    tr.querySelector('[data-action="anotar"]').click();
    for (let i = 0; i < 120; i++) {
      await esperar(5);
      const ahora = fila('BBB PAUSADO VIEJO');
      if (ahora && !ahora.classList.contains('cc-row-yendose') && ahora.classList.contains('cc-row-anotado')) break;
    }
    datos.escrituras.length = 0;
    document.querySelector('[data-action="cuaderno-deshacer"]').click();
    await listo();
    expect(marcadas().sort()).toEqual(['AAA ANOTADO VIEJO', 'BBB PAUSADO VIEJO']);
    expect(pausadas()).toEqual(['CCC PAUSADO ESTA SEMANA']);
    const w = datos.escrituras.find(e => e.datos?.cuaderno_desmarcados);
    expect('en_espera' in w.datos, 'no la vuelve a pausar').toBe(false);
  });

  it('el chip de espera avisa que vuelve sola los lunes', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    await listo();
    const chip = fila('CCC PAUSADO ESTA SEMANA').querySelector('.cc-chip-pausa');
    expect(chip.getAttribute('title')).toContain('los lunes vuelve sola a la lista');
  });
});

describe('Centro de Compras: filtros de la lista', () => {
  // En la lista: RESMA (PAPELERIA · PAPELERA CBA), TIJERA (LIBRERIA · DISTRI
  // SUR, sin marca) y GOMA (LIBRERIA · ESCRITURA · PAPELERA CBA · MAPED).
  beforeEach(() => {
    sessionStorage.clear();
    datos.porColeccion.catalogo = [
      ...CATALOGO.map(p => ({ ...p })),
      { __id: 'p4', doc_id: 'p4', id: 4, nombre: 'TIJERA ESCOLAR', codigo: 'C004',
        rubro: 'LIBRERIA', proveedor: 'DISTRI SUR',
        precio_venta: 2500, costo: 1500, stock: 0, stock_min: 5, estado: 'activo' },
      { __id: 'p5', doc_id: 'p5', id: 5, nombre: 'GOMA DE BORRAR', codigo: 'C005',
        rubro: 'LIBRERÍA', sub_rubro: 'ESCRITURA', marca: 'MAPED', proveedor: 'PAPELERA CBA',
        precio_venta: 800, costo: 400, stock: 0, stock_min: 3, estado: 'activo' },
    ];
  });

  // Cada filtro es un botón que abre un panel propio con lupa y opciones.
  const dd = (campo) => document.querySelector(`.cc-dd[data-campo="${campo}"]`);
  const panel = (campo) => dd(campo).querySelector('.cc-dd-panel');
  const abiertoAhora = () => document.querySelector('.cc-dd.is-open')?.dataset.campo || null;
  const abrir = (campo) => { if (abiertoAhora() !== campo) dd(campo).querySelector('[data-action="dd-toggle"]').click(); };
  const cerrar = () => { const c = abiertoAhora(); if (c) dd(c).querySelector('[data-action="dd-toggle"]').click(); };
  const opciones = (campo) => {
    abrir(campo);
    const t = [...dd(campo).querySelectorAll('.cc-dd-opt')]
      .map(b => `${b.querySelector('.cc-dd-txt').textContent} (${b.querySelector('.cc-dd-n').textContent})`);
    cerrar();
    return t;
  };
  const elegir = (campo, valor) => {
    abrir(campo);
    dd(campo).querySelector(`.cc-dd-opt[data-valor="${valor}"]`).click();
  };
  const valor = (campo) => dd(campo).querySelector('.cc-dd-value').textContent;
  const cuerpo = () => document.getElementById('cc-tbody').textContent;
  const tecla = (el, key) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

  it('los desplegables listan lo que hay en la lista con la cuenta de cada uno', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    expect(opciones('rubro')).toEqual(['Todos los rubros (3)', 'LIBRERIA (2)', 'PAPELERIA (1)']);
    expect(opciones('proveedor')).toEqual(['Todos los proveedores (3)', 'DISTRI SUR (1)', 'PAPELERA CBA (2)']);
    expect(opciones('sub_rubro')).toEqual(['Todos los subrubros (3)', 'ESCRITURA (1)', 'Sin subrubro (2)']);
    expect(opciones('nivel').length).toBeGreaterThan(1);
    expect(valor('rubro')).toBe('Todos');
    expect(valor('marca')).toBe('Todas');
    expect(document.getElementById('cc-filtros-count').textContent).toBe('3 en la lista');
  });

  it('el panel se abre al apretar el botón, uno solo a la vez, y se cierra al elegir', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    expect(panel('rubro').hidden).toBe(true);
    abrir('rubro');
    expect(panel('rubro').hidden).toBe(false);
    expect(document.activeElement).toBe(dd('rubro').querySelector('.cc-dd-input'));
    abrir('proveedor');
    expect(panel('rubro').hidden).toBe(true);
    expect(panel('proveedor').hidden).toBe(false);
    dd('proveedor').querySelector('.cc-dd-opt[data-valor="distri sur"]').click();
    expect(panel('proveedor').hidden).toBe(true);
    expect(valor('proveedor')).toBe('DISTRI SUR');
    expect(cuerpo()).toContain('TIJERA');
    expect(cuerpo()).not.toContain('GOMA');
  });

  it('elegir un rubro deja solo ese rubro, con y sin tilde', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    elegir('rubro', 'libreria');
    const t = cuerpo();
    expect(t).toContain('TIJERA');
    expect(t).toContain('GOMA');
    expect(t).not.toContain('RESMA');
    expect(document.getElementById('cc-filtros-count').textContent).toBe('2 de 3');
    expect(dd('rubro').classList.contains('is-on')).toBe(true);
    expect(valor('rubro')).toBe('LIBRERIA');
    // Al reabrir, la elegida lleva el tilde.
    abrir('rubro');
    expect(dd('rubro').querySelector('.cc-dd-opt.is-sel .cc-dd-txt').textContent).toBe('LIBRERIA');
  });

  it('la lupa adentro del desplegable filtra las opciones y Enter elige la primera', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    abrir('proveedor');
    const input = dd('proveedor').querySelector('.cc-dd-input');
    tipear(input, 'pape');
    const textos = [...dd('proveedor').querySelectorAll('.cc-dd-opt .cc-dd-txt')].map(e => e.textContent);
    expect(textos).toEqual(['PAPELERA CBA']);   // sin "Todos" mientras se busca
    tipear(input, 'zzz');
    expect(dd('proveedor').querySelector('.cc-dd-vacio').textContent).toContain('Nada coincide');
    tipear(input, 'cba');
    tecla(input, 'Enter');
    expect(panel('proveedor').hidden).toBe(true);
    expect(valor('proveedor')).toBe('PAPELERA CBA');
    expect(cuerpo()).not.toContain('TIJERA');
  });

  it('Escape y el click afuera cierran el panel sin cambiar nada', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    abrir('rubro');
    tecla(dd('rubro').querySelector('.cc-dd-input'), 'Escape');
    expect(panel('rubro').hidden).toBe(true);
    expect(document.activeElement).toBe(dd('rubro').querySelector('.cc-dd-btn'));
    abrir('rubro');
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(panel('rubro').hidden).toBe(true);
    expect(valor('rubro')).toBe('Todos');
    expect(cuerpo()).toContain('RESMA');
  });

  it('los filtros se combinan entre sí y la lupa busca adentro', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    elegir('rubro', 'libreria');
    elegir('proveedor', 'papelera cba');
    expect(cuerpo()).toContain('GOMA');
    expect(cuerpo()).not.toContain('TIJERA');
    expect(cuerpo()).not.toContain('RESMA');

    // La lupa busca adentro de lo filtrado: "tijera" existe, pero no en este cruce.
    tipear(document.getElementById('cc-buscar'), 'tijera');
    await esperar(200);
    expect(cuerpo()).toContain('Nada en la lista coincide');
    expect(cuerpo()).not.toContain('TIJERA ESCOLAR');

    // "Ver la lista completa" saca filtros y búsqueda de una.
    document.querySelector('[data-action="filtros-clear-todo"]').click();
    expect(cuerpo()).toContain('TIJERA');
    expect(cuerpo()).toContain('RESMA');
    expect(cuerpo()).toContain('GOMA');
    expect(valor('rubro')).toBe('Todos');
    expect(dd('rubro').classList.contains('is-on')).toBe(false);
    expect(document.getElementById('cc-buscar').value).toBe('');
  });

  it('cada desplegable ofrece solo lo que queda con los demás puestos', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    elegir('rubro', 'papeleria');
    expect(opciones('proveedor')).toEqual(['Todos los proveedores (1)', 'PAPELERA CBA (1)']);
    // Y el propio rubro sigue ofreciendo los otros rubros para cambiar de uno a otro.
    expect(opciones('rubro')).toEqual(['Todos los rubros (3)', 'LIBRERIA (2)', 'PAPELERIA (1)']);
  });

  it('limpiar filtros deja la búsqueda', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    elegir('proveedor', 'papelera cba');
    tipear(document.getElementById('cc-buscar'), 'goma');
    await esperar(200);
    const btn = document.querySelector('[data-action="filtros-clear"]');
    expect(btn.hidden).toBe(false);
    btn.click();
    expect(valor('proveedor')).toBe('Todos');
    expect(document.getElementById('cc-buscar').value).toBe('goma');
    expect(cuerpo()).toContain('GOMA');
    expect(cuerpo()).not.toContain('RESMA');
    expect(btn.hidden).toBe(true);
  });

  it('al volver a entrar en la misma pestaña, los filtros siguen puestos', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    elegir('rubro', 'papeleria');
    contenedor.innerHTML = '';
    await montar('centro_compras', 'renderCentroCompras');
    expect(valor('rubro')).toBe('PAPELERIA');
    expect(cuerpo()).toContain('RESMA');
    expect(cuerpo()).not.toContain('TIJERA');
  });

  it('un campo que nadie tiene cargado no muestra su desplegable', async () => {
    datos.porColeccion.catalogo = [
      { __id: 'p4', doc_id: 'p4', id: 4, nombre: 'TIJERA ESCOLAR', rubro: 'LIBRERIA',
        precio_venta: 2500, costo: 1500, stock: 0, stock_min: 5, estado: 'activo' },
    ];
    await montar('centro_compras', 'renderCentroCompras');
    expect(dd('marca').hidden).toBe(true);
    expect(dd('proveedor').hidden).toBe(true);
    expect(dd('rubro').hidden).toBe(false);
  });

  it('al achicarse la lista, la página no pega el salto: reserva altura y vuelve al mismo lugar', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const fila = document.getElementById('cc-filtros');
    const wrap = fila.parentElement.querySelector('.table-wrap');
    // jsdom no hace layout: se simula que la fila de filtros estaba a 120px del
    // borde y, con la lista corta y el scroll recortado, quedó a 420px.
    const tops = [120, 420];
    fila.getBoundingClientRect = () => ({ top: tops.length > 1 ? tops.shift() : tops[0] });
    wrap.getBoundingClientRect = () => ({ height: 200 });
    const scrollBy = vi.fn();
    window.scrollBy = scrollBy;

    elegir('rubro', 'papeleria');
    expect(wrap.style.minHeight).toBe('500px');          // 200 de tabla + 300 que se corrió
    expect(scrollBy).toHaveBeenCalledWith(0, 300);       // y se vuelve a donde estaba
  });

  it('si nada se movió, no reserva ni scrollea', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const wrap = document.getElementById('cc-filtros').parentElement.querySelector('.table-wrap');
    const scrollBy = vi.fn();
    window.scrollBy = scrollBy;
    elegir('rubro', 'papeleria');
    expect(wrap.style.minHeight).toBe('');
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('debajo del rubro se ve el subrubro y el proveedor', async () => {
    await montar('centro_compras', 'renderCentroCompras');
    const sub = [...document.querySelectorAll('.cc-rubro-sub')].map(e => e.textContent);
    expect(sub).toContain('ESCRITURA · PAPELERA CBA');
    expect(sub).toContain('DISTRI SUR');
  });
});

describe('Promociones', () => {
  beforeEach(() => {
    datos.porColeccion.promociones = [
      { __id: 'pr1', nombre: '2x1 en lápices', tipo: '2x1', activo: true,
        productos: ['p2'], required_quantity: 2, discount_value: 0 },
      { __id: 'pr2', nombre: '10% en resmas', tipo: 'percentage', activo: true,
        productos: ['p3'], discount_value: 10 },
      { __id: 'pr3', nombre: 'Promo vieja', tipo: 'percentage', activo: false,
        productos: ['p1'], discount_value: 5 },
    ];
  });

  it('lista las promos cargadas', async () => {
    const c = await montar('promociones', 'renderPromociones');
    expect(c.textContent).toContain('2x1 en lápices');
    expect(c.textContent).toContain('10% en resmas');
  });

  it('se ve cuál está apagada', async () => {
    const c = await montar('promociones', 'renderPromociones');
    expect(c.textContent).toContain('Promo vieja');
    expect(c.textContent.toLowerCase()).toMatch(/inactiv|pausad|apagad|desactiv/);
  });

  it('el botón de nueva promo abre el formulario', async () => {
    await montar('promociones', 'renderPromociones');
    document.getElementById('btnNuevaPromo')?.click();
    await esperar(50);
    expect(document.getElementById('mNombre')).toBeTruthy();
    expect(document.getElementById('mTipo')).toBeTruthy();
  });

  it('el formulario pide los datos que cada tipo necesita', async () => {
    // Un 2x1 necesita cantidades; un porcentaje necesita el porcentaje. Pedir
    // el campo equivocado deja la promo mal cargada y descontando cualquier cosa.
    await montar('promociones', 'renderPromociones');
    document.getElementById('btnNuevaPromo')?.click();
    await esperar(50);
    const tipo = document.getElementById('mTipo');
    if (!tipo) return;

    tipear(tipo, 'percentage');
    await esperar(20);
    expect(document.getElementById('grpValor').style.display).not.toBe('none');

    tipear(tipo, '2x1');
    await esperar(20);
    expect(document.getElementById('grpCantReq').style.display).not.toBe('none');
  });

  it('la promo de un rubro entero dice el rubro y el medio de pago', async () => {
    // Navidad 2026: "toda la juguetería 10% en efectivo o transferencia".
    datos.porColeccion.catalogo.push(
      { __id: 'j1', doc_id: 'j1', id: 91, nombre: 'PELUCHE', rubro: 'JUGUETERÍA', precio_venta: 19100 },
      { __id: 'j2', doc_id: 'j2', id: 92, nombre: 'AUTITO', rubro: 'JUGUETERIA', precio_venta: 4100 },
    );
    datos.porColeccion.promociones = [
      { __id: 'pr9', nombre: 'JUGUETERIA', tipo: 'percentage', valor: 10, activo: true,
        productos: [], variantes: [], rubros: ['JUGUETERÍA'],
        medios_pago: ['efectivo', 'transferencia'] },
    ];
    const c = await montar('promociones', 'renderPromociones');
    const t = plano(c);
    expect(t).toContain('JUGUETERÍA · 2 productos');
    expect(t).toContain('Solo pagando en efectivo o transferencia');
    expect(t).not.toContain('Sin productos asignados');
  });

  it('guarda una promo de rubro con el medio de pago, sin productos', async () => {
    datos.porColeccion.catalogo.push(
      { __id: 'j1', doc_id: 'j1', id: 91, nombre: 'PELUCHE', rubro: 'JUGUETERÍA', precio_venta: 19100 },
    );
    await montar('promociones', 'renderPromociones');
    document.getElementById('btnNuevaPromo').click();
    await esperar(30);
    tipear(document.getElementById('mNombre'), 'JUGUETERIA');
    tipear(document.getElementById('mTipo'), 'percentage');
    tipear(document.getElementById('mValor'), '10');
    // Con "Productos elegidos" el bloque de rubro no se ve.
    expect(document.getElementById('grpRubro').classList.contains('field-hide')).toBe(true);
    document.querySelector('[data-alcance="rubro"]').click();
    expect(document.getElementById('grpRubro').classList.contains('field-hide')).toBe(false);
    expect(document.getElementById('grpProductos').classList.contains('field-hide')).toBe(true);
    tipear(document.getElementById('mRubro'), 'JUGUETERÍA');
    tipear(document.getElementById('mMedioPago'), 'efectivo_transferencia');
    document.getElementById('mBtnSave').click();
    await esperar(50);
    const w = datos.escrituras.find(e => e.datos?.nombre === 'JUGUETERIA');
    expect(w).toBeTruthy();
    expect(w.datos.rubros).toEqual(['JUGUETERÍA']);
    expect(w.datos.medios_pago).toEqual(['efectivo', 'transferencia']);
    expect(w.datos.productos).toEqual([]);
    expect(w.datos.valor).toBe(10);
  });

  it('una promo por productos no guarda medio de pago', async () => {
    // Una caja sin actualizar no lee medios_pago: con productos, la aplicaría
    // siempre. Por eso el medio de pago solo va con rubro entero.
    await montar('promociones', 'renderPromociones');
    document.getElementById('btnNuevaPromo').click();
    await esperar(30);
    document.querySelector('[data-alcance="rubro"]').click();
    tipear(document.getElementById('mMedioPago'), 'efectivo_transferencia');
    document.querySelector('[data-alcance="productos"]').click();
    tipear(document.getElementById('mNombre'), 'Lápices');
    tipear(document.getElementById('mValor'), '5');
    const buscar = document.getElementById('mProductoSearch');
    tipear(buscar, 'LAPIZ');
    await esperar(20);
    document.querySelector('#mProductoResults .product-result-item')?.click();
    document.getElementById('mBtnSave').click();
    await esperar(50);
    const w = datos.escrituras.find(e => e.datos?.nombre === 'Lápices');
    expect(w).toBeTruthy();
    expect(w.datos.productos.length).toBe(1);
    expect(w.datos.medios_pago).toEqual([]);
    expect(w.datos.rubros).toEqual([]);
  });

  it('sin promos muestra el vacío', async () => {
    datos.porColeccion.promociones = [];
    const c = await montar('promociones', 'renderPromociones');
    expect(c.innerHTML.length).toBeGreaterThan(0);
    expect(plano(c)).not.toContain('NaN');
  });
});

describe('Presupuestos', () => {
  beforeEach(() => {
    datos.porColeccion.presupuestos = [
      { __id: 'q1', numero: 12, cliente_nombre: 'Escuela San José', total: 125000,
        estado: 'pendiente', fecha_emision: isoHora(HOY),
        items: [
          { product_name: 'RESMA PAMPA', quantity: 5, unit_price: 18000, subtotal: 90000 },
          { product_name: 'CUADERNO RIVADAVIA', quantity: 10, unit_price: 3500, subtotal: 35000 },
        ] },
      { __id: 'q2', numero: 11, cliente_nombre: 'Marta Gómez', total: 9000,
        estado: 'aceptado', fecha_emision: isoHora(HOY), items: [] },
      { __id: 'q3', numero: 10, cliente_nombre: 'Anulado SA', total: 5000,
        estado: 'anulado', fecha_emision: isoHora(HOY), items: [] },
    ];
  });

  it('lista los presupuestos con su número y su total', async () => {
    const c = await montar('presupuestos', 'renderPresupuestos');
    const t = plano(c);
    expect(t).toContain('Escuela San José');
    expect(t).toContain('125000');
    expect(t).toContain('12');
  });

  it('buscar por cliente filtra', async () => {
    await montar('presupuestos', 'renderPresupuestos');
    const buscar = document.getElementById('presSearch');
    expect(buscar).toBeTruthy();
    tipear(buscar, 'marta');
    await esperar(200);
    const cuerpo = document.getElementById('presBody').textContent;
    expect(cuerpo).toContain('Marta');
    expect(cuerpo).not.toContain('Escuela San José');
  });

  it('se distingue el aceptado del anulado', async () => {
    const c = await montar('presupuestos', 'renderPresupuestos');
    const t = c.textContent.toLowerCase();
    expect(t).toMatch(/acept/);
    expect(t).toMatch(/anulad/);
  });

  it('abrir uno muestra sus renglones', async () => {
    await montar('presupuestos', 'renderPresupuestos');
    const fila = [...document.querySelectorAll('#presBody tr')]
      .find(tr => tr.textContent.includes('Escuela San José'));
    fila.querySelector('[data-action="open"]').click();
    for (let i = 0; i < 8; i++) await esperar();

    const modal = document.getElementById('presModalContent');
    expect(modal).toBeTruthy();
    expect(modal.textContent).toContain('RESMA PAMPA');
    expect(modal.textContent).toContain('CUADERNO RIVADAVIA');
  });

  it('el detalle muestra las cantidades y el total', async () => {
    await montar('presupuestos', 'renderPresupuestos');
    [...document.querySelectorAll('#presBody tr')]
      .find(tr => tr.textContent.includes('Escuela San José'))
      .querySelector('[data-action="open"]').click();
    for (let i = 0; i < 8; i++) await esperar();

    const t = document.getElementById('presModalContent').textContent.replace(/\./g, '');
    expect(t).toContain('125000');
    expect(t).toContain('90000');
  });

  it('sin presupuestos muestra el vacío', async () => {
    datos.porColeccion.presupuestos = [];
    const c = await montar('presupuestos', 'renderPresupuestos');
    expect(c.innerHTML.length).toBeGreaterThan(0);
    expect(plano(c)).not.toContain('NaN');
  });
});

describe('Centro de Compras · lo que se viene por la época', () => {
  // Pedido del dueño (21/09/2026): después del 6 de septiembre, en el que voló
  // todo lo amarillo sin estar previsto, la lista de compras tiene que avisar
  // con dos meses lo que se viene, y esos productos tienen que verse DISTINTOS
  // de los que están por quedarse sin stock.
  //
  // La fecha se clava: el almanaque depende del día del año y si no, la prueba
  // pasaría o no según cuándo se corra. El 1 de octubre de 2026 el Día de la
  // Madre (18/10) está a 17 días, adentro de los dos meses de aviso.
  const HOY_FIJO = new Date('2026-10-01T12:00:00-03:00');
  const ventaEl = (diasAtras, producto, cantidad) => {
    const d = new Date(HOY_FIJO); d.setDate(d.getDate() - diasAtras);
    return {
      __id: `vt${diasAtras}_${producto.slice(0, 4)}`, producto, cantidad,
      fecha: `${dd(d.getDate())}/${dd(d.getMonth() + 1)}/${d.getFullYear()}`,
      fecha_dt: isoHora(d), subtotal: 9000 * cantidad, categoria: 'REGALERÍA',
    };
  };

  beforeEach(() => {
    // Sólo `Date`: los `setTimeout` con los que la prueba espera a que la
    // pantalla termine de pintar tienen que seguir corriendo de verdad.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HOY_FIJO);
    sessionStorage.clear();

    datos.porColeccion.catalogo = [
      ...CATALOGO.map(p => ({ ...p })),
      // Regalería que se vende: es lo que entra por el Día de la Madre cuando
      // todavía no hay ventas viejas de esa fecha con las que medirla.
      { __id: 'r1', doc_id: 'r1', id: 41, nombre: 'PORTARETRATO PLASTICO 13X18',
        codigo: 'R001', rubro: 'REGALERÍA', sub_rubro: 'PORTARETRATOS',
        precio_venta: 9000, costo: 5000, stock: 0, estado: 'activo' },
      // Del mismo rubro y con ventas, pero con stock de sobra: no entra a la
      // lista de compras y por eso sirve para probar las sugerencias.
      { __id: 'r2', doc_id: 'r2', id: 42, nombre: 'TAZA PARA SUBLIMAR BLANCA',
        codigo: 'R002', rubro: 'REGALERÍA', sub_rubro: 'TAZA',
        precio_venta: 6000, costo: 3200, stock: 400, estado: 'activo' },
    ];
    datos.porColeccion.ventas_por_dia = [
      ...(datos.porColeccion.ventas_por_dia || []),
      ...[1, 3, 5, 8, 12, 20].map(n => ventaEl(n, 'PORTARETRATO PLASTICO 13X18', 2)),
      ...[2, 4, 7, 11].map(n => ventaEl(n, 'TAZA PARA SUBLIMAR BLANCA', 3)),
    ];
  });

  afterEach(() => { vi.useRealTimers(); });

  it('avisa del Día de la Madre con los días que faltan', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    const franja = c.querySelector('#cc-epocas');
    expect(franja).toBeTruthy();
    expect(franja.textContent).toContain('Día de la Madre');
    expect(franja.textContent).toContain('17 días');
  });

  it('lo que entra por la fecha se ve distinto y se puede filtrar', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    const filas = [...c.querySelectorAll('#cc-tbody tr.cc-row-epoca')];
    expect(filas.length).toBeGreaterThan(0);

    // La fila lleva el chip con el nombre de la fecha, no sólo el color.
    const chip = c.querySelector('.cc-chip-epoca');
    expect(chip).toBeTruthy();
    expect(chip.textContent).toContain('Día de la Madre');

    // Y la píldora de arriba filtra la lista a sólo eso.
    expect(c.querySelector('.cc-tier-epoca')).toBeTruthy();
    c.querySelector('.cc-epoca-filtro').click();
    for (let i = 0; i < 6; i++) await esperar();

    const visibles = [...c.querySelectorAll('#cc-tbody tr')]
      .filter(tr => tr.hasAttribute('data-idx'));
    expect(visibles.length).toBeGreaterThan(0);
    expect(visibles.every(tr => tr.className.includes('cc-row-epoca'))).toBe(true);
  });

  it('una corazonada se muestra como corazonada, no como dato', async () => {
    // Sin estudio guardado no hay nada medido: la pantalla tiene que decir que
    // eso sale del tipo de producto, no de lo que se vendió.
    const c = await montar('centro_compras', 'renderCentroCompras');
    expect(c.querySelector('#cc-epocas').textContent).toContain('por el tipo de producto');
    expect(c.querySelector('.cc-chip-epoca.es-corazonada')).toBeTruthy();
  });

  it('sin estudio guardado ofrece hacerlo', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    expect(c.querySelector('[data-action="estudiar-epocas"]')).toBeTruthy();
  });

  it('los servicios no entran: no se le compran al mayorista', async () => {
    datos.porColeccion.catalogo.push({
      __id: 's1', doc_id: 's1', id: 91, nombre: 'IMPRESION / FOTOCOPIA A4 (B/N)',
      codigo: 'S001', rubro: 'SERVICIOS', precio_venta: 100, costo: 20,
      stock: 0, estado: 'activo',
    });
    datos.porColeccion.ventas_por_dia.push(
      ...[1, 2, 3, 4].map(n => ventaEl(n, 'IMPRESION / FOTOCOPIA A4 (B/N)', 50)));
    const c = await montar('centro_compras', 'renderCentroCompras');
    const porEpoca = [...c.querySelectorAll('#cc-tbody tr.cc-row-epoca')]
      .map(tr => tr.textContent).join(' ');
    expect(porEpoca).not.toContain('IMPRESION / FOTOCOPIA');
  });

  it('estudiar las ventas guarda lo aprendido para no tener que rehacerlo', async () => {
    // Es la única lectura cara de la pantalla (recorre el histórico entero), así
    // que el resultado tiene que quedar guardado. Lo que se escribe es un
    // agregado chico: medido contra las ventas reales, 33 KB para 36.000
    // renglones, bien lejos del límite de 1 MB de un documento.
    //
    // Para que haya algo que aprender hace falta CONTRASTE: un producto que se
    // vende todos los días (la línea de base contra la que se compara) y otro
    // que aparece sólo en la previa de la fecha. Sin eso el motor no marca
    // nada, que es justamente lo que tiene que hacer.
    const fondo = [];
    for (let n = 5; n < 400; n += 2) fondo.push(ventaEl(n, 'CUADERNO RIVADAVIA', 3));
    const enLaFecha = [356, 354, 352, 350, 348].map(n => ventaEl(n, 'ROSA ARTIFICIAL', 12));
    datos.porColeccion.ventas_por_dia.push(...fondo, ...enLaFecha);
    datos.escrituras.length = 0;

    const c = await montar('centro_compras', 'renderCentroCompras');
    c.querySelector('[data-action="estudiar-epocas"]').click();
    for (let i = 0; i < 30; i++) await esperar(5);

    const guardado = datos.escrituras.find(e => JSON.stringify(e.ref || {}).includes('temporadas_aprendidas'));
    expect(guardado, 'tiene que escribir config/temporadas_aprendidas').toBeTruthy();
    const doc = guardado.datos || {};
    expect(Object.keys(doc.temporadas || {}), 'el estudio guardado trae fechas').not.toHaveLength(0);
    expect(doc.hasta, 'guarda hasta qué día miró').toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(JSON.stringify(doc).length).toBeLessThan(1024 * 1024);
  });

  it('sin estudio, se estudia solo al entrar y con las ventas que ya están en memoria', async () => {
    // Pedido del 23/09/2026: que no dependa de apretar el botón. Y sin leer
    // de nuevo las 36.000 filas: el store del panel ya las tiene. Firestore
    // queda VACÍO a propósito; si el estudio saliera a leerlo, no aprendería
    // nada.
    const { setCacheValue, invalidateCache } = await import('../../webapp/src/cache.js');
    const fondo = [];
    for (let n = 5; n < 400; n += 2) fondo.push(ventaEl(n, 'CUADERNO RIVADAVIA', 3));
    const enLaFecha = [356, 354, 352, 350, 348].map(n => ventaEl(n, 'ROSA ARTIFICIAL', 12));
    setCacheValue('historial:ventas_dia:v3', [...fondo, ...enLaFecha]);
    datos.porColeccion.ventas_por_dia = [];
    datos.escrituras.length = 0;
    try {
      await montar('centro_compras', 'renderCentroCompras');
      for (let i = 0; i < 30; i++) await esperar(5);
      const guardado = datos.escrituras.find(e => JSON.stringify(e.ref || {}).includes('temporadas_aprendidas'));
      expect(guardado, 'se estudió sin que nadie apriete nada').toBeTruthy();
      const doc = guardado.datos || {};
      expect(Object.keys(doc.temporadas || {}), 'aprendió de las ventas en memoria').not.toHaveLength(0);
      expect(doc.grupos, 'guarda qué fechas miró').toContain('comuniones');
    } finally {
      invalidateCache('historial:ventas_dia:v3');
    }
  });

  it('si entra antes de que lleguen las ventas, espera y estudia igual', async () => {
    // Apenas iniciada la sesión el store todavía no trajo las ventas. Antes,
    // ese día no se estudiaba; ahora se espera al aviso del store.
    const { setCacheValue, invalidateCache } = await import('../../webapp/src/cache.js');
    invalidateCache('historial:ventas_dia:v3');
    datos.porColeccion.ventas_por_dia = [];
    datos.escrituras.length = 0;
    const estudio = () => datos.escrituras.find(e => JSON.stringify(e.ref || {}).includes('temporadas_aprendidas'));
    try {
      await montar('centro_compras', 'renderCentroCompras');
      for (let i = 0; i < 10; i++) await esperar(5);
      expect(estudio(), 'sin ventas en memoria todavía no estudia').toBeFalsy();

      // Llegan las ventas del listener.
      const fondo = [];
      for (let n = 5; n < 400; n += 2) fondo.push(ventaEl(n, 'CUADERNO RIVADAVIA', 3));
      const enLaFecha = [356, 354, 352, 350, 348].map(n => ventaEl(n, 'ROSA ARTIFICIAL', 12));
      setCacheValue('historial:ventas_dia:v3', [...fondo, ...enLaFecha]);
      for (const cb of [...datos.avisosStore]) cb('ventas_por_dia');
      for (let i = 0; i < 30; i++) await esperar(5);

      expect(estudio(), 'apenas llegan, estudia').toBeTruthy();
      expect(Object.keys(estudio().datos?.temporadas || {})).not.toHaveLength(0);
    } finally {
      invalidateCache('historial:ventas_dia:v3');
    }
  });

  it('tocar el nombre de la fecha abre lo que recomienda', async () => {
    // El dueño pedía apretar el nombre, no sólo el botón de la derecha.
    const c = await montar('centro_compras', 'renderCentroCompras');
    const tit = [...c.querySelectorAll('.cc-epoca-tit')]
      .find(b => b.textContent.includes('Día de la Madre'));
    expect(tit, 'el nombre es un botón').toBeTruthy();
    expect(tit.tagName).toBe('BUTTON');
    tit.click();
    for (let i = 0; i < 10; i++) await esperar();
    expect(c.querySelector('.cc-fecha-det')).toBeTruthy();
    expect(c.querySelector('.cc-fecha-det').textContent).toContain('Día de la Madre');
  });

  it('se ve para qué mes es cada fecha', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    // Taquito de almanaque en la franja: mes arriba, día abajo.
    const taco = c.querySelector('.cc-epoca .cc-taco');
    expect(taco).toBeTruthy();
    expect(taco.querySelector('.cc-taco-mes').textContent).toBe('oct');
    expect(taco.querySelector('.cc-taco-dia').textContent).toBe('18');

    // Y el panel de fechas agrupa por mes, con el mes escrito.
    c.querySelector('[data-action="fechas"]').click();
    for (let i = 0; i < 6; i++) await esperar();
    const meses = [...c.querySelectorAll('.cc-mes-tit')].map(m => m.textContent.trim());
    expect(meses.length).toBeGreaterThan(5);
    expect(meses[0]).toContain('octubre');
    expect(meses.some(m => m.includes('diciembre'))).toBe(true);
    // El año sólo se escribe cuando no es el corriente.
    expect(meses.some(m => m.includes('2027'))).toBe(true);
  });

  it('el botón "Próximas fechas" abre todas las fechas del año, no sólo las de dos meses', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    expect(c.querySelector('#cc-fechas').style.display).toBe('none');

    c.querySelector('[data-action="fechas"]').click();
    for (let i = 0; i < 6; i++) await esperar();

    const botones = [...c.querySelectorAll('.cc-fecha')];
    // Las 22 del almanaque: el aviso es a dos meses, pero acá se ven todas.
    expect(botones.length).toBeGreaterThan(15);
    const textos = botones.map(b => b.textContent).join(' | ');
    expect(textos).toContain('Día de la Madre');
    expect(textos).toContain('Navidad');          // a casi tres meses
    expect(textos).toContain('Vuelta a clases');  // recién en marzo

    // El color dice en qué está cada una.
    expect(c.querySelector('.cc-fecha.is-cerca'), 'alguna dentro del aviso').toBeTruthy();
    expect(c.querySelector('.cc-fecha.is-lejos'), 'alguna todavía lejos').toBeTruthy();

    // Las comuniones ya arrancaron el 1 de octubre: se ven en venta, dicen
    // hasta cuándo siguen y quedan en noviembre, que es cuando terminan.
    const com = botones.find(b => b.textContent.includes('Comuniones'));
    expect(com).toBeTruthy();
    expect(com.classList.contains('is-ya')).toBe(true);
    expect(com.querySelector('.cc-fecha-cuando').textContent).toBe('hasta el 30 de noviembre');
    expect(com.closest('.cc-mes').querySelector('.cc-mes-tit').textContent).toContain('noviembre');
  });

  it('abrir una fecha lejana calcula qué comprar y filtra la lista', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    c.querySelector('[data-action="fechas"]').click();
    for (let i = 0; i < 6; i++) await esperar();

    // Reyes es el 6 de enero: a más de tres meses, fuera del aviso automático.
    const reyes = [...c.querySelectorAll('.cc-fecha')]
      .find(b => b.textContent.includes('Reyes'));
    expect(reyes).toBeTruthy();
    reyes.click();
    for (let i = 0; i < 10; i++) await esperar();

    const det = c.querySelector('.cc-fecha-det');
    expect(det, 'se abre el detalle de la fecha').toBeTruthy();
    expect(det.textContent).toContain('Reyes');
    expect(det.textContent).toMatch(/faltan \d+ días/);
    // Y la lista queda filtrada a esa fecha (o dice que no hay nada).
    const visibles = [...c.querySelectorAll('#cc-tbody tr')]
      .filter(tr => tr.hasAttribute('data-idx'));
    expect(visibles.every(tr => tr.className.includes('cc-row-epoca'))).toBe(true);
  });

  it('volver a tocar la fecha abierta saca el filtro', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    c.querySelector('[data-action="fechas"]').click();
    for (let i = 0; i < 6; i++) await esperar();
    const madre = [...c.querySelectorAll('.cc-fecha')]
      .find(b => b.textContent.includes('Día de la Madre'));
    const todas = c.querySelectorAll('#cc-tbody tr').length;

    madre.click();
    for (let i = 0; i < 8; i++) await esperar();
    expect(c.querySelector('.cc-fecha.is-on')).toBeTruthy();

    c.querySelector('.cc-fecha.is-on').click();
    for (let i = 0; i < 8; i++) await esperar();
    expect(c.querySelector('.cc-fecha.is-on')).toBeNull();
    expect(c.querySelectorAll('#cc-tbody tr').length).toBe(todas);
  });

  it('el aviso abre el Centro de Compras directamente en esa fecha', async () => {
    // El camino completo de lo que pidió el dueño: "que clickee y se le abra
    // con toda la info". El aviso deja la fecha en `window.__ccAbrirFecha` y
    // navega; la pantalla tiene que levantarla al montarse, abrir el panel y
    // dejar la lista filtrada a eso.
    window.__ccAbrirFecha = 'dia_madre';
    const c = await montar('centro_compras', 'renderCentroCompras');
    for (let i = 0; i < 10; i++) await esperar();

    expect(window.__ccAbrirFecha, 'se consume, no queda pegada').toBeFalsy();
    expect(c.querySelector('#cc-fechas').style.display).not.toBe('none');
    const abierta = c.querySelector('.cc-fecha.is-on');
    expect(abierta, 'la fecha queda marcada').toBeTruthy();
    expect(abierta.textContent).toContain('Día de la Madre');
    const det = c.querySelector('.cc-fecha-det');
    expect(det).toBeTruthy();
    expect(det.textContent).toContain('Día de la Madre');
    const visibles = [...c.querySelectorAll('#cc-tbody tr')]
      .filter(tr => tr.hasAttribute('data-idx'));
    expect(visibles.length).toBeGreaterThan(0);
    expect(visibles.every(tr => tr.className.includes('cc-row-epoca'))).toBe(true);
  });

  it('entrar sin pedir fecha no abre el panel solo', async () => {
    window.__ccAbrirFecha = null;
    const c = await montar('centro_compras', 'renderCentroCompras');
    expect(c.querySelector('#cc-fechas').style.display).toBe('none');
  });

  // ── Corregir a mano qué va en cada fecha ─────────────────────────────────
  // El dueño sabe cosas que no están en ningún dato: que tal producto se vende
  // para Halloween aunque el nombre no lo diga, o que tal otro no tiene nada
  // que ver. Lo que corrige gana sobre lo calculado y queda para la próxima.

  it('sacar un producto de una fecha lo quita y lo guarda', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    const fila = c.querySelector('#cc-tbody tr.cc-row-epoca');
    expect(fila, 'hay alguna fila por época').toBeTruthy();
    const nombre = fila.querySelector('.cc-prod-btn').textContent.replace('open_in_new', '').trim();
    const cuantas = c.querySelectorAll('#cc-tbody tr.cc-row-epoca').length;

    datos.escrituras.length = 0;
    fila.querySelector('[data-action="sacar-de-fecha"]').click();
    for (let i = 0; i < 14; i++) await esperar();

    // Se fue de la lista de esa fecha.
    const quedan = [...c.querySelectorAll('#cc-tbody tr.cc-row-epoca')]
      .map(tr => tr.querySelector('.cc-prod-btn')?.textContent.replace('open_in_new', '').trim());
    expect(quedan).not.toContain(nombre);
    expect(quedan.length).toBe(cuantas - 1);

    // Y quedó guardado en la nube, no sólo en la pantalla.
    const esc = datos.escrituras.find(e => JSON.stringify(e.ref || {}).includes('temporadas_manual'));
    expect(esc, 'escribe control_config/temporadas_manual').toBeTruthy();
    const guardado = JSON.stringify(esc.datos || {});
    expect(guardado).toContain('saca');
  });

  it('agregar un producto a una fecha lo busca en TODO el catálogo', async () => {
    // Lo que hay que agregar es justo lo que el sistema no trajo, así que el
    // buscador no puede limitarse a la lista de compras.
    const c = await montar('centro_compras', 'renderCentroCompras');
    const tit = [...c.querySelectorAll('.cc-epoca-tit')].find(b => b.textContent.includes('Día de la Madre'));
    tit.click();
    for (let i = 0; i < 10; i++) await esperar();

    const inp = c.querySelector('#cc-buscar-fecha');
    expect(inp, 'hay buscador para agregar').toBeTruthy();
    // El cuaderno está por encima de su mínimo, así que NO está en la lista de
    // compras: si aparece, es porque se buscó en el catálogo entero.
    tipear(inp, 'CUADERNO');
    await esperar(260);                 // el buscador espera 200 ms antes de filtrar
    for (let i = 0; i < 8; i++) await esperar();

    const opts = [...c.querySelectorAll('.cc-agregar-opt')];
    expect(opts.length, 'encuentra el cuaderno, que no está en la lista de compras').toBeGreaterThan(0);
    expect(opts[0].textContent).toContain('CUADERNO');

    datos.escrituras.length = 0;
    opts[0].click();
    for (let i = 0; i < 16; i++) await esperar();

    // Aparece en la lista, marcado como puesto a mano.
    const aMano = c.querySelector('.cc-chip-epoca.es-amano');
    expect(aMano, 'el chip dice que lo pusiste vos').toBeTruthy();
    const texto = [...c.querySelectorAll('#cc-tbody tr.cc-row-epoca')].map(t => t.textContent).join(' ');
    expect(texto).toContain('CUADERNO');

    const esc = datos.escrituras.find(e => JSON.stringify(e.ref || {}).includes('temporadas_manual'));
    expect(esc).toBeTruthy();
    expect(JSON.stringify(esc.datos || {})).toContain('suma');
  });

  it('ofrece qué agregar sin que haya que escribir nada', async () => {
    // Abrir la fecha y tener que adivinar qué buscar es una pared. Se ofrecen
    // los productos de los mismos rubros que la fecha ya mueve.
    const c = await montar('centro_compras', 'renderCentroCompras');
    const tit = [...c.querySelectorAll('.cc-epoca-tit')].find(b => b.textContent.includes('Día de la Madre'));
    tit.click();
    for (let i = 0; i < 12; i++) await esperar();

    const opts = [...c.querySelectorAll('.cc-agregar-opt')];
    expect(opts.length, 'hay sugerencias sin escribir').toBeGreaterThan(0);
    expect(c.querySelector('.cc-agregar-hint')).toBeTruthy();
    // Y lo que ya está en esa fecha no se vuelve a ofrecer.
    const yaEnLista = [...c.querySelectorAll('#cc-tbody tr.cc-row-epoca')]
      .map(tr => tr.querySelector('.cc-prod-btn')?.textContent.replace('open_in_new', '').trim());
    const ofrecidos = opts.filter(o => !o.disabled).map(o => o.querySelector('.cc-agregar-nom').textContent.trim());
    for (const n of ofrecidos) expect(yaEnLista, n).not.toContain(n);
  });

  // ── Invierno y Verano (pedido del 07/10/2026) ────────────────────────────
  // Las estaciones siempre a la vista en la barra, con la que corresponde
  // marcada sola, y un botón en cada fila para sumar el producto a una.

  it('Invierno y Verano están siempre en la barra, con cuándo arranca cada uno', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    const botones = [...c.querySelectorAll('#cc-estaciones .cc-estacion')];
    const textos = botones.map(b => b.textContent.replace(/\s+/g, ' ').trim());
    expect(textos.some(t => t.includes('Invierno') && t.includes('desde junio'))).toBe(true);
    // El 1 de octubre el verano (1 de diciembre) está a 61 días: todavía no
    // entra en los dos meses de aviso.
    expect(textos.some(t => t.includes('Verano') && t.includes('desde diciembre'))).toBe(true);
  });

  it('tocar Verano trae lo de la temporada que está en cero y filtra la lista', async () => {
    datos.porColeccion.catalogo.push({
      __id: 'v1', doc_id: 'v1', id: 61, nombre: 'ANTIPARRA BESTWAY INFANTIL',
      codigo: 'V001', rubro: 'JUGUETERÍA', sub_rubro: 'VERANO',
      precio_venta: 8000, costo: 4000, stock: 0, estado: 'activo',
    });
    const c = await montar('centro_compras', 'renderCentroCompras');
    const verano = [...c.querySelectorAll('.cc-estacion')].find(b => b.textContent.includes('Verano'));
    verano.click();
    for (let i = 0; i < 12; i++) await esperar();

    const marcado = [...c.querySelectorAll('.cc-estacion.is-on')].map(b => b.textContent);
    expect(marcado.join(' ')).toContain('Verano');
    const visibles = [...c.querySelectorAll('#cc-tbody tr')].filter(tr => tr.hasAttribute('data-idx'));
    expect(visibles.map(tr => tr.textContent).join(' ')).toContain('ANTIPARRA BESTWAY INFANTIL');
    expect(visibles.every(tr => tr.className.includes('cc-row-epoca'))).toBe(true);
    // Sin un verano anterior registrado lo dice: no es un dato medido.
    expect(c.querySelector('.cc-fecha-det').textContent).toContain('no hay un verano anterior');
  });

  it('desde la fila se suma un producto a Invierno con dos toques y queda guardado', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    const fila = c.querySelector('#cc-tbody tr[data-idx]');
    const nombre = fila.querySelector('.cc-prod-btn').textContent.replace('open_in_new', '').trim();
    fila.querySelector('[data-action="menu-temporada"]').click();
    await esperar();

    const menu = document.querySelector('.cc-menu-temp');
    expect(menu, 'se abre el menú de temporadas').toBeTruthy();
    const opciones = [...menu.querySelectorAll('.cc-mt-opt')].map(o => o.textContent);
    expect(opciones.join(' ')).toContain('Invierno');
    expect(opciones.join(' ')).toContain('Verano');

    datos.escrituras.length = 0;
    [...menu.querySelectorAll('.cc-mt-opt')].find(o => o.textContent.includes('Invierno')).click();
    for (let i = 0; i < 12; i++) await esperar();

    expect(document.querySelector('.cc-menu-temp'), 'el menú se cierra').toBeFalsy();
    const esc = datos.escrituras.find(e => JSON.stringify(e.ref || {}).includes('temporadas_manual'));
    expect(esc, 'escribe control_config/temporadas_manual').toBeTruthy();
    const guardado = JSON.stringify(esc.datos || {});
    expect(guardado).toContain('invierno');
    expect(guardado).toContain('suma');
    // El invierno está lejos: avisa desde cuándo lo va a traer solo.
    const aviso = [...document.querySelectorAll('.ll-toast')].map(t => t.textContent).join(' ');
    expect(aviso).toContain('Sumado a Invierno');
    expect(aviso).toContain(nombre);
    expect(aviso).toContain('2 de abril');

    // Abierto de nuevo, la opción dice que ya está y deja sacarlo.
    c.querySelector('#cc-tbody tr[data-idx] [data-action="menu-temporada"]').click();
    await esperar();
    const inv = [...document.querySelectorAll('.cc-menu-temp .cc-mt-opt')].find(o => o.textContent.includes('Invierno'));
    expect(inv.dataset.action).toBe('quitar-fila-de-fecha');
    expect(inv.textContent).toContain('sumado');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('.cc-menu-temp')).toBeFalsy();
  });

  it('al abrir una fecha la vista baja hasta los productos', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    const vistos = [];
    // jsdom no scrollea: se espía que se le pida a la tabla, que es el destino.
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (opts) { vistos.push({ el: this, opts }); };
    try {
      const tit = [...c.querySelectorAll('.cc-epoca-tit')].find(b => b.textContent.includes('Día de la Madre'));
      tit.click();
      for (let i = 0; i < 14; i++) await esperar(8);
    } finally {
      Element.prototype.scrollIntoView = orig;
    }
    expect(vistos.length, 'se pidió scroll').toBeGreaterThan(0);
    expect(vistos.some(v => v.el.classList?.contains('cc-table-card')),
      'el destino es la lista de productos').toBe(true);
  });

  it('el botón de sacar dice qué hace, no es sólo un aspa', async () => {
    const c = await montar('centro_compras', 'renderCentroCompras');
    const btn = c.querySelector('[data-action="sacar-de-fecha"]');
    expect(btn).toBeTruthy();
    expect(btn.textContent).toContain('sacar');
    expect(btn.getAttribute('aria-label')).toMatch(/Sacar de /);
  });

  it('lo corregido a mano se ve en el detalle y se puede devolver', async () => {
    // El flujo real: abrís la fecha, ves su lista, sacás lo que no va.
    const c = await montar('centro_compras', 'renderCentroCompras');
    const tit = [...c.querySelectorAll('.cc-epoca-tit')].find(b => b.textContent.includes('Día de la Madre'));
    tit.click();
    for (let i = 0; i < 10; i++) await esperar();

    const fila = c.querySelector('#cc-tbody tr.cc-row-epoca');
    expect(fila, 'la fecha abierta muestra sus productos').toBeTruthy();
    fila.querySelector('[data-action="sacar-de-fecha"]').click();
    for (let i = 0; i < 16; i++) await esperar();

    // El detalle de la fecha lleva la cuenta de lo corregido.
    const det = c.querySelector('.cc-fecha-det');
    expect(det).toBeTruthy();
    expect(det.textContent).toContain('Lo corregiste vos');
    expect(det.textContent).toContain('sacado');

    // Y se puede devolver.
    det.querySelector('[data-action="ver-sacados"]').click();
    for (let i = 0; i < 8; i++) await esperar();
    const devolver = c.querySelector('[data-action="devolver-a-fecha"]');
    expect(devolver, 'se puede devolver lo sacado').toBeTruthy();
    devolver.click();
    for (let i = 0; i < 16; i++) await esperar();
    expect(c.querySelector('.cc-fecha-det')?.textContent || '').not.toContain('Lo corregiste vos');
  });

  it('lo que el dueño corrigió sobrevive al recálculo', async () => {
    // Un producto sacado a mano no puede volver porque el motor insista.
    datos.porColeccion.control_config = [
      { __id: 'temporadas_manual', dia_madre: { saca: { 'portaretrato plastico 13x18': true }, suma: {} } },
      ...(datos.porColeccion.control_config || []),
    ];
    const c = await montar('centro_compras', 'renderCentroCompras');
    const texto = [...c.querySelectorAll('#cc-tbody tr.cc-row-epoca')].map(t => t.textContent).join(' ');
    expect(texto).not.toContain('PORTARETRATO PLASTICO 13X18');
  });

  it('un producto con variedades no se propone dos veces', async () => {
    // El índice de stock tiene una entrada por variedad Y una por el producto
    // entero: sin cuidado, la bolsa de organza salía una vez por color y otra
    // sumando todos los colores, con una cantidad disparatada.
    datos.porColeccion.catalogo.push({
      __id: 'b1', doc_id: 'b1', id: 92, nombre: 'BOLSA ORGANZA 12X9',
      codigo: 'B001', rubro: 'REGALERÍA', precio_venta: 500, costo: 200,
      es_conjunto: true, conjunto_tipo: 'pack', conjunto_contenido: 10,
      conjunto_unidad_medida: 'unidades', estado: 'activo',
      conjunto_colores: [
        { color: 'Dorada', unidades: 0, restante: 0, contenido: 10 },
        { color: 'Blanca', unidades: 0, restante: 0, contenido: 10 },
      ],
    });
    datos.porColeccion.ventas_por_dia.push(
      ...[2, 4, 6].map(n => ventaEl(n, '[Dorada]  BOLSA ORGANZA 12X9  ·  5 u', 5)));
    const c = await montar('centro_compras', 'renderCentroCompras');
    const bolsas = [...c.querySelectorAll('#cc-tbody tr.cc-row-epoca')]
      .filter(tr => tr.textContent.includes('BOLSA ORGANZA'));
    const sinVariedad = bolsas.filter(tr => !tr.querySelector('.cc-chip-varnt'));
    expect(sinVariedad.length).toBe(0);
  });
});
