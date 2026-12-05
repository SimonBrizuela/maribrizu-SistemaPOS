/**
 * Recuento de caja: el dueño carga la plata que hay de verdad en cada cuenta y
 * acá se arma lo que se guarda en el día y la explicación de la diferencia.
 *
 * Sin DOM ni Firebase. Lo prueba `tienda/pruebas/balance_recuento.test.js`.
 * La parte de "desde ese día lo contado manda" vive en balance_cadena.js
 * (`saldoFinDia`, `mpPorCuentaAlDia`).
 */
import { netoDia, cuentasDelPeriodo, diaCargado, r2, num } from './balance_cadena.js';

const TOL = 1;   // un peso: menos que eso es redondeo

/** Neto del día por medio y por cuenta, tal como está cargado ahora. */
export function netoAlContar(ym, dd, dia) {
  const n = netoDia(dia || {});
  const iso = `${ym}-${dd}`;
  const r = cuentasDelPeriodo({ docs: { [ym]: { dias: { [dd]: dia || {} } } }, desde: iso, hasta: iso });
  const porCuenta = {};
  r.cuentas.forEach(c => { if (c.neto) porCuenta[c.clave] = c.neto; });
  return { efectivo: r2(n.efectivo), mp: r2(n.mp), lapos: r2(n.lapos), sin: r2(n.sin), porCuenta };
}

/** Días de lunes a sábado entre dos fechas (inclusive) que no tienen nada cargado. */
export function diasSinCargar(docs, desde, hasta) {
  const out = [];
  if (!desde || !hasta || desde > hasta) return out;
  const [y, m, d] = desde.split('-').map(Number);
  for (let t = new Date(Date.UTC(y, m - 1, d)); ; t.setUTCDate(t.getUTCDate() + 1)) {
    const iso = t.toISOString().slice(0, 10);
    if (iso > hasta) break;
    if (t.getUTCDay() === 0) continue;   // domingo: cerrado
    const dia = docs?.[iso.slice(0, 7)]?.dias?.[iso.slice(8, 10)];
    if (!diaCargado(dia)) out.push(iso);
  }
  return out;
}

const ddmm = iso => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const pesos = v => '$ ' + Number(v).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const cerca = (a, b) => Math.abs(a - b) <= TOL;

/**
 * Por qué no coincide lo que decía el sistema con lo contado.
 *   filas:         [{ clave, label, calculado, contado }] (clave: 'efectivo', 'mp:MP JOSE', 'lapos').
 *                  La fila 'mp:' es Mercado Pago sin cuenta elegida: al contar queda en cero.
 *   movimientos:   clave → [{ iso, tipo, motivo|proveedor, monto, contra }] desde el último recuento
 *   diasSinCargar: ['YYYY-MM-DD', ...]
 * Devuelve { filas: [{ ...fila, diferencia, pistas: [texto] }], generales: [texto] }.
 * diferencia = contado − calculado: positiva sobra plata, negativa falta. La
 * suma de las diferencias es exactamente lo que se mueve el total de la caja.
 */
export function explicarDiferencias({ filas, movimientos = {}, diasSinCargar: sinCargar = [] }) {
  const out = filas.map(f => ({
    ...f,
    calculado: r2(f.calculado),
    contado: r2(f.contado),
    diferencia: r2(num(f.contado) - num(f.calculado)),
    pistas: [],
  }));
  const generales = [];
  const conDif = out.filter(f => Math.abs(f.diferencia) > TOL);
  const explicada = new Set();

  // 1. Compras de Mercado Pago sin cuenta elegida: el sistema las restaba del
  //    total de MP pero de ninguna cuenta. Al contar quedan adentro de lo que
  //    tiene cada cuenta, y si una cuenta tiene justo eso de menos, salieron de ahí.
  const sinAsig = conDif.find(f => f.clave === 'mp:');
  if (sinAsig) {
    const compras = (movimientos['mp:'] || []).filter(m => m.tipo === 'egreso')
      .sort((x, y) => y.monto - x.monto);
    const detalle = compras.slice(0, 3)
      .map(m => `${m.proveedor || 'sin proveedor'} ${pesos(m.monto)} (${ddmm(m.iso)})`).join(', ');
    sinAsig.pistas.push(`Son compras pagadas con Mercado Pago sin elegir de qué cuenta${detalle ? `: ${detalle}${compras.length > 3 ? ` y ${compras.length - 3} más` : ''}` : ''}. El sistema las restaba del total de Mercado Pago pero de ninguna cuenta; en lo contado ya están descontadas de la cuenta que las pagó.`);
    explicada.add(sinAsig.clave);
    const cuenta = conDif.find(f => f.clave.startsWith('mp:') && f !== sinAsig && cerca(f.diferencia, -sinAsig.diferencia));
    if (cuenta) {
      cuenta.pistas.push(`Le falta justo lo de las compras de Mercado Pago sin cuenta (${pesos(sinAsig.diferencia)}): salieron de ${cuenta.label}. No es plata perdida.`);
      explicada.add(cuenta.clave);
    }
  }

  // 2. Plata que pasó de una cuenta a otra: en una sobra lo que en otra falta.
  conDif.forEach(a => {
    if (explicada.has(a.clave) || a.diferencia <= 0) return;
    const b = conDif.find(x => x !== a && !explicada.has(x.clave) && x.diferencia < 0 && cerca(a.diferencia, -x.diferencia));
    if (!b) return;
    const v = pesos(a.diferencia);
    a.pistas.push(`En ${a.label} sobran ${v} y en ${b.label} faltan ${v}: parece plata que pasó de ${b.label} a ${a.label} sin cargarse como cambio entre cuentas, o algo cargado en la cuenta equivocada.`);
    const mov = (movimientos[b.clave] || []).find(m => m.tipo === 'ingreso' && cerca(m.monto, a.diferencia));
    if (mov) a.pistas.push(`Mirá el ingreso "${mov.motivo || 'sin motivo'}" de ${pesos(mov.monto)} del ${ddmm(mov.iso)} en ${b.label}: quizás entró por ${a.label}.`);
    b.pistas.push(`Ver ${a.label}: la misma plata aparece de más allá.`);
    explicada.add(a.clave); explicada.add(b.clave);
  });

  // 3. Un movimiento suelto del mismo monto: repetido, de más o en otra cuenta.
  conDif.forEach(f => {
    if (explicada.has(f.clave)) return;
    const movs = movimientos[f.clave] || [];
    const d = f.diferencia;
    const repetido = movs.find((m, i) => m.tipo === 'ingreso' && cerca(m.monto, -d)
      && movs.some((o, j) => j !== i && o.tipo === 'ingreso' && o.iso === m.iso && cerca(o.monto, m.monto)
        && String(o.motivo || '').trim().toUpperCase() === String(m.motivo || '').trim().toUpperCase()));
    if (repetido) {
      f.pistas.push(`El ingreso "${repetido.motivo || 'sin motivo'}" de ${pesos(repetido.monto)} está cargado dos veces el ${ddmm(repetido.iso)}.`);
      explicada.add(f.clave);
      return;
    }
    const compraRep = movs.find((m, i) => m.tipo === 'egreso' && cerca(m.monto, d)
      && movs.some((o, j) => j !== i && o.tipo === 'egreso' && o.iso === m.iso && cerca(o.monto, m.monto)));
    if (compraRep) {
      f.pistas.push(`La compra a "${compraRep.proveedor || 'sin proveedor'}" de ${pesos(compraRep.monto)} está cargada dos veces el ${ddmm(compraRep.iso)}.`);
      explicada.add(f.clave);
      return;
    }
    const ing = movs.find(m => m.tipo === 'ingreso' && cerca(m.monto, -d));
    if (ing) {
      f.pistas.push(`Falta justo lo del ingreso "${ing.motivo || 'sin motivo'}" del ${ddmm(ing.iso)} (${pesos(ing.monto)}): puede estar cargado de más o haber entrado por otra cuenta.`);
      explicada.add(f.clave);
      return;
    }
    const com = movs.find(m => m.tipo === 'egreso' && cerca(m.monto, d));
    if (com) {
      f.pistas.push(`Sobra justo lo de la compra a "${com.proveedor || 'sin proveedor'}" del ${ddmm(com.iso)} (${pesos(com.monto)}): puede que no se haya pagado de esta cuenta.`);
      explicada.add(f.clave);
      return;
    }
    const cam = movs.find(m => m.tipo === 'cambio' && (cerca(m.monto, -d) || cerca(2 * m.monto, -d)));
    if (cam) {
      const alReves = cerca(2 * cam.monto, -d);
      f.pistas.push(alReves
        ? `El cambio con ${cam.contra} del ${ddmm(cam.iso)} (${pesos(Math.abs(cam.monto))}) parece cargado al revés.`
        : `El cambio con ${cam.contra} del ${ddmm(cam.iso)} (${pesos(Math.abs(cam.monto))}) no se ve en la plata: quizás no se hizo.`);
      explicada.add(f.clave);
    }
  });

  // 4. Lo que no se pudo atar a un movimiento: la explicación por el signo.
  conDif.forEach(f => {
    if (explicada.has(f.clave)) return;
    if (Math.abs(f.diferencia) < 1000) {
      f.pistas.push('Diferencia chica: suele ser vuelto o redondeo.');
    } else if (f.diferencia > 0) {
      f.pistas.push('Sobra plata: puede haber una venta o ingreso sin cargar, o una compra cargada que no salió de acá.');
    } else {
      f.pistas.push('Falta plata: puede haber un gasto o retiro sin cargar, o un ingreso cargado de más.');
    }
  });

  if (sinCargar.length && conDif.some(f => f.diferencia > TOL && !explicada.has(f.clave))) {
    const lista = sinCargar.slice(-8).map(ddmm).join(', ');
    generales.push(`Hay días sin cargar desde el último recuento (${lista}${sinCargar.length > 8 ? ' y más' : ''}): si ese día se abrió, esa venta está en la plata pero no en el sistema.`);
  }

  return { filas: out, generales };
}
