/**
 * Cerrar la caja abierta desde la terminal, con las mismas cuentas que el
 * botón "Cerrar caja" de la pantalla de Cierres (`openCerrarCajaModal`):
 * totales desde `ventas_por_dia` por cash_register_id, reparto de mixtas con
 * `repartoDeItem`, sin "Varios 2", pendiente de conteo, y caja_activa cerrada.
 *
 *     python scripts/token_admin.py <email> > token.txt
 *     node dev/cerrar_caja_runner.mjs --caja 192 --token token.txt
 *     node dev/cerrar_caja_runner.mjs --caja 192 --token token.txt --aplicar
 *
 * Sin `--aplicar` no escribe nada.
 */
import { readFileSync } from 'node:fs';
import { initializeApp } from 'firebase/app';
import {
  getFirestore, collection, query, where, getDocs, doc, getDoc, setDoc, Timestamp,
} from 'firebase/firestore';
import { getAuth, signInWithCustomToken } from 'firebase/auth';

globalThis.window = globalThis.window || globalThis;
globalThis.localStorage = globalThis.localStorage || {
  getItem: () => null, setItem: () => {}, removeItem: () => {}, key: () => null, length: 0,
};

const { isItemVarios2 } = await import('../src/config.js');
const { repartoDeItem } = await import('../src/medios_de_pago.js');

const CONFIG = {
  apiKey: 'AIzaSyDBqPTloSp1MWBFcVMY6mdgyYKoqhTwFRA',
  authDomain: 'mari-d7c71.firebaseapp.com',
  projectId: 'mari-d7c71',
  storageBucket: 'mari-d7c71.firebasestorage.app',
  messagingSenderId: '477197039887',
  appId: '1:477197039887:web:f00b662c87d6eb74d2667a',
};

const args = process.argv.slice(2);
const valor = (nombre, porDefecto = null) => {
  const i = args.indexOf(nombre);
  return i >= 0 && args[i + 1] ? args[i + 1] : porDefecto;
};
const REG = Number(valor('--caja'));
const APLICAR = args.includes('--aplicar');
const TOKEN = readFileSync(valor('--token', 'token.txt'), 'utf-8').trim();
if (!Number.isFinite(REG)) { console.error('Falta --caja <numero>'); process.exit(1); }

const plata = (n) => '$' + Number(n || 0).toLocaleString('es-AR', { maximumFractionDigits: 2 });

const app = initializeApp(CONFIG);
await signInWithCustomToken(getAuth(app), TOKEN);
const db = getFirestore(app);

const activaSnap = await getDoc(doc(db, 'caja_activa', 'current'));
const activa = activaSnap.data() || {};
if (activa.status !== 'open' || Number(activa.id) !== REG) {
  console.error(`caja_activa no tiene la #${REG} abierta:`, activa);
  process.exit(1);
}
const cierreSnap = await getDoc(doc(db, 'cierres_caja', String(REG)));
const cierre = cierreSnap.data() || {};

const itemsSnap = await getDocs(query(collection(db, 'ventas_por_dia'), where('cash_register_id', '==', REG)));
let total_efectivo = 0, total_transferencia = 0;
const ventasEf = new Set(), ventasTr = new Set(), ventas = new Set();
const productosMap = {};
const porDia = {};
for (const d of itemsSnap.docs) {
  const it = d.data();
  if (it.deleted === true) continue;
  if (isItemVarios2(it)) continue;
  const subtotal = Number(it.subtotal || 0);
  const parts = d.id.split('_');
  const pcId = parts.length >= 3 ? parts.slice(0, -2).join('_') : '';
  const nvKey = `${pcId}|${it.num_venta}`;
  const parte = repartoDeItem(it);
  total_efectivo += parte.efectivo;
  total_transferencia += parte.transferencia;
  ventas.add(nvKey);
  if (parte.efectivo) ventasEf.add(nvKey);
  if (parte.transferencia) ventasTr.add(nvKey);
  porDia[it.fecha] = (porDia[it.fecha] || 0) + subtotal;
  const nombre = (it.producto || it.product_name || '').trim();
  if (nombre) {
    if (!productosMap[nombre]) productosMap[nombre] = { product_name: nombre, total_quantity: 0, total_amount: 0 };
    productosMap[nombre].total_quantity += Number(it.cantidad || it.quantity || 0);
    productosMap[nombre].total_amount += subtotal;
  }
}

// Igual que el botón: monto inicial y retiros salen del doc de la caja
// (o de caja_activa si el doc todavía no los tiene).
const monto_inicial = Number(cierre.monto_inicial ?? activa.initial_amount ?? 0) || 0;
const retiros = cierre.retiros || [];
const total_retiros = Number(cierre.total_retiros || 0);
const monto_esperado = monto_inicial + total_efectivo - total_retiros;
const nowDate = new Date();
const sessionId = nowDate.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });

const payload = {
  register_id: REG,
  monto_inicial,
  monto_esperado,
  total_ventas: total_efectivo + total_transferencia,
  total_efectivo,
  total_transferencia,
  total_transacciones: ventas.size,
  num_ventas_efectivo: ventasEf.size,
  num_ventas_transferencia: ventasTr.size,
  total_retiros,
  retiros,
  productos_vendidos: Object.values(productosMap).sort((a, b) => b.total_amount - a.total_amount),
  cajero: cierre.cajero || '',
  fecha_cierre: Timestamp.fromDate(nowDate),
  session_id: sessionId,
  pendiente_conteo: true,
  cerrado_desde: 'web',
  updated_at: nowDate.toISOString(),
};

console.log(`Caja #${REG}  renglones: ${itemsSnap.size}  ventas: ${ventas.size}`);
console.log('Por día:', Object.fromEntries(Object.entries(porDia).map(([k, v]) => [k, plata(v)])));
console.log(`Efectivo ${plata(total_efectivo)}  Transferencia ${plata(total_transferencia)}  Total ${plata(payload.total_ventas)}`);
console.log(`Inicial ${plata(monto_inicial)}  Retiros ${plata(total_retiros)}  Esperado en el cajón ${plata(monto_esperado)}`);

if (!APLICAR) { console.log('\nPrueba: no se escribió nada. Agregar --aplicar.'); process.exit(0); }

await setDoc(doc(db, 'cierres_caja', String(REG)), payload, { merge: true });
await setDoc(doc(db, 'caja_activa', 'current'), {
  status: 'closed', id: REG, register_id: REG, session_id: sessionId, updated_at: nowDate.toISOString(),
}, { merge: true });
const check = (await getDoc(doc(db, 'caja_activa', 'current'))).data();
console.log(`\nCaja #${REG} cerrada. caja_activa.status = ${check.status}`);
process.exit(0);
