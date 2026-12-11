/**
 * Lectura de los docs de control_config: cache local del SDK y REST a la vez.
 *
 * El 11-12 Control Total giraba sin fin en la notebook del local: el
 * getDocFromCache de cada mes del Balance hacía cola detrás de las 57 mil
 * ventas por día que el SDK levantaba de IndexedDB (26 s medidos en otra PC).
 * Ahora gana el primero que contesta.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

let respuestaCache;
let respuestaRest;
const getDoc = vi.fn(async () => ({ exists: () => true, data: () => ({ via: 'sdk' }) }));

vi.mock('firebase/firestore', () => ({
  doc: (_db, col, id) => ({ col, id, path: `${col}/${id}`, parent: { id: col } }),
  getDoc: (...a) => getDoc(...a),
  getDocFromCache: vi.fn(() => respuestaCache()),
  getDocFromServer: vi.fn(async () => ({ exists: () => true, data: () => ({ via: 'server' }) })),
  setDoc: vi.fn(),
  serverTimestamp: () => ({ _methodName: 'serverTimestamp' }),
  Timestamp: { fromDate: d => ({ toDate: () => d }) },
}));
vi.mock('../../webapp/src/tienda_espejo.js', () => ({
  leerDocRest: vi.fn(() => respuestaRest()),
}));

const config = await import('../../webapp/src/config.js');
const cache = await import('../../webapp/src/cache.js');

const nunca = () => new Promise(() => {});
const snapCache = datos => ({ exists: () => true, data: () => datos });

beforeEach(() => {
  getDoc.mockClear();
  cache.invalidateCache('control_config:dias_2026-11');
});

describe('leerDocRapido: gana el primero que contesta', () => {
  it('cache colgado detrás de los listeners: devuelve la REST sin esperarlo', async () => {
    respuestaCache = nunca;
    respuestaRest = async () => ({ existe: true, datos: { via: 'rest' } });
    const t0 = Date.now();
    const datos = await config.loadDiasMes({}, '2026-11');
    expect(datos).toEqual({ via: 'rest' });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(getDoc).not.toHaveBeenCalled();
  });

  it('cache al toque: lo devuelve y la REST queda para revalidar', async () => {
    respuestaCache = async () => snapCache({ via: 'cache' });
    respuestaRest = nunca;
    expect(await config.loadDiasMes({}, '2026-11')).toEqual({ via: 'cache' });
  });

  it('REST caída y cache sin el doc: cae al getDoc del SDK', async () => {
    respuestaCache = async () => ({ exists: () => false, data: () => null });
    respuestaRest = async () => null;
    expect(await config.loadDiasMes({}, '2026-11')).toEqual({ via: 'sdk' });
    expect(getDoc).toHaveBeenCalledTimes(1);
  });

  it('la REST dice que no existe: es la respuesta del servidor, no se inventa nada', async () => {
    respuestaCache = async () => { throw new Error('sin cache'); };
    respuestaRest = async () => ({ existe: false, datos: null });
    expect(await config.loadDiasMes({}, '2026-11')).toBeNull();
    expect(getDoc).not.toHaveBeenCalled();
  });
});
