/**
 * Guardar en Control Total por REST.
 *
 * Cada dato del Balance se guardaba con el setDoc del SDK, que hace cola detrás
 * de los listeners: medido el 10-12 contra producción, ~0,75 s por guardado y
 * 25-28 s el primero después de abrir el panel. Ahora va por la REST con el
 * mismo efecto: `fusionar` hace lo que setDoc con { merge: true } y
 * `actualizar` con `rutasConPunto` lo que updateDoc con 'meses.2026-12.x'.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const getIdToken = vi.fn(async () => 'TOKEN');
vi.mock('../../webapp/src/auth.js', () => ({ auth: { currentUser: { getIdToken } } }));

const lote = { update: vi.fn(), set: vi.fn(), delete: vi.fn(), commit: vi.fn(async () => {}) };
vi.mock('firebase/firestore', () => ({
  doc: (_db, col, id) => ({ col, id, path: `${col}/${id}`, parent: { id: col } }),
  getDoc: vi.fn(), getDocFromCache: vi.fn(async () => { throw new Error('no debería leer el cache'); }),
  getDocFromServer: vi.fn(), setDoc: vi.fn(),
  collection: vi.fn(), query: vi.fn(), orderBy: vi.fn(), limit: vi.fn(), getDocs: vi.fn(),
  writeBatch: () => lote,
  serverTimestamp: () => ({ _methodName: 'serverTimestamp' }),
  deleteField: () => ({ _methodName: 'deleteField' }),
  Timestamp: { now: () => ({ toDate: () => new Date('2026-12-10T12:00:00Z') }), fromDate: d => ({ toDate: () => d }) },
}));

const { armarEscrituras } = await import('../../webapp/src/tienda_espejo.js');
const config = await import('../../webapp/src/config.js');
const cache = await import('../../webapp/src/cache.js');

const borrar = { _methodName: 'deleteField' };
const ahora = { _methodName: 'serverTimestamp' };
const BASE = 'projects/mari-d7c71/databases/(default)/documents';

describe('fusionar: lo mismo que setDoc con merge', () => {
  it('la máscara lleva cada hoja, no las claves de arriba', () => {
    const [w] = armarEscrituras([{ tipo: 'fusionar', col: 'control_config', id: 'dias_2026-12', datos: {
      ym: '2026-12',
      dias: { 10: { fecha: '2026-12-10', ingresos: [{ medio: 'efectivo', monto: 1500 }] } },
      updatedAt: ahora,
    } }]);
    expect(w.update.name).toBe(`${BASE}/control_config/dias_2026-12`);
    expect(w.updateMask.fieldPaths.sort()).toEqual(['dias.`10`.fecha', 'dias.`10`.ingresos', 'ym']);
    expect(w.update.fields.dias.mapValue.fields['10'].mapValue.fields.ingresos.arrayValue.values).toHaveLength(1);
    expect(w.updateTransforms).toEqual([{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }]);
    expect(w.currentDocument).toBeUndefined();   // crea el doc si falta, como setDoc
  });

  it('deleteField() queda en la máscara sin valor: borra ese campo solo', () => {
    const [w] = armarEscrituras([{ tipo: 'fusionar', col: 'control_config', id: 'dias_2026-12', datos: {
      dias: { 10: { recuento: borrar } },
    } }]);
    expect(w.updateMask.fieldPaths).toEqual(['dias.`10`.recuento']);
    expect(w.update.fields).toEqual({});
  });

  it('nombres de rubro con punto van entre acentos graves', () => {
    const [w] = armarEscrituras([{ tipo: 'fusionar', col: 'control_config', id: 'balance', datos: {
      meses: { '2026-12': { rubros: { 'ACC. CELULAR': 500 } } },
    } }]);
    expect(w.updateMask.fieldPaths).toEqual(['meses.`2026-12`.rubros.`ACC. CELULAR`']);
  });

  it('un mapa vacío se guarda vacío, no se ignora', () => {
    const [w] = armarEscrituras([{ tipo: 'fusionar', col: 'control_config', id: 'balance', datos: { meses: { '2026-12': { saldos: {} } } } }]);
    expect(w.updateMask.fieldPaths).toEqual(['meses.`2026-12`.saldos']);
    expect(w.update.fields.meses.mapValue.fields['2026-12'].mapValue.fields.saldos).toEqual({ mapValue: { fields: {} } });
  });
});

describe('actualizar con caminos: lo mismo que updateDoc', () => {
  it('cada camino reemplaza ese campo entero y deleteField lo borra', () => {
    const [w] = armarEscrituras([{ tipo: 'actualizar', col: 'control_config', id: 'balance', rutasConPunto: true, datos: {
      rubros: ['LIBRERIA'],
      'meses.2026-11.rubros': { 'ACC. CELULAR': 10 },
      'meses.2026-12': borrar,
      updatedAt: ahora,
    } }]);
    expect(w.updateMask.fieldPaths).toEqual(['rubros', 'meses.`2026-11`.rubros', 'meses.`2026-12`']);
    expect(w.update.fields.meses.mapValue.fields['2026-11'].mapValue.fields.rubros.mapValue.fields['ACC. CELULAR'])
      .toEqual({ integerValue: '10' });
    expect(w.update.fields.meses.mapValue.fields['2026-12']).toBeUndefined();
    expect(w.currentDocument).toEqual({ exists: true });
    expect(w.updateTransforms).toEqual([{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }]);
  });
});

describe('la mezcla en memoria', () => {
  it('recorre los mapas, reemplaza listas y borra con deleteField', () => {
    const base = { ym: '2026-12', dias: { '09': { ingresos: [1] }, 10: { ingresos: [1], recuento: { x: 1 } } } };
    const out = config.fusionarEnMemoria(base, { dias: { 10: { ingresos: [2, 3], recuento: borrar } } });
    expect(out).toEqual({ ym: '2026-12', dias: { '09': { ingresos: [1] }, 10: { ingresos: [2, 3] } } });
    expect(base.dias['10'].recuento).toEqual({ x: 1 });   // no toca el original
  });
});

describe('saveDiasMes', () => {
  beforeEach(() => {
    getIdToken.mockClear();
    globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
  });

  it('manda un solo commit por REST y deja el mes al día en memoria', async () => {
    cache.putCacheValue('control_config:dias_2026-12', { ym: '2026-12', dias: { '09': { ingresos: [] } } });
    await config.saveDiasMes({}, '2026-12', { dias: { 10: { fecha: '2026-12-10', ingresos: [] } } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][0])).toContain(':commit');
    const { writes } = JSON.parse(fetch.mock.calls[0][1].body);
    expect(writes[0].updateMask.fieldPaths.sort()).toEqual(['dias.`10`.fecha', 'dias.`10`.ingresos', 'ym']);
    const enMemoria = cache.peekCacheValue('control_config:dias_2026-12');
    expect(Object.keys(enMemoria.dias).sort()).toEqual(['09', '10']);
    expect(lote.commit).not.toHaveBeenCalled();
  });

  it('después, leer ese doc no usa el cache atrasado del SDK', async () => {
    await config.saveDiasMes({}, '2026-12', { dias: { 11: { fecha: '2026-12-11' } } });
    globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ fields: { ym: { stringValue: '2026-12' } } }) }));
    const datos = await config.leerDocRapido({ path: 'control_config/dias_2026-12', id: 'dias_2026-12', parent: { id: 'control_config' } });
    expect(datos).toEqual({ ym: '2026-12' });
  });

  it('si la REST no responde, guarda con el SDK igual que antes', async () => {
    globalThis.fetch = vi.fn(async () => { throw new Error('sin red'); });
    lote.set.mockClear();
    await config.saveDiasMes({}, '2026-12', { dias: { 12: { fecha: '2026-12-12' } } });
    expect(lote.set).toHaveBeenCalledWith(
      expect.objectContaining({ col: 'control_config', id: 'dias_2026-12' }),
      expect.objectContaining({ ym: '2026-12', dias: { 12: { fecha: '2026-12-12' } } }),
      { merge: true },
    );
  });
});
