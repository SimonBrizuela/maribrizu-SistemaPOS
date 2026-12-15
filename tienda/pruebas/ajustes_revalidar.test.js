// @vitest-environment jsdom
/**
 * Configuración de la Tienda titilaba sin parar (15-12).
 *
 * La pantalla pinta con la copia local del SDK y la revalida contra el server.
 * Desde que los guardados van por REST, esa copia queda vieja para siempre: si
 * el server traía algo distinto, la pantalla se repintaba volviendo a leer, la
 * copia vieja ganaba otra vez, la revalidación volvía a dar distinto, y así:
 * esqueleto, formulario, esqueleto, formulario. Reiniciar lo cortaba un rato.
 *
 * Acá la copia local tiene un alias y el server otro. La pantalla tiene que
 * terminar mostrando el del server, leyendo la config una sola vez.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { estado } = vi.hoisted(() => ({
  estado: { lecturasSettings: 0, escrituras: [] },
}));

vi.mock('firebase/firestore', async () => {
  const { firestoreFalso } = await import('./firestore_falso.js');
  const base = firestoreFalso({ registro: estado.escrituras });
  return {
    ...base,
    collection: (_db, nombre) => ({ _col: nombre }),
    query: (col, ...partes) => ({ _col: col?._col, partes }),
    getDocs: async () => ({ docs: [], empty: true, size: 0, forEach() {} }),
  };
});
vi.mock('../../webapp/src/config.js', () => ({
  leerDocRapido: async (_ref, { etiqueta, alRevalidar } = {}) => {
    if (etiqueta !== 'tienda_config/settings') return { rubros: ['LIBRERIA'] };
    estado.lecturasSettings += 1;
    // Lo del server llega después de pintar con la copia local.
    setTimeout(() => alRevalidar?.({ abierta: true, pago: { alias: 'alias.nuevo' } }), 5);
    return { abierta: true, pago: { alias: 'alias.viejo' } };
  },
}));
vi.mock('../../webapp/src/firebase.js', () => ({ db: {}, app: {}, storage: {} }));
vi.mock('../../webapp/src/auth.js', () => ({
  auth: { currentUser: { uid: 'u1', displayName: 'Mari', getIdToken: async () => 'T' } },
  getSession: () => ({ uid: 'u1', display: 'Mari', role: 'admin' }),
  isLoggedIn: () => true, onAuthReady: async () => ({ role: 'admin' }),
  hasSessionHint: () => true, logout: async () => {},
}));
vi.mock('../../webapp/src/store.js', () => ({
  ensureCollections: () => {}, onStoreChange: () => () => {},
  initStore: async () => {}, storeListo: async () => {},
}));

const esperar = (ms = 0) => new Promise(r => setTimeout(r, ms));

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  estado.lecturasSettings = 0;
  document.body.innerHTML = '';
});

describe('revalidar la configuración contra el server', () => {
  it('repinta una vez con lo del server y no vuelve a leer', async () => {
    const contenedor = document.createElement('div');
    document.body.appendChild(contenedor);
    const mod = await import('../../webapp/src/pages/tienda_ajustes.js');
    await mod.renderTiendaAjustes(contenedor, {});
    await esperar(200);

    expect(estado.lecturasSettings).toBe(1);
    expect(contenedor.innerHTML).toContain('alias.nuevo');
    expect(contenedor.innerHTML).not.toContain('alias.viejo');
    expect(contenedor.querySelector('.skel')).toBeNull();
  });
});
