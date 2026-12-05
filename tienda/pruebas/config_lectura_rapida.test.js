/**
 * Cómo lee el panel los documentos sueltos (`webapp/src/config.js`).
 *
 * Orden: el cache local del SDK si tiene el doc, la REST de Firestore (no hace
 * cola detrás de los listeners: 0,4 s contra 7 s medidos el 05-12) y por último
 * el getDoc del SDK. Y una lectura que falló no se guarda como "no hay nada":
 * el 05-12 una pestaña guardó 25 meses del Balance como vacíos y la Caja actual
 * mostró $ 5 M con $ 10,4 M en la base.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { estado } = vi.hoisted(() => ({
  estado: { cache: {}, server: {}, sdkFalla: false, lecturasSdk: 0 },
}));

vi.mock('firebase/firestore', () => {
  class Timestamp {
    constructor(s, n) { this.seconds = s; this.nanoseconds = n; }
    static fromDate(d) { return new Timestamp(Math.floor(d.getTime() / 1000), 0); }
    toDate() { return new Date(this.seconds * 1000); }
    toMillis() { return this.seconds * 1000; }
  }
  const snap = (d) => ({ exists: () => d != null, data: () => d });
  const clave = ref => `${ref.parent.id}/${ref.id}`;
  return {
    Timestamp,
    doc: (_db, col, id) => ({ parent: { id: col }, id, path: `${col}/${id}` }),
    getDocFromCache: async (ref) => {
      const d = estado.cache[clave(ref)];
      if (d === undefined) throw new Error('sin cache local');
      return snap(d);
    },
    getDoc: async (ref) => {
      estado.lecturasSdk++;
      if (estado.sdkFalla) throw new Error('client is offline');
      return snap(estado.server[clave(ref)]);
    },
    getDocFromServer: async (ref) => {
      estado.lecturasSdk++;
      if (estado.sdkFalla) throw new Error('client is offline');
      return snap(estado.server[clave(ref)]);
    },
    setDoc: async () => {},
    serverTimestamp: () => 'AHORA',
  };
});
vi.mock('../../webapp/src/auth.js', () => ({
  auth: { currentUser: { getIdToken: async () => 'T' } },
}));

const restDoc = (fields) => ({ ok: true, status: 200, json: async () => ({ fields }) });

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  estado.cache = {}; estado.server = {}; estado.sdkFalla = false; estado.lecturasSdk = 0;
});

describe('leer un mes del Balance', () => {
  it('sin cache local va por la REST y no toca el SDK', async () => {
    const pedidos = [];
    vi.stubGlobal('fetch', async (url) => {
      pedidos.push(String(url));
      return restDoc({
        ym: { stringValue: '2026-12' },
        updatedAt: { timestampValue: '2026-12-05T15:56:07Z' },
        dias: { mapValue: { fields: { '05': { mapValue: { fields: {
          ingresos: { arrayValue: { values: [{ mapValue: { fields: {
            motivo: { stringValue: 'Caja hoy' }, medio: { stringValue: 'efectivo' }, monto: { integerValue: '160000' },
          } } }] } },
        } } } } } },
      });
    });
    const { loadDiasMes } = await import('../../webapp/src/config.js');
    const d = await loadDiasMes({}, '2026-12');
    vi.unstubAllGlobals();
    expect(pedidos[0]).toContain('/control_config/dias_2026-12');
    expect(estado.lecturasSdk).toBe(0);
    expect(d.dias['05'].ingresos[0]).toEqual({ motivo: 'Caja hoy', medio: 'efectivo', monto: 160000 });
    // La fecha llega con la misma forma que la del SDK.
    expect(typeof d.updatedAt.toDate).toBe('function');
    expect(d.updatedAt.toDate().toISOString()).toBe('2026-12-05T15:56:07.000Z');
  });

  it('un mes que no existe en la base es null (la REST dice 404)', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 404, json: async () => ({}) }));
    const { loadDiasMes } = await import('../../webapp/src/config.js');
    expect(await loadDiasMes({}, '2024-01')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('si la REST no responde cae al SDK', async () => {
    estado.server['control_config/dias_2026-11'] = { ym: '2026-11', dias: { '30': {} } };
    const { loadDiasMes } = await import('../../webapp/src/config.js');
    const d = await loadDiasMes({}, '2026-11');
    expect(Object.keys(d.dias)).toEqual(['30']);
    expect(estado.lecturasSdk).toBe(1);
  });

  it('si no se pudo leer de ningún lado falla, y la próxima vez lo vuelve a intentar', async () => {
    estado.sdkFalla = true;
    const { loadDiasMes } = await import('../../webapp/src/config.js');
    await expect(loadDiasMes({}, '2026-09')).rejects.toThrow('offline');
    // Nada guardado como si fuera un mes vacío.
    expect(localStorage.getItem('pos_c_control_config:dias_2026-09')).toBeNull();
    estado.sdkFalla = false;
    estado.server['control_config/dias_2026-09'] = { ym: '2026-09', dias: { '01': {} } };
    const d = await loadDiasMes({}, '2026-09');
    expect(Object.keys(d.dias)).toEqual(['01']);
  });

  it('un "no existe" del cache local no se cree: se pregunta al servidor', async () => {
    estado.cache['control_config/balance'] = null;   // el SDK lo tenía como inexistente
    estado.server['control_config/balance'] = { meses: { '2026-12': {} } };
    const { loadBalanceConfig } = await import('../../webapp/src/config.js');
    expect(await loadBalanceConfig({})).toEqual({ meses: { '2026-12': {} } });
  });

  it('las pantallas de la tienda siguen recibiendo el vacío si no se pudo leer', async () => {
    estado.sdkFalla = true;
    const { leerDocRapido } = await import('../../webapp/src/config.js');
    const { doc } = await import('firebase/firestore');
    expect(await leerDocRapido(doc({}, 'tienda_config', 'publicacion'), { vacio: {} })).toEqual({});
  });
});
