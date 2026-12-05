// @vitest-environment jsdom
/**
 * Abrir caja desde el panel: el número nunca cae sobre un cierre que ya existe.
 *
 * El número sale del mayor `register_id` de `cierres_caja`. Si esa consulta
 * fallaba se usaba la sugerencia de la pantalla, y la transacción escribía
 * `cierres_caja/{n}` sin mirar: podía pisar un cierre entero. Ahora la
 * transacción lee ese documento y aborta si existe.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { nube } = vi.hoisted(() => ({
  nube: { cierres: {}, cajaActiva: null, escrituras: [], avisos: [], consultaFalla: false },
}));

vi.mock('firebase/firestore', () => {
  class Timestamp {
    constructor(ms) { this.ms = ms; }
    static fromDate(d) { return new Timestamp(d.getTime()); }
    toDate() { return new Date(this.ms); }
  }
  const leer = (ref) => {
    if (ref._col === 'caja_activa') return nube.cajaActiva;
    if (ref._col === 'cierres_caja') return nube.cierres[ref.id] || null;
    return null;
  };
  return {
    Timestamp,
    doc: (_db, col, id) => ({ _col: col, id: String(id) }),
    collection: (_db, col) => ({ _col: col }),
    query: (col) => col,
    orderBy: () => ({}), limit: () => ({}), where: () => ({}),
    getDocs: async () => {
      if (nube.consultaFalla) throw new Error('client is offline');
      const top = Object.values(nube.cierres).sort((a, b) => b.register_id - a.register_id).slice(0, 1);
      return { docs: top.map(d => ({ id: String(d.register_id), data: () => d })), empty: !top.length };
    },
    getDoc: async (ref) => ({ exists: () => !!leer(ref), data: () => leer(ref) }),
    runTransaction: async (_db, fn) => fn({
      get: async (ref) => ({ exists: () => !!leer(ref), data: () => leer(ref) }),
      set: (ref, datos) => nube.escrituras.push({ ref, datos }),
      update: (ref, datos) => nube.escrituras.push({ ref, datos }),
    }),
    setDoc: async () => {}, updateDoc: async () => {}, writeBatch: () => ({ set() {}, update() {}, commit: async () => {} }),
    serverTimestamp: () => 'AHORA', onSnapshot: () => () => {},
  };
});
vi.mock('../../webapp/src/firebase.js', () => ({ db: {}, app: {}, storage: {} }));
vi.mock('../../webapp/src/store.js', () => ({
  ensureCollections: () => {}, onStoreChange: () => () => {},
  initStore: async () => {}, storeListo: async () => {},
}));
vi.mock('../../webapp/src/components/dialogs.js', async (original) => ({
  ...(await original()),
  alertDialog: (opciones) => { nube.avisos.push(opciones); },
}));

const { openAbrirCajaModal } = await import('../../webapp/src/pages/cierres.js');

const esperar = () => new Promise(r => setTimeout(r, 0));

async function abrir(sugerencia) {
  let listo = false;
  openAbrirCajaModal({}, sugerencia, () => { listo = true; });
  document.querySelector('#abrir-monto').value = '1000';
  document.querySelector('#btn-confirm-abrir').click();
  for (let i = 0; i < 20; i++) await esperar();
  return listo;
}

beforeEach(() => {
  document.body.innerHTML = '';
  nube.cierres = {}; nube.cajaActiva = null; nube.escrituras = []; nube.avisos = []; nube.consultaFalla = false;
});

describe('el número de la caja nueva', () => {
  it('sale del mayor register_id + 1', async () => {
    nube.cierres = { 200: { register_id: 200 } };
    await abrir(150);
    const cierre = nube.escrituras.find(e => e.ref._col === 'cierres_caja');
    expect(cierre.ref.id).toBe('201');
  });

  it('si no se pudo consultar y la sugerencia ya existe, no escribe nada y avisa', async () => {
    nube.cierres = { 200: { register_id: 200, monto_inicial: 5000 } };
    nube.consultaFalla = true;
    await abrir(200);
    expect(nube.escrituras).toEqual([]);
    expect(nube.cierres[200].monto_inicial).toBe(5000);
    expect(nube.avisos.some(a => a.type === 'error' && a.message.includes('#200 ya existe'))).toBe(true);
  });
});
