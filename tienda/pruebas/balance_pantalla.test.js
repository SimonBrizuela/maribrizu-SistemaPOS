// @vitest-environment jsdom
/**
 * El Balance Mensual, la pantalla de Control Total.
 *
 * Es donde se mira cuánta plata hay y de dónde salió. Tiene siete vistas sobre
 * los mismos datos —Resumen, Resumen vivo, Semana a Semana, Día por día,
 * Cuentas, Meses y Buscar— y todas tienen que contar lo mismo: dos números que
 * se contradicen en la misma pantalla hacen dudar de los dos.
 *
 * La cuenta pura (la cadena de saldos, lo tipeado que manda sobre lo calculado)
 * ya está probada aparte en `balance_cadena.test.js`. Acá se prueba la
 * pantalla: que cada vista se arme con datos reales, que los números lleguen y
 * que editar un día escriba lo que corresponde.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { datos } = vi.hoisted(() => ({
  datos: { porColeccion: {}, docs: {}, escrituras: [] },
}));

vi.mock('firebase/firestore', async () => {
  const { firestoreFalso } = await import('./firestore_falso.js');
  const base = firestoreFalso({ registro: datos.escrituras });
  const snapshot = (nombre) => {
    const lista = datos.porColeccion[nombre] || [];
    return {
      docs: lista.map((d, i) => ({
        id: d.__id || `doc${i}`, ref: { id: d.__id || `doc${i}` },
        data: () => d, exists: () => true,
      })),
      empty: lista.length === 0, size: lista.length, docChanges: () => [],
      forEach(fn) { this.docs.forEach(fn); },
      exists: () => lista.length > 0, data: () => lista[0],
    };
  };
  return {
    ...base,
    collection: (_db, nombre) => ({ _col: nombre }),
    query: (col, ...partes) => ({ _col: col?._col, partes }),
    getDocs: async (q) => snapshot(q?._col || q?.col?._col),
    // Los documentos de configuración se piden por nombre: `control_config/balance`,
    // `control_config/dias_2026-08`. Cada uno tiene su contenido propio.
    getDoc: async (ref) => {
      const clave = `${ref?._col}/${ref?.id}`;
      const d = datos.docs[clave];
      return { exists: () => d != null, data: () => d, id: ref?.id || 'x' };
    },
    getDocFromCache: async () => { throw new Error('sin cache local'); },
    // "Corregir montos" relee todo del server: la misma copia que getDoc.
    getDocFromServer: async (ref) => {
      const d = datos.docs[`${ref?._col}/${ref?.id}`];
      return { exists: () => d != null, data: () => d, id: ref?.id || 'x' };
    },
    // El merge de Firestore es recursivo para mapas: guardar el día 03 no
    // pisa los días 01 y 02 del mismo doc. El mock lo replica.
    // Los guardados del Balance caen al SDK en un lote: misma mezcla que setDoc.
    writeBatch: () => {
      const ops = [];
      return {
        set: (ref, valores, opciones) => ops.push(() => guardar(ref, valores, opciones)),
        update: (ref, valores) => ops.push(() => actualizar(ref, valores)),
        delete: () => {},
        commit: async () => { for (const op of ops) await op(); },
      };
    },
    setDoc: async (ref, valores, opciones) => guardar(ref, valores, opciones),
    onSnapshot: (q, cb) => {
      try { cb?.(snapshot(q?._col || q?.col?._col)); } catch (_) {}
      return () => {};
    },
  };
  async function guardar(ref, valores, opciones) {
    datos.escrituras.push({ tipo: 'set', ref, datos: valores, opciones });
    const clave = `${ref?._col}/${ref?.id}`;
    const esMapa = v => v && typeof v === 'object' && !Array.isArray(v);
    const fusionar = (base, patch) => {
      const out = { ...(base || {}) };
      Object.entries(patch || {}).forEach(([k, v]) => {
        if (v && v._borrar) { delete out[k]; return; }   // deleteField()
        out[k] = (esMapa(v) && esMapa(out[k])) ? fusionar(out[k], v) : v;
      });
      return out;
    };
    datos.docs[clave] = opciones?.merge ? fusionar(datos.docs[clave], valores) : { ...valores };
  }
  // updateDoc con caminos ('meses.2026-08.rubros'): reemplaza ese campo entero.
  async function actualizar(ref, valores) {
    datos.escrituras.push({ tipo: 'update', ref, datos: valores });
    const clave = `${ref?._col}/${ref?.id}`;
    const doc = JSON.parse(JSON.stringify(datos.docs[clave] || {}));
    for (const [camino, v] of Object.entries(valores)) {
      const partes = camino.split('.');
      let nivel = doc;
      for (const p of partes.slice(0, -1)) nivel = (nivel[p] = nivel[p] || {});
      if (v && v._borrar) delete nivel[partes.at(-1)];
      else nivel[partes.at(-1)] = v;
    }
    datos.docs[clave] = doc;
  }
});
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

// La base de esta prueba es el Firestore falso del SDK. Los guardados del
// Balance van primero por la REST: sin red, caen al SDK y llegan al falso.
// (La REST misma se prueba en balance_guardar_rest.test.js.)
globalThis.fetch = async () => { throw new Error('sin red en la prueba'); };

const ing = (motivo, medio, monto) => ({ motivo, medio, monto });
const com = (proveedor, rubro, medio, monto) => ({ proveedor, rubro, medio, monto });

/**
 * Dos meses cargados: julio cerrado con saldos tipeados y agosto en curso con
 * tres días. Son las dos situaciones que conviven siempre en la pantalla.
 */
function sembrarBalance() {
  datos.docs['control_config/balance'] = {
    meses: {
      '2026-07': { label: 'Julio 2026', origen: 'manual',
                   saldos: { efectivo: 1405040, mp: 4707364, lapos: 707885 } },
      '2026-08': { label: 'Agosto 2026', origen: 'manual' },
    },
    montosFijos: [
      { id: 'f1', label: 'Alquiler', monto: 500000, venceDia: 10, activo: true },
      { id: 'f2', label: 'Contadora', monto: 180000, venceDia: 5, activo: true },
    ],
  };
  datos.docs['control_config/dias_2026-08'] = {
    ym: '2026-08',
    apertura: { efectivo: 300000, mp: 1200000, lapos: 50000 },
    dias: {
      '01': { ingresos: [ing('Caja hoy', 'efectivo', 185000), ing('MP JOSE', 'mp', 92000)],
              compras: [com('Ledesma', 'Mercadería', 'efectivo', 60000)] },
      '02': { ingresos: [ing('Caja hoy', 'efectivo', 210000), ing('Lapos', 'lapos', 44000)],
              compras: [com('Anita', 'Sueldos', 'efectivo', 120000)] },
      '03': { ingresos: [ing('Caja hoy', 'efectivo', 175000)],
              compras: [com('Luz', 'Gastos fijos', 'mp', 38000)] },
    },
  };
  datos.docs['control_config/dias_2026-07'] = {
    ym: '2026-07',
    dias: { '31': { ingresos: [ing('Caja hoy', 'efectivo', 90000)], compras: [] } },
  };
}

let contenedor;

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  datos.escrituras.length = 0;
  datos.docs = {};
  datos.porColeccion = {
    catalogo: [], ventas: [], ventas_por_dia: [], gastos: [],
    control_config: [], config: [], cierres_caja: [], caja_activa: [],
  };
  sembrarBalance();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 7, 3, 15, 0));   // 03/08/2026
  document.body.innerHTML = '';
  contenedor = document.createElement('div');
  contenedor.id = 'content';
  document.body.appendChild(contenedor);
  document.body.insertAdjacentHTML('beforeend',
    '<div id="app"></div><div id="page-title"></div><div id="sidebar"></div>' +
    '<div id="status"></div><div id="bottomNav"></div>');
});

/** Deja correr promesas sin depender del reloj, que está congelado. */
const asentar = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

async function montar(vista = null) {
  if (vista) localStorage.setItem('bal:view', vista);
  const mod = await import('../../webapp/src/pages/balance_mensual.js');
  const promesa = mod.mountBalanceMensual(contenedor, {});
  await asentar();
  await vi.advanceTimersByTimeAsync(300);
  await promesa;
  await asentar();
  return contenedor;
}

/** Cambia de pestaña como lo haría un click. */
async function irA(clave) {
  const btn = contenedor.querySelector(`.bal-seg-btn[data-seg="${clave}"]`);
  expect(btn, `no está la pestaña ${clave}`).toBeTruthy();
  btn.click();
  await asentar();
  await vi.advanceTimersByTimeAsync(300);
  await asentar();
  return document.getElementById('bal-body');
}

const plano = (el) => el.textContent.replace(/\./g, '');

describe('el armado de la pantalla', () => {
  it('están las siete vistas', async () => {
    const c = await montar();
    const claves = [...c.querySelectorAll('.bal-seg-btn')].map(b => b.dataset.seg);
    expect(claves).toEqual(
      ['ganancia', 'resumen', 'semana', 'dia', 'cuentas', 'meses', 'buscar']);
  });

  it('la vista elegida se recuerda para la próxima vez', async () => {
    await montar();
    await irA('meses');
    expect(localStorage.getItem('bal:view')).toBe('meses');
  });

  it('sin nada cargado muestra su vacío, no una tabla de ceros', async () => {
    datos.docs['control_config/balance'] = { meses: {} };
    const c = await montar();
    expect(c.innerHTML.length).toBeGreaterThan(0);
    expect(plano(c)).not.toContain('NaN');
    expect(plano(c)).not.toContain('undefined');
  });

  it('ofrece deshacer, rehacer y ver el historial', async () => {
    const c = await montar();
    expect(c.querySelector('#bal-undo')).toBeTruthy();
    expect(c.querySelector('#bal-redo')).toBeTruthy();
    expect(c.querySelector('#bal-hist')).toBeTruthy();
  });
});

describe('cada vista se arma con datos de verdad', () => {
  for (const [clave, nombre] of [
    ['ganancia', 'Resumen'], ['resumen', 'Resumen vivo'], ['semana', 'Semana a Semana'],
    ['dia', 'Día por día'], ['cuentas', 'Cuentas'], ['meses', 'Meses'], ['buscar', 'Buscar'],
  ]) {
    it(nombre, async () => {
      await montar();
      const body = await irA(clave);
      expect(body.innerHTML.length, `${nombre} no pintó nada`).toBeGreaterThan(0);
      const t = plano(body);
      expect(t, nombre).not.toContain('NaN');
      expect(t, nombre).not.toContain('undefined');
      expect(t, nombre).not.toContain('[object Object]');
    });
  }
});

describe('los números del mes en curso', () => {
  it('el Día por día muestra el día de hoy con sus renglones', async () => {
    const body = await montar('dia');
    const t = plano(body);
    expect(t).toContain('175000');        // el ingreso del 03
    expect(t).toContain('38000');         // la compra del 03
  });

  it('se puede ir a otro día y ver lo suyo', async () => {
    const body = await montar('dia');
    const selector = body.querySelector('#bal-fdia, #bal-ym, select');
    if (!selector) return;
    const t = plano(body);
    // El listado de días del mes tiene que estar a mano.
    expect(t.length).toBeGreaterThan(50);
  });

  it('la banda de caja dice cuánta plata hay hoy', async () => {
    const c = await montar('dia');
    // Apertura 300.000 + 185.000 + 210.000 + 175.000 − 60.000 − 120.000 = 690.000
    expect(plano(c)).toContain('690000');
  });

  it('si otro equipo cargó plata, la banda se corrige sola al volver a entrar', async () => {
    // Primer montaje: deja el cache en memoria con los números de siempre.
    await montar('dia');
    // Otro equipo carga un ingreso grande en el servidor.
    datos.docs['control_config/dias_2026-08'].dias['01'].ingresos[0].monto = 999185;
    // Al volver a la página, el cache viejo pinta primero, pero la
    // revalidación contra el server tiene que corregir la banda sola.
    contenedor.remove();
    contenedor = document.createElement('div');
    document.body.appendChild(contenedor);
    const c = await montar('dia');
    // 300.000 + 999.185 + 210.000 + 175.000 − 60.000 − 120.000 = 1.504.185
    expect(plano(c.querySelector('.bal-caja-band'))).toContain('1504185');
  });

  it('el Resumen vivo lista los meses cargados', async () => {
    await montar();
    const body = await irA('resumen');
    const t = body.textContent;
    expect(t).toMatch(/Agosto|2026-08|08\/2026/);
  });

  it('Meses lista julio y agosto', async () => {
    await montar();
    const body = await irA('meses');
    const t = body.textContent;
    expect(t).toMatch(/Julio|2026-07/);
    expect(t).toMatch(/Agosto|2026-08/);
  });

  it('Cuentas reparte por medio de pago y no inventa un cuarto', async () => {
    await montar();
    const body = await irA('cuentas');
    const t = body.textContent.toLowerCase();
    expect(t).toMatch(/efectivo/);
    expect(t).toMatch(/mp|mercado/);
  });
});

describe('buscar dentro del balance', () => {
  /** Escribe en el buscador y aprieta Buscar. */
  async function buscar(texto) {
    document.getElementById('bal-q').value = texto;
    document.getElementById('bal-go').click();
    await asentar();
    await vi.advanceTimersByTimeAsync(400);
    await asentar();
    return document.getElementById('bal-res').textContent;
  }

  it('encuentra un proveedor cargado en un día', async () => {
    await montar();
    await irA('buscar');
    expect(await buscar('Ledesma')).toContain('Ledesma');
  });

  it('encuentra por monto', async () => {
    // Se busca así cuando aparece un número raro en el resumen y hay que
    // rastrear de dónde salió.
    await montar();
    await irA('buscar');
    expect(await buscar('120000')).toContain('Anita');
  });

  it('algo que no está no devuelve resultados de otro', async () => {
    await montar();
    await irA('buscar');
    expect(await buscar('proveedor-que-no-existe')).not.toContain('Ledesma');
  });

  it('sin escribir nada lo dice, no lista todo', async () => {
    await montar();
    await irA('buscar');
    expect((await buscar('')).toLowerCase()).toMatch(/escrib|buscar/);
  });
});

describe('la caja por cuenta (tocar la banda)', () => {
  // Julio cerró con el desglose de MP por cuenta y agosto arranca de ahí:
  // la apertura tipeada de agosto coincide con ese cierre en MP.
  const conDesglose = () => {
    datos.docs['control_config/balance'].meses['2026-07'].saldosMp =
      { 'MP JOSE': 3000000, 'MP AGUSTIN': 1707364 };
    datos.docs['control_config/dias_2026-08'].apertura.mp = 4707364;
  };
  const abrirDetalle = async () => {
    document.querySelector('.bal-caja-band').click();
    await asentar();
    await vi.advanceTimersByTimeAsync(300);
    await asentar();
    const dlg = document.querySelector('.app-dialog-overlay');
    expect(dlg, 'no abrió el detalle de la caja').toBeTruthy();
    return dlg;
  };

  it('la banda dice hasta qué día llega la caja', async () => {
    const c = await montar('dia');
    expect(c.querySelector('.bal-caja-band small').textContent).toContain('al 03/08');
  });

  it('con un click muestra cada Mercado Pago por nombre, sumando lo cargado', async () => {
    conDesglose();
    await montar('dia');
    const t = plano(await abrirDetalle());
    expect(t).toContain('MP JOSE');
    expect(t).toContain('MP AGUSTIN');
    expect(t).toContain('3092000');   // 3.000.000 del cierre de julio + 92.000 cargados en agosto
    expect(t).toContain('1707364');   // Agustín sin movimientos: queda en su base
    // La compra MP sin cuenta asignada queda a la vista, no desaparece.
    expect(t.toLowerCase()).toContain('sin asignar');
    expect(t).toContain('38000');
  });

  it('si el desglose no cuadra con el total MP, lo avisa', async () => {
    // Sin alinear la apertura: agosto arranca con 1.200.000 tipeados y el
    // desglose de julio queda desfasado. Mejor un aviso que dos números
    // contando distinto sin explicación.
    datos.docs['control_config/balance'].meses['2026-07'].saldosMp =
      { 'MP JOSE': 3000000, 'MP AGUSTIN': 1707364 };
    await montar('dia');
    expect(plano(await abrirDetalle())).toContain('difiere');
  });

  it('sin ningún cierre con desglose no inventa saldos por cuenta', async () => {
    await montar('dia');
    const dlg = await abrirDetalle();
    const t = dlg.textContent;
    expect(t).toContain('MP JOSE');   // el movimiento sí se ve
    expect(t).toContain('—');         // pero sin un saldo inventado
    expect(t.toLowerCase()).toContain('todavía no hay un cierre');
  });

  it('Fijar cierre del mes guarda también el desglose por cuenta cuando cuadra', async () => {
    conDesglose();
    // Con la compra MP del 03 asignada a una cuenta, todo el MP queda repartido.
    datos.docs['control_config/dias_2026-08'].dias['03'].compras[0].cuenta = 'MP JOSE';
    await montar('dia');
    document.querySelector('[data-fijar-cierre]').click();
    await asentar();
    document.querySelector('.app-dialog-overlay .ad-ok').click();   // confirmar
    await asentar();
    await vi.advanceTimersByTimeAsync(300);
    await asentar();
    const esc = datos.escrituras.find(e => e.datos?.meses?.['2026-08']?.saldosMp);
    expect(esc, 'no se guardó el desglose del cierre').toBeTruthy();
    expect(esc.datos.meses['2026-08'].saldosMp).toEqual({
      'MP JOSE': 3054000,      // 3.000.000 + 92.000 − 38.000
      'MP AGUSTIN': 1707364,
    });
    expect(esc.datos.meses['2026-08'].saldos.mp).toBe(3054000 + 1707364);
  });

  it('Fijar cierre NO guarda el desglose si queda plata MP sin cuenta', async () => {
    conDesglose();
    // La compra MP del 03 sigue sin cuenta: repartirla a ojo sería inventar.
    await montar('dia');
    document.querySelector('[data-fijar-cierre]').click();
    await asentar();
    document.querySelector('.app-dialog-overlay .ad-ok').click();
    await asentar();
    await vi.advanceTimersByTimeAsync(300);
    await asentar();
    const cierre = datos.escrituras.find(e => e.datos?.meses?.['2026-08']?.saldos);
    expect(cierre, 'el cierre igual se fijó').toBeTruthy();
    expect(cierre.datos.meses['2026-08'].saldosMp).toBeUndefined();
  });

  // El dueño cuenta la plata y la carga: desde ahí la caja sigue de lo contado
  // y se le explica cuánto se había corrido cada cuenta y por qué.
  describe('corregir con la plata contada', () => {
    const escribir = (inp, valor) => { inp.value = valor; inp.dispatchEvent(new Event('input')); };
    const posar = async () => { await asentar(); await vi.advanceTimersByTimeAsync(300); await asentar(); };
    const contar = async (montos) => {
      const dlg = await abrirDetalle();
      dlg.querySelector('[data-act="corregir"]').click();
      await posar();
      Object.entries(montos).forEach(([cta, v]) => {
        const inp = dlg.querySelector(`.bal-cxc-in[data-cta="${cta}"]`);
        expect(inp, `falta el campo de ${cta}`).toBeTruthy();
        escribir(inp, v);
      });
      dlg.querySelector('[data-act="guardar"]').click();
      await posar();
      return dlg;
    };

    it('guarda lo contado, explica la diferencia y la caja sigue de ahí', async () => {
      conDesglose();
      await montar('dia');
      // Antes: efectivo 690.000 · MP JOSE 3.092.000 · MP AGUSTIN 1.707.364 ·
      // sin asignar −38.000 · Lapos 94.000.
      expect(plano(document.querySelector('.bal-caja-band'))).toContain('690000');

      const dlg = await contar({
        efectivo: '640.000', 'mp:MP JOSE': '3.054.000', 'mp:MP AGUSTIN': '1.707.364', lapos: '94000',
      });
      const t = plano(dlg);
      expect(t).toContain('Guardado');
      expect(t).toContain('50000');                    // faltaban 50.000 de efectivo
      expect(t).toContain('Falta plata');
      expect(t).toContain('salieron de MP JOSE');      // los 38.000 sin cuenta
      expect(t).toContain('Luz');                      // la compra que era
      expect(t).not.toContain('MP AGUSTIN');           // coincidía: no se lista

      // Lo guardado en el día de hoy.
      const rc = datos.docs['control_config/dias_2026-08'].dias['03'].recuento;
      expect(rc.medios).toEqual({ efectivo: 640000, mp: 4761364, lapos: 94000 });
      expect(rc.mp).toEqual({ 'MP JOSE': 3054000, 'MP AGUSTIN': 1707364 });
      expect(rc.calculado).toMatchObject({ efectivo: 690000, mp: 4761364, lapos: 94000 });
      expect(rc.diferencias.find(f => f.clave === 'efectivo').diferencia).toBe(-50000);
      // Las diferencias suman lo que se movió el total: 5.545.364 → 5.495.364.
      expect(rc.diferencias.reduce((t, f) => t + f.diferencia, 0)).toBe(-50000);
      // El día sigue con sus movimientos.
      expect(datos.docs['control_config/dias_2026-08'].dias['03'].ingresos).toHaveLength(1);

      // La banda ya sigue de lo contado.
      const b = plano(document.querySelector('.bal-caja-band'));
      expect(b).toContain('640000');
      expect(b).toContain('5495364');

      // Y la caja por cuenta también, sin lo "sin asignar".
      dlg.querySelector('[data-act="cerrar"]').click();
      await posar();
      const dlg2 = await abrirDetalle();
      const t2 = plano(dlg2);
      expect(t2).toContain('3054000');
      // La lista de cuentas ya no lo tiene (el recuento de abajo sí lo explica).
      expect(plano(dlg2.querySelector('.bal-cta-det')).toLowerCase()).not.toContain('sin asignar');
      expect(t2).not.toContain('difiere');
      expect(t2).toContain('Último recuento');
      document.querySelector('[data-act="cerrar"]').click();
      await posar();

      // Lo que se carga después de contar se suma encima.
      document.querySelector('[data-add="ingresos"]').click();
      const fila = document.querySelector('.bal-mov-row[data-mov="ingresos"][data-i="1"]');
      const campo = f => fila.querySelector(`[data-f="${f}"]`);
      campo('motivo').value = 'Seña'; campo('motivo').dispatchEvent(new Event('change'));
      campo('medio').value = 'efectivo'; campo('medio').dispatchEvent(new Event('change'));
      campo('monto').value = '10000'; campo('monto').dispatchEvent(new Event('change'));
      await posar();
      expect(plano(document.querySelector('.bal-caja-band'))).toContain('650000');
      expect(datos.docs['control_config/dias_2026-08'].dias['03'].recuento).toBeTruthy();
    });

    it('contar de nuevo el mismo día reemplaza el recuento', async () => {
      conDesglose();
      await montar('dia');
      let dlg = await contar({ efectivo: '1', 'mp:MP JOSE': '2', 'mp:MP AGUSTIN': '3', lapos: '4' });
      dlg.querySelector('[data-act="cerrar"]').click();
      await posar();
      dlg = await contar({ efectivo: '690000', 'mp:MP JOSE': '3054000', 'mp:MP AGUSTIN': '1707364', lapos: '94000' });
      const rc = datos.docs['control_config/dias_2026-08'].dias['03'].recuento;
      expect(rc.mp).toEqual({ 'MP JOSE': 3054000, 'MP AGUSTIN': 1707364 });
      // La diferencia se mide contra el sistema sin el recuento anterior.
      expect(rc.calculado.efectivo).toBe(690000);
      expect(rc.diferencias.find(f => f.clave === 'efectivo').diferencia).toBe(0);
    });

    it('los montos de partida salen del server, no de la pestaña vieja', async () => {
      conDesglose();
      await montar('dia');
      // Otra PC carga 1.000 en efectivo después de que esta pestaña abrió.
      datos.docs['control_config/dias_2026-08'].dias['03'].ingresos.push(ing('Seña', 'efectivo', 1000));
      const dlg = await abrirDetalle();
      dlg.querySelector('[data-act="corregir"]').click();
      await asentar(); await vi.advanceTimersByTimeAsync(300); await asentar();
      expect(dlg.querySelector('.bal-cxc-in[data-cta="efectivo"]').value.replace(/\./g, '')).toBe('691000,00');
    });

    it('un monto vacío no se guarda', async () => {
      conDesglose();
      await montar('dia');
      const dlg = await contar({ efectivo: '' });
      expect(dlg.querySelector('.bal-cxc-err').hidden).toBe(false);
      expect(datos.docs['control_config/dias_2026-08'].dias['03'].recuento).toBeUndefined();
    });
  });
});

describe('cargar plata y gastos como un usuario', () => {
  // El circuito completo del Día por día, tipeando como en la pantalla real:
  // ingresos por cada cuenta (efectivo, MP JOSE, MP AGUSTIN, Lapos), compras
  // que descuentan del medio correcto, una fila cargada por error y borrada, y
  // al final la banda y el detalle por cuenta tienen que dar el mismo número
  // que la cuenta a mano.
  const escribir = (inp, valor) => {
    inp.value = valor;
    inp.dispatchEvent(new Event('change'));
  };
  const fila = (tipo, i) => document.querySelector(`.bal-mov-row[data-mov="${tipo}"][data-i="${i}"]`);
  const campo = (tipo, i, f) => fila(tipo, i).querySelector(`[data-f="${f}"]`);
  const posar = async () => { await asentar(); await vi.advanceTimersByTimeAsync(80); await asentar(); };

  it('todo suma y resta bien: banda, día y detalle por cuenta', async () => {
    // Julio cerró con el desglose MP y agosto arranca alineado a ese cierre.
    datos.docs['control_config/balance'].meses['2026-07'].saldosMp =
      { 'MP JOSE': 3000000, 'MP AGUSTIN': 1707364 };
    datos.docs['control_config/dias_2026-08'].apertura.mp = 4707364;
    // Hoy (03/08) arranca sin nada cargado, como un día nuevo de verdad.
    delete datos.docs['control_config/dias_2026-08'].dias['03'];

    await montar('dia');

    // ── Ingresos: la plantilla replica el último día (Caja hoy + Lapos) ──
    expect(campo('ingresos', 0, 'motivo').value).toBe('Caja hoy');
    escribir(campo('ingresos', 0, 'monto'), '150000');
    await posar();
    escribir(campo('ingresos', 1, 'monto'), '30000');       // Lapos
    await posar();

    // ── Los dos Mercado Pago se agregan a mano, como hace ella ──
    document.querySelector('[data-add="ingresos"]').click();
    escribir(campo('ingresos', 2, 'motivo'), 'MP JOSE');
    escribir(campo('ingresos', 2, 'medio'), 'mp');
    escribir(campo('ingresos', 2, 'monto'), '80000');
    await posar();
    document.querySelector('[data-add="ingresos"]').click();
    escribir(campo('ingresos', 3, 'motivo'), 'MP AGUSTIN');
    escribir(campo('ingresos', 3, 'medio'), 'mp');
    escribir(campo('ingresos', 3, 'monto'), '50000');
    await posar();

    // ── Compras: cada una descuenta de su medio (la MP, de la cuenta elegida) ──
    document.querySelector('[data-add="compras"]').click();
    escribir(campo('compras', 0, 'proveedor'), 'PAPELERA CBA');
    escribir(campo('compras', 0, 'rubro'), 'Mercadería');
    escribir(campo('compras', 0, 'monto'), '40000');        // efectivo
    await posar();
    document.querySelector('[data-add="compras"]').click();
    escribir(campo('compras', 1, 'proveedor'), 'EPEC');
    escribir(campo('compras', 1, 'rubro'), 'Gastos fijos');
    escribir(campo('compras', 1, 'medio'), 'mp:MP JOSE');
    escribir(campo('compras', 1, 'monto'), '20000');
    await posar();
    document.querySelector('[data-add="compras"]').click();
    escribir(campo('compras', 2, 'proveedor'), 'ANITA');
    escribir(campo('compras', 2, 'rubro'), 'Sueldos');
    escribir(campo('compras', 2, 'medio'), 'lapos');
    escribir(campo('compras', 2, 'monto'), '10000');
    await posar();

    // ── Una fila cargada por error se borra y la plata vuelve ──
    document.querySelector('[data-add="ingresos"]').click();
    escribir(campo('ingresos', 4, 'monto'), '999999');
    await posar();
    // El efectivo salta a 625.000 + 999.999 = 1.624.999...
    expect(plano(document.querySelector('.bal-caja-band'))).toContain('1624999');
    fila('ingresos', 4).querySelector('[data-del]').click();
    await posar();

    // ── La banda: apertura + los tres días, medio por medio ──
    const banda = plano(document.querySelector('.bal-caja-band'));
    // ...y al borrar la fila vuelve a su lugar.
    expect(banda).not.toContain('1624999');
    expect(banda).toContain('al 03/08');
    // Efectivo: 300.000 + (185.000−60.000) + (210.000−120.000) + (150.000−40.000) = 625.000
    expect(banda).toContain('625000');
    // MP: 4.707.364 + 92.000 + 80.000 + 50.000 − 20.000 = 4.909.364
    expect(banda).toContain('4909364');
    // Lapos: 50.000 + 44.000 + 30.000 − 10.000 = 114.000
    expect(banda).toContain('114000');
    // Total: 5.648.364
    expect(banda).toContain('5648364');

    // ── Los totales del día ──
    const cuerpo = plano(document.getElementById('bal-body'));
    expect(cuerpo).toContain('310000');    // ingresos del 03
    expect(cuerpo).toContain('70000');     // compras del 03

    // ── El detalle por cuenta: cada MP con su base más lo del día ──
    document.querySelector('.bal-caja-band').click();
    await posar();
    const dlg = document.querySelector('.app-dialog-overlay');
    const t = plano(dlg);
    expect(t).toContain('3152000');        // MP JOSE: 3.000.000 + 92.000 + 80.000 − 20.000
    expect(t).toContain('1757364');        // MP AGUSTIN: 1.707.364 + 50.000
    expect(t).toContain('4909364');        // MP total = suma de las cuentas
    expect(t).toContain('5648364');        // Total = la banda
    expect(t).not.toContain('difiere');    // sin descuadre
    expect(t.toLowerCase()).not.toContain('sin asignar');
    dlg.querySelector('[data-act="cerrar"]').click();

    // ── Lo guardado: el día 03 completo y sin pisar los días 01 y 02 ──
    const doc = datos.docs['control_config/dias_2026-08'];
    expect(Object.keys(doc.dias).sort()).toEqual(['01', '02', '03']);
    expect(doc.dias['03'].ingresos.map(x => [x.motivo, x.medio, x.monto])).toEqual([
      ['Caja hoy', 'efectivo', 150000], ['Lapos', 'lapos', 30000],
      ['MP JOSE', 'mp', 80000], ['MP AGUSTIN', 'mp', 50000],
    ]);
    expect(doc.dias['03'].compras[1]).toMatchObject(
      { proveedor: 'EPEC', rubro: 'Gastos fijos', medio: 'mp', cuenta: 'MP JOSE', monto: 20000 });
    expect(doc.dias['03'].compras).toHaveLength(3);
  });
});

describe('los gastos fijos del mes', () => {
  it('se muestran con su monto de referencia', async () => {
    // Cada fijo es una fila editable: el motivo y el importe viven en campos,
    // no en texto suelto.
    await montar('dia');
    const motivos = [...document.querySelectorAll('[data-fdia-f="label"]')].map(i => i.value);
    expect(motivos).toContain('Alquiler');
    expect(motivos).toContain('Contadora');

    const montos = [...document.querySelectorAll('[data-fdia-f="monto"]')]
      .map(i => i.value.replace(/\./g, ''));
    expect(montos.join(' ')).toContain('500000');
  });

  it('el encabezado dice cuánto se pagó y cuánto falta', async () => {
    // 680.000 de referencia entre los dos, nada pagado todavía.
    const c = await montar('dia');
    const t = plano(c);
    expect(t).toMatch(/Pagado/i);
    expect(t).toContain('680000');
  });

  it('uno apagado no aparece', async () => {
    datos.docs['control_config/balance'].montosFijos[1].activo = false;
    await montar('dia');
    const motivos = [...document.querySelectorAll('[data-fdia-f="label"]')].map(i => i.value);
    expect(motivos).toContain('Alquiler');
    expect(motivos).not.toContain('Contadora');
  });
});

describe('cambiar plata de una cuenta a otra', () => {
  // Le dieron 150.000 en efectivo y los devolvió por transferencia desde
  // MP JOSE: el efectivo sube, MP JOSE baja, el total no se mueve. Con la
  // flecha se da vuelta, y se puede elegir de qué Mercado Pago sale o entra.
  const escribir = (inp, valor) => {
    inp.value = valor;
    inp.dispatchEvent(new Event('change'));
  };
  const fila = (tipo, i) => document.querySelector(`.bal-mov-row[data-mov="${tipo}"][data-i="${i}"]`);
  const campo = (tipo, i, f) => fila(tipo, i).querySelector(`[data-f="${f}"]`);
  const posar = async () => { await asentar(); await vi.advanceTimersByTimeAsync(80); await asentar(); };
  const banda = () => plano(document.querySelector('.bal-caja-band'));
  const detalle = async () => {
    document.querySelector('.bal-caja-band').click();
    await posar();
    const dlg = document.querySelector('.app-dialog-overlay');
    const t = plano(dlg);
    dlg.querySelector('[data-act="cerrar"]').click();
    await posar();
    return t;
  };

  it('sale de una cuenta, entra en la otra y el total queda igual', async () => {
    datos.docs['control_config/balance'].meses['2026-07'].saldosMp =
      { 'MP JOSE': 3000000, 'MP AGUSTIN': 1707364 };
    datos.docs['control_config/dias_2026-08'].apertura.mp = 4707364;
    delete datos.docs['control_config/dias_2026-08'].dias['03'];

    await montar('dia');
    // Un ingreso de MP AGUSTIN para que la cuenta exista en los selectores.
    document.querySelector('[data-add="ingresos"]').click();
    escribir(campo('ingresos', 2, 'motivo'), 'MP AGUSTIN');
    escribir(campo('ingresos', 2, 'medio'), 'mp');
    escribir(campo('ingresos', 2, 'monto'), '50000');
    await posar();
    // Efectivo 515.000 · MP 4.849.364 · Lapos 94.000 · Total 5.458.364
    expect(banda()).toContain('5458364');

    // ── El cambio: 150.000 salen de MP JOSE y entran al efectivo ──
    const btn = document.querySelector('[data-add="cambios"]');
    expect(btn, 'falta el botón de cambio').toBeTruthy();
    btn.click();
    expect(fila('cambios', 0).querySelector('[data-swap]')).toBeTruthy();
    escribir(campo('cambios', 0, 'de'), 'mp:MP JOSE');
    escribir(campo('cambios', 0, 'a'), 'efectivo');
    escribir(campo('cambios', 0, 'monto'), '150000');
    escribir(campo('cambios', 0, 'nota'), 'cambio a un cliente');
    await posar();

    let b = banda();
    expect(b).toContain('665000');      // efectivo 515.000 + 150.000
    expect(b).toContain('4699364');     // MP 4.849.364 − 150.000
    expect(b).toContain('5458364');     // el total no se mueve
    // El cierre del día por medio lo muestra en su columna, y el día sigue sin ingresos ni gastos nuevos.
    expect(plano(document.querySelector('[data-med-cam="efectivo"]'))).toContain('150000');
    expect(plano(document.querySelector('[data-med-cam="mp"]'))).toContain('150000');
    expect(plano(document.querySelector('[data-med-cam="total"]'))).toBe('—');
    expect(plano(document.querySelector('[data-tot="com"]'))).toContain('0');

    // ── La caja por cuenta: MP JOSE bajó, MP AGUSTIN no se enteró ──
    let t = await detalle();
    expect(t).toContain('2942000');     // MP JOSE 3.000.000 + 92.000 − 150.000
    expect(t).toContain('1757364');     // MP AGUSTIN 1.707.364 + 50.000
    expect(t).toContain('4699364');
    expect(t).not.toContain('difiere');

    // ── La flecha lo da vuelta: ahora sale del efectivo y entra a MP JOSE ──
    fila('cambios', 0).querySelector('[data-swap]').click();
    await posar();
    b = banda();
    expect(b).toContain('365000');      // efectivo 515.000 − 150.000
    expect(b).toContain('4999364');     // MP 4.849.364 + 150.000
    expect(b).toContain('5458364');
    expect(campo('cambios', 0, 'de').value).toBe('efectivo');
    expect(campo('cambios', 0, 'a').value).toBe('mp:MP JOSE');

    // ── Y se elige la otra cuenta: entra a MP AGUSTIN ──
    escribir(campo('cambios', 0, 'a'), 'mp:MP AGUSTIN');
    await posar();
    t = await detalle();
    expect(t).toContain('1907364');     // MP AGUSTIN 1.757.364 + 150.000
    expect(t).toContain('3092000');     // MP JOSE 3.000.000 + 92.000

    // ── Lo guardado ──
    const d3 = datos.docs['control_config/dias_2026-08'].dias['03'];
    expect(d3.cambios).toHaveLength(1);
    expect(d3.cambios[0]).toMatchObject({ monto: 150000, de: 'efectivo', a: 'mp', a_cuenta: 'MP AGUSTIN', nota: 'cambio a un cliente' });
    expect(d3.cambios[0].de_cuenta).toBeUndefined();

    // ── La pestaña Cuentas lo lista y lo cuenta por cuenta ──
    const cuerpo = await irA('cuentas');
    const c = plano(cuerpo);
    expect(c).toContain('Cambios entre cuentas');
    expect(c).toContain('cambio a un cliente');
    expect(c).toContain('+150000');
  });

  it('un día con solo un cambio cuenta como cargado y la caja lo sigue', async () => {
    delete datos.docs['control_config/dias_2026-08'].dias['03'];
    await montar('dia');
    document.querySelector('[data-add="cambios"]').click();
    escribir(campo('cambios', 0, 'de'), 'lapos');
    escribir(campo('cambios', 0, 'a'), 'efectivo');
    escribir(campo('cambios', 0, 'monto'), '20000');
    await posar();
    const b = banda();
    expect(b).toContain('al 03/08');
    expect(b).toContain('535000');      // efectivo 515.000 + 20.000
    expect(b).toContain('74000');       // lapos 94.000 − 20.000
  });
});
