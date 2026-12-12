// @vitest-environment node
/**
 * `firestore_rapido.js` contra el emulador con LAS REGLAS DEL PROYECTO y una
 * sesión de admin como la del panel (no la de dueño del emulador, que pasa
 * todo).
 *
 * Existe por el 12-12: la primera versión abría las transacciones con
 * `beginTransaction`, que con la sesión de una persona producción rechaza
 * (403). Con el dueño del emulador todo pasaba y no se vio hasta probar
 * contra producción. Acá el panel entra como entra de verdad.
 *
 * Se corre con (las reglas son las de `firestore.rules`):
 *
 *   firebase emulators:exec --config firebase.json \
 *     --only firestore --project demo-reglas \
 *     "cd tienda && npx vitest run pruebas/firestore_rapido_reglas_emulador.test.js"
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';

const EMULADOR = process.env.FIRESTORE_EMULATOR_HOST;
const PROYECTO = 'demo-reglas';

// Un ID token sin firmar, que el emulador acepta: el claim `admin` es el que
// miran las reglas, igual que en producción.
function tokenDe(claims) {
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const ahora = Math.floor(Date.now() / 1000);
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({
    iss: `https://securetoken.google.com/${PROYECTO}`, aud: PROYECTO,
    sub: 'u-panel', user_id: 'u-panel', auth_time: ahora, iat: ahora, exp: ahora + 3600,
    firebase: { sign_in_provider: 'custom', identities: {} }, ...claims,
  })}.`;
}
const sesion = { token: tokenDe({ admin: true }) };

vi.mock('../../webapp/src/auth.js', () => ({
  auth: { currentUser: { getIdToken: async () => sesion.token } },
}));

const fetchReal = globalThis.fetch;
const pedidos = [];
globalThis.fetch = async (url, opciones = {}) => {
  const texto = String(url);
  if (texto.startsWith('https://firestore.googleapis.com/')) {
    pedidos.push(texto.split(':').pop());
    return fetchReal(texto
      .replace('https://firestore.googleapis.com', `http://${EMULADOR}`)
      .replace('projects/mari-d7c71', `projects/${PROYECTO}`), {
      ...opciones,
      body: typeof opciones.body === 'string'
        ? opciones.body.replaceAll('projects/mari-d7c71', `projects/${PROYECTO}`) : opciones.body,
    });
  }
  return fetchReal(url, opciones);
};

const suite = EMULADOR ? describe : describe.skip;

suite('firestore_rapido con las reglas de verdad', () => {
  let db, fs, rapido;

  beforeAll(async () => {
    const { initializeApp } = await import('firebase/app');
    fs = await import('firebase/firestore');
    const app = initializeApp({ projectId: PROYECTO, apiKey: 'x' }, 'reglas');
    db = fs.getFirestore(app);
    const [host, puerto] = EMULADOR.split(':');
    fs.connectFirestoreEmulator(db, host, Number(puerto), { mockUserToken: { user_id: 'u-panel', admin: true } });
    rapido = await import('../../webapp/src/firestore_rapido.js');
  });

  const leer = async (col, id) => (await fs.getDocFromServer(fs.doc(db, col, id))).data();

  it('la ficha guarda por REST, con su movimiento, sin beginTransaction', async () => {
    const { escribirPreguntando } = await import('../../webapp/src/stock_guardar.js');
    await fs.setDoc(fs.doc(db, 'catalogo', '987811'), { nombre: 'CORDON 2 MM', stock: 5 });
    pedidos.length = 0;
    const colores = Array.from({ length: 40 }, (_, i) => ({ color: `COLOR ${i}`, unidades: 1, restante: 0 }));
    const r = await escribirPreguntando(db, '987811', nube => ({
      plan: { antes: nube.stock, despues: 40 },
      datos: { stock: 40, conjunto_colores: colores, ultima_actualizacion: fs.serverTimestamp() },
      movimiento: { nombre: 'CORDON 2 MM', motivo: 'edicion_manual', detalle: 'prueba' },
    }), async () => null);
    expect(r.nube.stock).toBe(5);
    expect(pedidos).not.toContain('beginTransaction');
    expect(pedidos).toEqual(['batchGet', 'commit']);
    const d = await leer('catalogo', '987811');
    expect(d.stock).toBe(40);
    expect(d.conjunto_colores).toHaveLength(40);
    const movs = await fs.getDocs(fs.query(fs.collection(db, 'stock_movimientos'), fs.where('firebase_id', '==', '987811')));
    expect(movs.size).toBe(1);
  });

  it('una venta del POS en el medio hace otra vuelta y no se pisa', async () => {
    const ref = fs.doc(db, 'catalogo', 'carrera');
    await fs.setDoc(ref, { nombre: 'X', stock: 10 });
    let vueltas = 0;
    await rapido.runTransaction(db, async (tx) => {
      vueltas++;
      const s = await tx.get(ref);
      // La primera vez, otra PC vende 3 entre la lectura y el guardado.
      if (vueltas === 1) await fs.updateDoc(ref, { stock: 7 });
      tx.update(ref, { stock: s.data().stock + 5 });
    });
    expect(vueltas).toBe(2);
    expect((await leer('catalogo', 'carrera')).stock).toBe(12);
  });

  it('lo leído y no escrito también se controla', async () => {
    const caja = fs.doc(db, 'caja_activa', 'current');
    const cierre = fs.doc(db, 'cierres_caja', '300');
    await fs.setDoc(caja, { status: 'closed', register_id: 299 });
    let vueltas = 0;
    await rapido.runTransaction(db, async (tx) => {
      vueltas++;
      const c = await tx.get(caja);
      if (vueltas === 1) await fs.setDoc(caja, { status: 'open', register_id: 300 });
      if (c.data().status === 'open') return;   // otra PC ya abrió: no se hace nada
      tx.set(cierre, { register_id: 300 });
    });
    expect(vueltas).toBe(2);
    expect(await leer('cierres_caja', '300')).toBeUndefined();
  });

  it('muchas a la vez sobre el mismo producto: ninguna se pierde', async () => {
    const ref = fs.doc(db, 'catalogo', 'contador');
    await fs.setDoc(ref, { stock: 0 });
    const sumar = correr => correr(db, async (tx) => {
      const s = await tx.get(ref);
      tx.update(ref, { stock: s.data().stock + 1 });
    });
    const r = await Promise.allSettled([
      ...Array.from({ length: 10 }, () => sumar(rapido.runTransaction)),
      ...Array.from({ length: 5 }, () => sumar(fs.runTransaction)),
    ]);
    const bien = r.filter(x => x.status === 'fulfilled').length;
    expect((await leer('catalogo', 'contador')).stock).toBe(bien);
    // Las que no entraron avisan: nunca un guardado mudo que no quedó.
    for (const x of r.filter(x => x.status === 'rejected')) {
      expect(x.reason.message).toMatch(/Probá de nuevo/);
    }
  }, 60000);

  it('escrituras sueltas, lotes y altas pasan las reglas', async () => {
    await rapido.setDoc(fs.doc(db, 'control_config', 'compras'), { a: { b: 1 }, updatedAt: fs.serverTimestamp() }, { merge: true });
    await rapido.updateDoc(fs.doc(db, 'control_config', 'compras'), { 'a.c': 2 });
    expect((await leer('control_config', 'compras')).a).toEqual({ b: 1, c: 2 });
    const ref = await rapido.addDoc(fs.collection(db, 'stock_movimientos'), { firebase_id: 'x', cantidad: 1 });
    expect(await leer('stock_movimientos', ref.id)).toMatchObject({ cantidad: 1 });
    const b = rapido.writeBatch(db);
    b.set(fs.doc(db, 'catalogo', 'l1'), { stock: 1 });
    b.delete(fs.doc(db, 'catalogo_deleted', 'l1'));
    await b.commit();
    expect((await leer('catalogo', 'l1')).stock).toBe(1);
  });

  it('sin el claim de admin, las reglas lo rechazan igual que al SDK', async () => {
    sesion.token = tokenDe({});
    try {
      await expect(rapido.updateDoc(fs.doc(db, 'catalogo', 'l1'), { stock: 2 }))
        .rejects.toMatchObject({ code: 'permission-denied' });
      await expect(rapido.runTransaction(db, async (tx) => {
        const s = await tx.get(fs.doc(db, 'catalogo', 'l1'));
        tx.update(s.ref, { stock: 3 });
      })).rejects.toMatchObject({ code: 'permission-denied' });
    } finally {
      sesion.token = tokenDe({ admin: true });
    }
    expect((await leer('catalogo', 'l1')).stock).toBe(1);
  });
});
