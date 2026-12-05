/**
 * El recuento de caja: el dueño cuenta la plata de verdad y la carga en
 * "Caja por cuenta". Desde ese día lo contado manda, y al guardar se explica
 * cuánto se había corrido cada cuenta y, si se puede, por qué.
 *
 * La cuenta vive en `webapp/src/balance_cadena.js` (saldoFinDia,
 * mpPorCuentaAlDia) y la explicación en `webapp/src/balance_recuento.js`.
 */
import { describe, it, expect } from 'vitest';
import {
  saldoFinDia, acumuladoHasta, cadenaMeses, cajaAlDia, mpPorCuentaAlDia,
  ultimoRecuento, diaSiguiente,
} from '../../webapp/src/balance_cadena.js';
import { netoAlContar, diasSinCargar, explicarDiferencias } from '../../webapp/src/balance_recuento.js';

const ing = (motivo, medio, monto) => ({ motivo, medio, monto });
const com = (proveedor, rubro, medio, monto, cuenta) => ({ proveedor, rubro, medio, monto, ...(cuenta ? { cuenta } : {}) });

describe('desde el recuento, lo contado manda', () => {
  it('el día contado cierra con lo contado', () => {
    const dia = {
      ingresos: [ing('Caja hoy', 'efectivo', 500)],
      compras: [],
      recuento: { medios: { efectivo: 1200, mp: 50, lapos: 0 }, netoAlContar: { efectivo: 500, mp: 0, lapos: 0, sin: 0 } },
    };
    expect(saldoFinDia({ efectivo: 1000, mp: 80, lapos: 10, sin: 7 }, dia))
      .toEqual({ efectivo: 1200, mp: 50, lapos: 0, sin: 0 });
  });

  it('lo cargado ese día después de contar se suma encima', () => {
    const dia = {
      ingresos: [ing('Caja hoy', 'efectivo', 500), ing('Seña', 'efectivo', 100)],
      compras: [com('Luz', 'Gastos fijos', 'mp', 20)],
      recuento: { medios: { efectivo: 1200, mp: 50, lapos: 0 }, netoAlContar: { efectivo: 500, mp: 0, lapos: 0, sin: 0 } },
    };
    expect(saldoFinDia({ efectivo: 1000, mp: 80, lapos: 10 }, dia))
      .toEqual({ efectivo: 1300, mp: 30, lapos: 0, sin: 0 });
  });

  it('corregir un día de antes ya no mueve la caja de después del recuento', () => {
    const dias = {
      '01': { ingresos: [ing('Caja hoy', 'efectivo', 100)], compras: [] },
      '02': { ingresos: [], compras: [], recuento: { medios: { efectivo: 1000, mp: 0, lapos: 0 }, netoAlContar: {} } },
      '03': { ingresos: [ing('Caja hoy', 'efectivo', 50)], compras: [] },
    };
    const antes = acumuladoHasta(dias, { efectivo: 0 });
    dias['01'].ingresos[0].monto = 900;
    expect(acumuladoHasta(dias, { efectivo: 0 })).toEqual(antes);
    expect(antes.efectivo).toBe(1050);
    // Hasta el día 01 sí cambia: el recuento es del 02.
    expect(acumuladoHasta(dias, { efectivo: 0 }, '01').efectivo).toBe(900);
  });

  it('la cadena del mes y la caja de hoy lo siguen', () => {
    const docs = {
      '2026-12': {
        apertura: { efectivo: 1000, mp: 2000, lapos: 300 },
        dias: {
          '01': { ingresos: [ing('Caja hoy', 'efectivo', 400)], compras: [] },
          '05': { ingresos: [], compras: [], recuento: { medios: { efectivo: 1350, mp: 1900, lapos: 300 }, netoAlContar: {} } },
        },
      },
    };
    const cad = cadenaMeses({ meses: ['2026-12'], docs, hoy: '2026-12-05' });
    expect(cad['2026-12'].cierre).toEqual({ efectivo: 1350, mp: 1900, lapos: 300, sin: 0 });
    const caja = cajaAlDia(cad, '2026-12-05');
    expect(caja.dd).toBe('05');          // el recuento cuenta como día con datos
    expect(caja.total).toBe(3550);
  });

  it('un mes que solo tiene el recuento también es la caja de hoy', () => {
    const docs = {
      '2026-11': { apertura: { efectivo: 10, mp: 0, lapos: 0 }, dias: { '30': { ingresos: [ing('Caja hoy', 'efectivo', 5)], compras: [] } } },
      '2026-12': { dias: { '02': { recuento: { medios: { efectivo: 99, mp: 1, lapos: 0 }, netoAlContar: {} } } } },
    };
    const cad = cadenaMeses({ meses: ['2026-11', '2026-12'], docs, hoy: '2026-12-02' });
    const caja = cajaAlDia(cad, '2026-12-02');
    expect(caja.ym).toBe('2026-12');
    expect(caja.saldos.efectivo).toBe(99);
    expect(caja.esApertura).toBe(false);
  });
});

describe('Mercado Pago por cuenta después de contar', () => {
  const docs = {
    '2026-12': {
      dias: {
        '01': { ingresos: [ing('MP JOSE', 'mp', 1000)], compras: [com('Luz', 'Gastos fijos', 'mp', 78)] },
        '05': {
          ingresos: [ing('MP JOSE', 'mp', 10)],
          compras: [],
          recuento: {
            medios: { efectivo: 0, mp: 1500, lapos: 0 },
            mp: { 'MP JOSE': 900, 'MP AGUSTIN': 600 },
            netoAlContar: { mp: 10, porCuenta: { 'mp:MP JOSE': 10 } },
          },
        },
        '06': { ingresos: [ing('MP AGUSTIN', 'mp', 40)], compras: [com('EPEC', 'Gastos fijos', 'mp', 5, 'MP JOSE')] },
      },
    },
  };

  it('cada cuenta arranca de lo contado y suma lo de después', () => {
    const det = mpPorCuentaAlDia({ baseYm: '2026-11', baseMp: { 'MP JOSE': 5000 }, docs, hoy: '2026-12-06' });
    const por = Object.fromEntries(det.cuentas.map(c => [c.clave, c.saldo]));
    expect(por).toEqual({ 'mp:MP JOSE': 895, 'mp:MP AGUSTIN': 640 });
    expect(det.recuentoIso).toBe('2026-12-05');
    expect(det.desde).toBe('2026-12-06');
    // Lo sin asignar del día 01 quedó repartido al contar: no aparece.
    expect(det.cuentas.find(c => c.clave === 'mp:')).toBeUndefined();
  });

  it('un cierre con desglose más nuevo que el recuento gana', () => {
    const det = mpPorCuentaAlDia({ baseYm: '2026-12', baseMp: { 'MP JOSE': 7 }, docs, hoy: '2026-12-31' });
    expect(det.recuentoIso).toBeNull();
    expect(det.cuentas[0]).toMatchObject({ clave: 'mp:MP JOSE', saldo: 7 });
  });

  it('el último recuento y el día siguiente', () => {
    expect(ultimoRecuento(docs, '2026-12-04')).toBeNull();
    expect(ultimoRecuento(docs, '2026-12-31').iso).toBe('2026-12-05');
    expect(diaSiguiente('2026-12-31')).toBe('2027-01-01');
  });
});

describe('lo que se guarda al contar', () => {
  it('el neto del día al contar, por medio y por cuenta', () => {
    const dia = { ingresos: [ing('Caja hoy', 'efectivo', 300), ing('MP JOSE', 'mp', 50)], compras: [com('X', 'y', 'mp', 20)] };
    expect(netoAlContar('2026-12', '05', dia)).toEqual({
      efectivo: 300, mp: 30, lapos: 0, sin: 0,
      porCuenta: { efectivo: 300, 'mp:MP JOSE': 50, 'mp:': -20 },
    });
    expect(netoAlContar('2026-12', '05', undefined).porCuenta).toEqual({});
  });

  it('los días sin cargar no cuentan los domingos', () => {
    const docs = { '2026-12': { dias: { '01': { ingresos: [ing('Caja hoy', 'efectivo', 1)] } } } };
    // 01 cargado, 02-05 sin cargar, 06 es domingo.
    expect(diasSinCargar(docs, '2026-12-01', '2026-12-07')).toEqual(
      ['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-07']);
  });
});

describe('por qué había diferencia', () => {
  const fila = (clave, label, calculado, contado) => ({ clave, label, calculado, contado });

  it('si todo coincide no hay pistas', () => {
    const r = explicarDiferencias({ filas: [fila('efectivo', 'Efectivo', 100, 100.4)] });
    expect(r.filas[0].diferencia).toBe(0.4);
    expect(r.filas[0].pistas).toEqual([]);
    expect(r.generales).toEqual([]);
  });

  it('lo que sobra en una cuenta y falta en otra: pasó de una a la otra', () => {
    const r = explicarDiferencias({
      filas: [fila('efectivo', 'Efectivo', 1000, 1150), fila('mp:MP JOSE', 'MP JOSE', 500, 350)],
      movimientos: { 'mp:MP JOSE': [{ iso: '2026-12-03', tipo: 'ingreso', motivo: 'MP JOSE', monto: 150 }] },
    });
    expect(r.filas[0].diferencia).toBe(150);
    expect(r.filas[0].pistas[0]).toContain('pasó de MP JOSE a Efectivo');
    expect(r.filas[0].pistas[1]).toContain('03/12');
    expect(r.filas[1].pistas[0]).toContain('Efectivo');
  });

  it('las compras de Mercado Pago sin cuenta salieron de la que tiene de menos', () => {
    const r = explicarDiferencias({
      filas: [
        fila('mp:MP JOSE', 'MP JOSE', 638218, 560218),
        fila('mp:MP AGUSTIN', 'MP AGUSTIN', 539085, 539085),
        fila('mp:', 'Mercado Pago (sin asignar)', -78000, 0),
      ],
      movimientos: { 'mp:': [{ iso: '2026-12-02', tipo: 'egreso', proveedor: 'Camila', monto: 78000 }] },
    });
    const [jose, agus, sin] = r.filas;
    expect(jose.pistas[0]).toContain('salieron de MP JOSE');
    expect(agus.pistas).toEqual([]);
    expect(sin.diferencia).toBe(78000);
    expect(sin.pistas[0]).toContain('Camila');
    // Las diferencias suman lo que se mueve la caja: acá nada.
    expect(r.filas.reduce((t, f) => t + f.diferencia, 0)).toBe(0);
  });

  it('lo sin asignar sin una cuenta que lo explique se cuenta igual', () => {
    const r = explicarDiferencias({
      filas: [fila('mp:MP JOSE', 'MP JOSE', 1000, 1000), fila('mp:', 'Mercado Pago (sin asignar)', -689793, 0)],
    });
    expect(r.filas[1].diferencia).toBe(689793);
    expect(r.filas[1].pistas[0]).toContain('sin elegir de qué cuenta');
  });

  it('un ingreso cargado dos veces', () => {
    const r = explicarDiferencias({
      filas: [fila('efectivo', 'Efectivo', 2000, 1800)],
      movimientos: { efectivo: [
        { iso: '2026-12-04', tipo: 'ingreso', motivo: 'Caja hoy', monto: 200 },
        { iso: '2026-12-04', tipo: 'ingreso', motivo: 'caja hoy ', monto: 200 },
      ] },
    });
    expect(r.filas[0].pistas[0]).toContain('cargado dos veces el 04/12');
  });

  it('una compra que no salió de esa cuenta', () => {
    const r = explicarDiferencias({
      filas: [fila('lapos', 'Lapos', 1000, 1300)],
      movimientos: { lapos: [{ iso: '2026-12-02', tipo: 'egreso', proveedor: 'Anita', monto: 300 }] },
    });
    expect(r.filas[0].pistas[0]).toContain('Anita');
  });

  it('un cambio cargado al revés', () => {
    const r = explicarDiferencias({
      filas: [fila('efectivo', 'Efectivo', 1000, 700)],
      movimientos: { efectivo: [{ iso: '2026-12-02', tipo: 'cambio', monto: 150, contra: 'MP JOSE' }] },
    });
    expect(r.filas[0].pistas[0]).toContain('al revés');
  });

  it('sin una pista concreta: el signo, y los días sin cargar si sobra', () => {
    const r = explicarDiferencias({
      filas: [fila('efectivo', 'Efectivo', 1000, 26000), fila('lapos', 'Lapos', 500, 100)],
      diasSinCargar: ['2026-12-02', '2026-12-03'],
    });
    expect(r.filas[0].pistas[0]).toContain('Sobra plata');
    expect(r.filas[1].pistas[0]).toContain('Diferencia chica');
    expect(r.generales[0]).toContain('02/12, 03/12');
  });
});
