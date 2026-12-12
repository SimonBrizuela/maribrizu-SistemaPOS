// @vitest-environment node
/**
 * `webapp/src/firestore_rapido.js` contra el emulador de Firestore: lo que
 * escribe por REST tiene que quedar igual que lo que escribe el SDK, y las
 * transacciones por REST tienen que aguantar a otras escribiendo a la vez
 * (por REST y por el SDK) sin perder ninguna.
 *
 * Necesita el emulador; sin él se saltea. Se corre con:
 *
 *   firebase emulators:exec --config pos_system/tests/emulador/firebase.json \
 *     --only firestore --project demo-rapido \
 *     "cd tienda && npx vitest run pruebas/firestore_rapido_emulador.test.js"
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';

const EMULADOR = process.env.FIRESTORE_EMULATOR_HOST;
const PROYECTO = 'demo-rapido';

vi.mock('../../webapp/src/auth.js', () => ({
  // El emulador deja pasar todo con este token.
  auth: { currentUser: { getIdToken: async () => 'owner' } },
}));

// La REST de producción, redirigida al emulador.
const fetchReal = globalThis.fetch;
let restCaida = false;
let pedidosRest = 0;
globalThis.fetch = async (url, opciones = {}) => {
  const texto = String(url);
  if (texto.startsWith('https://firestore.googleapis.com/')) {
    pedidosRest++;
    if (restCaida) throw new TypeError('Failed to fetch');
    const nuevaUrl = texto
      .replace('https://firestore.googleapis.com', `http://${EMULADOR}`)
      .replace('projects/mari-d7c71', `projects/${PROYECTO}`);
    const cuerpo = typeof opciones.body === 'string'
      ? opciones.body.replaceAll('projects/mari-d7c71', `projects/${PROYECTO}`) : opciones.body;
    return fetchReal(nuevaUrl, { ...opciones, body: cuerpo });
  }
  return fetchReal(url, opciones);
};

const suite = EMULADOR ? describe : describe.skip;

suite('firestore_rapido contra el emulador', () => {
  let db, fs, rapido;

  beforeAll(async () => {
    const { initializeApp } = await import('firebase/app');
    fs = await import('firebase/firestore');
    const app = initializeApp({ projectId: PROYECTO, apiKey: 'x' }, 'rapido');
    db = fs.getFirestore(app);
    const [host, puerto] = EMULADOR.split(':');
    fs.connectFirestoreEmulator(db, host, Number(puerto));
    rapido = await import('../../webapp/src/firestore_rapido.js');
  });

  const leer = async (col, id) => (await fs.getDocFromServer(fs.doc(db, col, id))).data();

  it('setDoc, updateDoc con caminos, merge, hora del servidor y borrar campo', async () => {
    const ref = fs.doc(db, 'prueba', 'p1');
    pedidosRest = 0;
    await rapido.setDoc(ref, {
      nombre: 'CORDON', precio: 1500.5, stock: 3, activo: true, nada: null,
      colores: [{ color: 'ROJO', unidades: 2 }, { color: 'AZUL', unidades: 1 }],
      meses: { '2026-12': { a: 1, b: 2 } },
      alta: fs.serverTimestamp(),
      fecha: fs.Timestamp.fromDate(new Date('2026-12-12T15:00:00Z')),
    });
    expect(pedidosRest).toBe(1);
    let d = await leer('prueba', 'p1');
    expect(d.colores[1]).toEqual({ color: 'AZUL', unidades: 1 });
    expect(d.alta.toDate()).toBeInstanceOf(Date);
    expect(d.fecha.toDate().toISOString()).toBe('2026-12-12T15:00:00.000Z');

    await rapido.updateDoc(ref, { 'meses.2026-12.b': 9, precio: fs.deleteField(), stock: 4 });
    d = await leer('prueba', 'p1');
    expect(d.meses['2026-12']).toEqual({ a: 1, b: 9 });
    expect('precio' in d).toBe(false);
    expect(d.stock).toBe(4);

    await rapido.setDoc(ref, { meses: { '2026-11': { a: 5 } }, extra: 'x' }, { merge: true });
    d = await leer('prueba', 'p1');
    expect(Object.keys(d.meses).sort()).toEqual(['2026-11', '2026-12']);
    expect(d.nombre).toBe('CORDON');

    // setDoc sin merge pisa entero
    await rapido.setDoc(ref, { solo: 1 });
    expect(await leer('prueba', 'p1')).toEqual({ solo: 1 });
  });

  it('updateDoc de un documento que no existe falla como el SDK', async () => {
    await expect(rapido.updateDoc(fs.doc(db, 'prueba', 'no-existe'), { a: 1 }))
      .rejects.toMatchObject({ code: 'not-found' });
  });

  it('addDoc devuelve la referencia y deleteDoc borra', async () => {
    const ref = await rapido.addDoc(fs.collection(db, 'prueba'), { texto: 'hola' });
    expect(ref.id).toHaveLength(20);
    expect(await leer('prueba', ref.id)).toEqual({ texto: 'hola' });
    await rapido.deleteDoc(ref);
    expect(await leer('prueba', ref.id)).toBeUndefined();
  });

  it('writeBatch escribe todo junto', async () => {
    const b = rapido.writeBatch(db);
    b.set(fs.doc(db, 'prueba', 'b1'), { n: 1 });
    b.set(fs.doc(db, 'prueba', 'b2'), { n: 2 }, { merge: true });
    b.update(fs.doc(db, 'prueba', 'b1'), { m: 3 });
    b.delete(fs.doc(db, 'prueba', 'b3'));
    await b.commit();
    expect(await leer('prueba', 'b1')).toEqual({ n: 1, m: 3 });
    expect(await leer('prueba', 'b2')).toEqual({ n: 2 });
  });

  it('increment() no lo manda la REST: va por el SDK y funciona', async () => {
    const ref = fs.doc(db, 'prueba', 'inc');
    await rapido.setDoc(ref, { n: 1 });
    pedidosRest = 0;
    await rapido.updateDoc(ref, { n: fs.increment(4) });
    expect(pedidosRest).toBe(0);
    expect((await leer('prueba', 'inc')).n).toBe(5);
  });

  it('sin REST cae al SDK', async () => {
    restCaida = true;
    try {
      await rapido.setDoc(fs.doc(db, 'prueba', 'sinrest'), { ok: true });
    } finally {
      restCaida = false;
    }
    expect(await leer('prueba', 'sinrest')).toEqual({ ok: true });
  });

  it('transacción: lee con tipos del SDK y escribe', async () => {
    const ref = fs.doc(db, 'prueba', 'tx1');
    await fs.setDoc(ref, { stock: 10, cuando: fs.Timestamp.fromDate(new Date('2026-12-01T10:00:00.123Z')), sub: { a: [1, 'b'] } });
    const r = await rapido.runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      expect(snap.exists()).toBe(true);
      expect(snap.id).toBe('tx1');
      expect(snap.data().cuando.toDate().toISOString()).toBe('2026-12-01T10:00:00.123Z');
      expect(snap.get('sub.a')).toEqual([1, 'b']);
      const falta = await tx.get(fs.doc(db, 'prueba', 'tx-no'));
      expect(falta.exists()).toBe(false);
      expect(falta.data()).toBeUndefined();
      tx.update(ref, { stock: snap.data().stock - 3 });
      tx.set(fs.doc(db, 'prueba', 'tx-mov'), { antes: 10, despues: 7 });
      return 'listo';
    });
    expect(r).toBe('listo');
    expect((await leer('prueba', 'tx1')).stock).toBe(7);
    expect(await leer('prueba', 'tx-mov')).toEqual({ antes: 10, despues: 7 });
  });

  it('transacción que tira no escribe nada', async () => {
    const ref = fs.doc(db, 'prueba', 'tx2');
    await fs.setDoc(ref, { n: 1 });
    await expect(rapido.runTransaction(db, async (tx) => {
      await tx.get(ref);
      tx.update(ref, { n: 2 });
      throw new Error('me arrepentí');
    })).rejects.toThrow('me arrepentí');
    expect((await leer('prueba', 'tx2')).n).toBe(1);
  });

  it('muchas transacciones a la vez, REST y SDK mezcladas, no pierden ninguna', async () => {
    const ref = fs.doc(db, 'prueba', 'contador');
    await fs.setDoc(ref, { n: 0 });
    const sumar = (correr) => correr(db, async (tx) => {
      const s = await tx.get(ref);
      tx.update(ref, { n: s.data().n + 1 });
    });
    const resultados = await Promise.allSettled([
      ...Array.from({ length: 12 }, () => sumar(rapido.runTransaction)),
      ...Array.from({ length: 6 }, () => sumar(fs.runTransaction)),
    ]);
    const bien = resultados.filter(r => r.status === 'fulfilled').length;
    // Las que no entraron en cinco vueltas tienen que avisar, nunca perderse.
    expect((await leer('prueba', 'contador')).n).toBe(bien);
    expect(bien).toBeGreaterThanOrEqual(12);
  }, 60000);

  it('getDoc y consultarIguales leen por REST con tipos del SDK', async () => {
    await fs.setDoc(fs.doc(db, 'cajas_prueba', 'r1'), { cash_register_id: 205, monto: 10, cuando: fs.Timestamp.fromDate(new Date('2026-12-12T15:00:00Z')) });
    await fs.setDoc(fs.doc(db, 'cajas_prueba', 'r2'), { cash_register_id: 205, monto: 20 });
    await fs.setDoc(fs.doc(db, 'cajas_prueba', 'r3'), { cash_register_id: 206, monto: 30 });
    pedidosRest = 0;
    const uno = await rapido.getDoc(fs.doc(db, 'cajas_prueba', 'r1'));
    expect(uno.exists()).toBe(true);
    expect(uno.data().cuando.toDate().toISOString()).toBe('2026-12-12T15:00:00.000Z');
    expect((await rapido.getDoc(fs.doc(db, 'cajas_prueba', 'nada'))).exists()).toBe(false);
    const q = await rapido.consultarIguales(db, 'cajas_prueba', { cash_register_id: 205 });
    expect(q.size).toBe(2);
    expect(q.docs.map(d => d.id).sort()).toEqual(['r1', 'r2']);
    expect(q.docs[0].ref.path).toMatch(/^cajas_prueba\//);
    const top = await rapido.consultarIguales(db, 'cajas_prueba', {}, { ordenarPor: 'monto', descendente: true, limite: 1 });
    expect(top.docs[0].data().monto).toBe(30);
    expect(pedidosRest).toBe(4);
    restCaida = true;
    try {
      const porSdk = await rapido.consultarIguales(db, 'cajas_prueba', { cash_register_id: 206 });
      expect(porSdk.size).toBe(1);
      expect((await rapido.getDoc(fs.doc(db, 'cajas_prueba', 'r3'))).data().monto).toBe(30);
    } finally {
      restCaida = false;
    }
  });

  it('la ficha del producto: escribirPreguntando guarda por REST', async () => {
    const { escribirPreguntando } = await import('../../webapp/src/stock_guardar.js');
    const ref = fs.doc(db, 'catalogo', '987811');
    await fs.setDoc(ref, { nombre: 'CORDON 2 MM', stock: 5 });
    pedidosRest = 0;
    const r = await escribirPreguntando(db, '987811', (nube) => ({
      plan: { antes: nube.stock, despues: 8 },
      datos: { stock: 8, conjunto_colores: Array.from({ length: 120 }, (_, i) => ({ color: `COLOR ${i}`, unidades: 1, restante: 0 })) },
      movimiento: { nombre: 'CORDON 2 MM', motivo: 'edicion_manual', detalle: 'prueba' },
    }), async () => null);
    expect(pedidosRest).toBeGreaterThanOrEqual(3);   // begin + batchGet + commit
    expect(r.nube.stock).toBe(5);
    const d = await leer('catalogo', '987811');
    expect(d.stock).toBe(8);
    expect(d.conjunto_colores).toHaveLength(120);
    const movs = await fs.getDocs(fs.query(fs.collection(db, 'stock_movimientos'), fs.where('firebase_id', '==', '987811')));
    expect(movs.size).toBe(1);
  });
});
