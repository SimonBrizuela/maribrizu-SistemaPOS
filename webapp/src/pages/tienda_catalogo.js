/**
 * Catálogo de la tienda online.
 *
 * Desde acá se decide qué sale a la web y cómo se ve. Todo lo que se guarda son
 * campos `tienda_*` dentro del mismo producto del catálogo, así que el POS no
 * se entera de nada y el sync los respeta.
 *
 * La división es la que importa: el precio, el stock y las variedades salen del
 * catálogo del POS y no se editan acá — son los mismos números con los que se
 * cobra en el mostrador, y tener dos lugares donde cambiarlos termina con la
 * web vendiendo a un precio y la caja cobrando otro. Lo que se decide acá es la
 * vidriera: qué se publica, cómo se llama, con qué foto, si se ofrece el rollo
 * entero y qué colores se muestran.
 *
 * El estado de publicación se calcula con las mismas reglas que usa el sync
 * (`tienda_espejo.js`), no leyendo la tienda: leerla serían 2.300 lecturas cada
 * vez que se abre esta pantalla. Como cada cambio se espeja al instante, lo que
 * se ve acá es lo que hay publicado.
 */
import { collection, doc, getDocs, orderBy, query } from 'firebase/firestore';
import { getCached, peekCacheValue, setCacheValue } from '../cache.js';
import { onStoreChange } from '../store.js';
import { leerDocRapido } from '../config.js';
import { alertDialog, escHtml, verFotoGrande } from '../components/dialogs.js';
import {
  espejar, motivoDeNoPublicar, medidasDe, nombreBonito, normalizar,
  subirFoto, borrarFoto, actualizarDoc,
  programarRecuentoDeRubros, usarCatalogoParaRecontar,
} from '../tienda_espejo.js';
import { sugerirGrupo, restoDeNombre } from '../tienda_grupos.js';
import {
  ponerDePortada, moverFoto, quitarFoto, desvincularFoto, vincularFoto,
  fotoDeVariedad, limpiarAjustes, fotosHuerfanas, variedadesDeFoto,
} from '../tienda_galeria.js';
import '../styles/tienda.css';

const POR_TANDA = 60;

// Cada filtro es una lista para TRABAJAR, no un corte del catálogo entero: la
// pregunta que contesta esta pantalla es "qué le falta a la tienda", y para eso
// "sin foto" son los que ya están publicados y "sin stock" los que volverían
// solos con reponerlos. Los números al lado de cada uno evitan que la tarjeta
// de arriba y la lista de abajo parezcan contradecirse.
// Esta pantalla trabaja sobre lo que TIENE STOCK, que es lo único que puede
// estar en la vidriera. Un producto sin stock no se gestiona desde acá: cuando
// llega la mercadería y el POS le carga el stock, se publica solo. Tenerlos
// mezclados eran 6.600 renglones que nadie iba a tocar tapando los 500 que sí.
//
// Igual quedan a un clic en "Sin stock", para el caso de querer dejarle la foto
// y el nombre listos antes de que llegue.
const FILTROS = [
  { clave: 'todos',      texto: 'Con stock' },
  { clave: 'publicados', texto: 'En la tienda' },
  { clave: 'ocultos',    texto: 'Fuera de la tienda' },
  { clave: 'destacados', texto: 'Destacados' },
  { clave: 'sin_foto',   texto: 'Sin foto' },
  { clave: 'sin_stock',  texto: 'Sin stock' },
];

let _db = null;
let _productos = [];
let _rubrosHabilitados = [];
let _subExcluidos = {};
let _filtro = 'todos';
let _rubro = '';
let _busqueda = '';
let _mostrando = POR_TANDA;
let _storeUnsub = null;
let _refrescoTimer = null;

/* ── Lectura del catálogo ─────────────────────────────────────────────────── */

/**
 * Lo que esta pantalla necesita de cada producto, ya masticado.
 *
 * Se calcula una vez y no en cada pintado: son casi ocho mil productos y
 * `medidasDe` recorre las variedades de cada uno.
 */
function preparar(datos, rubrosHabilitados, subExcluidos = null) {
  const medidas = medidasDe(datos);
  const motivo = motivoDeNoPublicar(datos, rubrosHabilitados, subExcluidos);
  const imagenes = Array.isArray(datos.tienda_imagenes) ? datos.tienda_imagenes.filter(Boolean) : [];

  return {
    id: datos.doc_id,
    datos,
    nombre: String(datos.tienda_nombre || '').trim() || nombreBonito(datos.nombre),
    nombreCatalogo: String(datos.nombre || ''),
    rubro: String(datos.rubro || '').trim().toUpperCase(),
    codigo: String(datos.codigo || ''),
    marca: String(datos.marca || '').trim(),
    interruptor: datos.tienda_publicar === true ? 'si'
               : datos.tienda_publicar === false ? 'no' : 'auto',
    destacado: datos.tienda_destacado === true,
    // El grupo de tamaños: en la tienda los miembros salen como UNA sola
    // publicación y el tamaño se elige adentro de la ficha.
    grupo: String(datos.tienda_grupo || '').trim(),
    tamano: String(datos.tienda_tamano || '').trim(),
    imagenes,
    medidas,
    motivo,
    publicado: motivo === null,
    buscable: normalizar([datos.nombre, datos.tienda_nombre, datos.tienda_grupo,
                          datos.marca, datos.codigo]
      .filter(Boolean).join(' ')),
  };
}

function prepararTodos(catalogo, habilitados, subExcluidos = null) {
  return (catalogo || [])
    .filter(d => d && d.doc_id)
    // Documentos viejos guardaron un `doc_id` numérico que pisa el de
    // Firestore; el resto del panel lo normaliza igual.
    .map(d => preparar(typeof d.doc_id === 'string' ? d : { ...d, doc_id: String(d.doc_id) },
                       habilitados, subExcluidos))
    .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
}

/**
 * Qué rubros salen a la tienda y qué subrubros quedaron afuera, como los
 * guardó Configuración. Configuración pone acá el valor recién guardado
 * (`setCacheValue`), así esta pantalla no arranca con la lista de antes.
 */
async function leerPublicacionDeLaTienda(db) {
  return getCached('tienda:publicacion', async () => {
    // Cache-first: un getDoc suelto al server queda encolado detrás de los
    // listeners grandes del store, y este doc gatea el pintado de la pantalla.
    // Estricto: con `{}` por una lectura fallida todo se veía "fuera de la
    // tienda" durante un minuto.
    const datos = await leerDocRapido(doc(db, 'tienda_config', 'publicacion'),
                                      { etiqueta: 'tienda_config/publicacion', vacio: {}, estricto: true });
    const lista = datos?.rubros;
    const excluidos = datos?.subrubros_excluidos;
    return {
      rubros: Array.isArray(lista) ? lista.map(r => String(r).trim().toUpperCase()) : [],
      // Sin los subrubros excluidos esta pantalla daba por publicado lo que
      // el sync saca, y cualquier guardado (una foto, un nombre) lo volvía a
      // subir a la tienda hasta la corrida siguiente.
      subrubrosExcluidos: excluidos && typeof excluidos === 'object' ? excluidos : {},
    };
  }, { ttl: 60000, memOnly: true });
}

/* ── Pintado ──────────────────────────────────────────────────────────────── */

function pesos(n) {
  return '$' + Math.round(Number(n) || 0).toLocaleString('es-AR');
}

/**
 * El rubro y la búsqueda elegidos, que valen para TODA la pantalla y no solo
 * para la lista: la tarjeta del resumen, los chips de los filtros y los
 * renglones cuentan siempre sobre el mismo recorte.
 */
function enElRecorte(p, texto) {
  if (_rubro && p.rubro !== _rubro) return false;
  if (texto && !p.buscable.includes(texto)) return false;
  return true;
}

/**
 * Lo que la pantalla tiene entre manos: lo que puede estar en la vidriera
 * (tiene stock, o ya está publicado) dentro del rubro y la búsqueda elegidos,
 * sin mirar el filtro.
 *
 * Es la base de los dos lugares que muestran números, y por eso es una sola.
 * Eligiendo Mercería la tarjeta de arriba seguía diciendo "2.480 en la tienda"
 * mientras el chip pegado abajo decía "En la tienda 96": la misma etiqueta con
 * dos valores, uno encima del otro, sin nada que aclarara que uno era del
 * catálogo entero.
 */
function enFoco() {
  const texto = normalizar(_busqueda.trim());
  return _productos.filter(p => (p.medidas.stock > 0 || p.publicado)
                             && enElRecorte(p, texto));
}

function visibles() {
  const texto = normalizar(_busqueda.trim());

  return _productos.filter(p => {
    // Sin stock queda fuera de todo salvo de su propio filtro: no es parte del
    // mundo de la tienda hasta que llegue la mercadería.
    const conStock = p.medidas.stock > 0 || p.publicado;
    if (_filtro === 'sin_stock') {
      if (conStock) return false;
    } else if (!conStock) {
      return false;
    }
    if (!enElRecorte(p, texto)) return false;
    if (_filtro === 'publicados' && !p.publicado) return false;
    if (_filtro === 'ocultos' && p.publicado) return false;
    if (_filtro === 'destacados' && !p.destacado) return false;
    // "Sin foto": los que ya están en la vidriera saliendo con el cuadrito
    // gris. Es la lista con la que alguien se sienta a sacar fotos.
    if (_filtro === 'sin_foto' && (p.imagenes.length || !p.publicado)) return false;
    return true;
  });
}

function fila(p) {
  const foto = p.imagenes[0]
    ? `<img class="tienda-foto" src="${escHtml(p.imagenes[0])}" alt="" loading="lazy">`
    : `<div class="tienda-foto tienda-foto--falta"><span class="material-icons">image_not_supported</span></div>`;

  const etiquetas = [];
  if (p.grupo) {
    etiquetas.push(`<span class="tienda-etiqueta grupo"><span class="material-icons">straighten</span>${
      escHtml(p.grupo)}${p.tamano ? ` · ${escHtml(p.tamano)}` : ''}</span>`);
  }
  if (p.destacado) {
    etiquetas.push('<span class="tienda-etiqueta destacado"><span class="material-icons">star</span>Destacado</span>');
  }
  if (!p.imagenes.length) {
    etiquetas.push('<span class="tienda-etiqueta sinfoto">Sin foto</span>');
  }
  if (!p.publicado) {
    etiquetas.push(`<span class="tienda-etiqueta oculto">${escHtml(p.motivo)}</span>`);
  } else if (p.interruptor === 'si') {
    etiquetas.push('<span class="tienda-etiqueta publicado">Forzado</span>');
  }

  const variedades = p.medidas.variedades.length
    ? ` · ${p.medidas.variedades.length} variedades`
    : '';
  // Cuántas fotos tiene, cuando son más de una: dice de un vistazo a qué
  // producto le falta galería sin abrirlo.
  const fotos = p.imagenes.length > 1 ? ` · ${p.imagenes.length} fotos` : '';
  const pack = p.medidas.precio_pack
    ? ` · ${escHtml(p.medidas.pack_nombre)} ${pesos(p.medidas.precio_pack)}`
    : '';

  return `
    <div class="tienda-fila ${p.publicado ? '' : 'oculto'}" data-id="${escHtml(p.id)}">
      ${foto}
      <div style="min-width:0">
        <div class="tienda-nombre">${escHtml(p.nombre)}</div>
        <div class="tienda-sub">
          ${escHtml(p.rubro || 'sin rubro')}${escHtml(variedades)}${escHtml(fotos)}${pack}
        </div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:4px">${etiquetas.join('')}</div>
      </div>
      <div class="tienda-precio">
        ${pesos(p.medidas.precio)}
        <div class="tienda-sub" style="text-align:right">
          ${p.medidas.unidad === 'metro' ? 'por metro' : 'c/u'}
        </div>
      </div>
      <div class="tienda-stock ${p.medidas.stock > 0 ? '' : 'cero'}">
        ${p.medidas.stock > 0 ? `${p.medidas.stock} en stock` : 'sin stock'}
      </div>
      <div style="display:flex;justify-content:flex-end">
        <button class="tienda-switch" data-accion="interruptor"
                aria-checked="${p.publicado}" title="Publicar o sacar de la tienda"></button>
      </div>
    </div>`;
}

function pintarLista() {
  const caja = document.getElementById('tiendaLista');
  if (!caja) return;

  const lista = visibles();
  const tanda = lista.slice(0, _mostrando);

  if (!tanda.length) {
    caja.innerHTML = `
      <div class="empty-state">
        <span class="material-icons">search_off</span>
        <p>Ningún producto coincide con el filtro.</p>
      </div>`;
    return;
  }

  caja.innerHTML = tanda.map(fila).join('')
    + (lista.length > tanda.length
        ? `<button class="pc-btn" id="tiendaMas" style="margin:6px auto;padding:10px 22px">
             Mostrar ${Math.min(POR_TANDA, lista.length - tanda.length)} más
             <span style="color:var(--text-muted);font-weight:500">
               (${lista.length - tanda.length} restantes)</span>
           </button>`
        : '');
}

function pintarResumen() {
  const caja = document.getElementById('tiendaResumen');
  if (!caja) return;

  // Casi todos estos números tienen su gemelo en los chips de abajo, que están
  // pegados y con la misma etiqueta: "en la tienda" con "En la tienda",
  // "publicados sin foto" con "Sin foto", "destacados" con "Destacados", "con
  // stock" con "Con stock". Se cuentan sobre la misma base para que digan lo
  // mismo; contarlos distinto (acá el catálogo entero, abajo el rubro elegido)
  // era la misma palabra con dos valores y ninguno de los dos creíble.
  //
  // Por eso los destacados salen de la base y no de los publicados: el chip los
  // cuenta así, y un destacado que hoy no sale (le falta la foto) igual está
  // marcado.
  const base = enFoco();
  const publicados = base.filter(p => p.publicado);
  const sinFoto = publicados.filter(p => !p.imagenes.length).length;
  const destacados = base.filter(p => p.destacado).length;
  const excluidos = base.filter(p => p.interruptor === 'no').length;

  const dato = (n, texto, alerta = false) => `
    <div class="tienda-dato ${alerta ? 'alerta' : ''}">
      <b>${n.toLocaleString('es-AR')}</b><span>${texto}</span>
    </div>`;

  caja.innerHTML = [
    dato(publicados.length, 'en la tienda'),
    dato(sinFoto, 'publicados sin foto', sinFoto > 0),
    dato(destacados, 'destacados', destacados === 0),
    dato(excluidos, 'sacados a mano'),
    dato(base.length, 'con stock'),
  ].join('');
}

/** Cuántos productos trae cada filtro, con el rubro y la búsqueda ya aplicados. */
function cuantosPor(clave) {
  const guardado = _filtro;
  _filtro = clave;
  const n = visibles().length;
  _filtro = guardado;
  return n;
}

function pintarContadores() {
  document.querySelectorAll('#tiendaFiltros [data-filtro]').forEach(boton => {
    boton.classList.toggle('active', boton.dataset.filtro === _filtro);
    // El número al lado de cada filtro evita la pregunta de "¿por qué acá dice
    // 220 y abajo 7.380?": se ve lo que va a traer antes de tocarlo.
    const texto = (FILTROS.find(f => f.clave === boton.dataset.filtro) || {}).texto || '';
    boton.innerHTML = `${escHtml(texto)} <span class="pc-btn__n">${
      cuantosPor(boton.dataset.filtro).toLocaleString('es-AR')}</span>`;
  });
}

/* ── Guardar ──────────────────────────────────────────────────────────────── */

/**
 * Guarda y vuelve a preparar el producto en memoria.
 *
 * No se recarga el catálogo entero: el store ya lo tiene y el snapshot va a
 * llegar solo. Se actualiza la fila para que el cambio se vea en el momento en
 * vez de esperar el rebote de Firestore. Con `p.datos` en la mano tampoco hace
 * falta releer el producto para espejarlo: en esta webapp una lectura suelta
 * por el SDK puede tardar más de un minuto.
 *
 * El catálogo y el espejo se escriben en dos pasos, y no con el atajo
 * `guardarYEspejar`, a propósito: ese escribe el catálogo primero y espeja
 * después, así que un espejado que falla (la REST vuelve 4xx) tiraba el error
 * con el catálogo YA cambiado y esta pantalla se quedaba mostrando lo viejo.
 * Con las fotos eso terminaba en un borrado de verdad: al cerrar el editor, la
 * limpieza de huérfanas comparaba contra la lista de fotos vieja y sacaba de
 * Storage una que el catálogo sí referencia, o sea un cuadrito roto en la
 * ficha. Separados, la memoria refleja lo que quedó escrito y el error sigue
 * subiendo igual para que quien llama lo muestre.
 */
async function guardar(p, cambios) {
  const estabaPublicado = p.publicado;
  const t0 = performance.now();

  try {
    if (Object.keys(cambios || {}).length) {
      await actualizarDoc(_db, 'catalogo', p.id, cambios);
    }
  } catch (err) {
    // Un error de escritura no dice si el documento quedó escrito o no: un
    // corte después del commit llega igual que un rechazo. Queda marcado para
    // que nadie borre fotos comparando contra un estado que no se puede
    // afirmar.
    p.sinConfirmar = true;
    throw err;
  }

  // Desde acá el catálogo ya tiene los cambios: la fila y el editor abierto los
  // toman pase lo que pase con el espejo.
  Object.entries(cambios || {}).forEach(([clave, valor]) => {
    if (valor === undefined) delete p.datos[clave];
    else p.datos[clave] = valor;
  });
  refrescarEnMemoria(p);

  const t1 = performance.now();
  const resultado = await espejar(_db, p.id, p.datos, _rubrosHabilitados, _subExcluidos);
  console.info(`[tienda] guardar ${p.id}: catálogo ${Math.round(t1 - t0)} ms`
    + ` · espejo ${Math.round(performance.now() - t1)} ms`);

  // Entró o salió de la tienda, o cambió de grupo: el conteo de la portada
  // (rubros y subrubros con cuántos hay) se rehace en unos segundos.
  if (resultado.publicado !== estabaPublicado || 'tienda_grupo' in cambios) {
    programarRecuentoDeRubros(_db);
  }

  return resultado;
}

/**
 * Vuelve a masticar el producto con lo que quedó en `p.datos`, sobre el MISMO
 * objeto en vez de reemplazarlo en la lista.
 *
 * La fila del listado, el editor abierto y el armador de grupos se quedan con
 * esta referencia: cambiarla por una copia nueva los dejaba mirando el estado
 * de antes de guardar (la lista de fotos vieja, el grupo viejo) hasta cerrar y
 * volver a abrir.
 */
function refrescarEnMemoria(p) {
  Object.assign(p, preparar(p.datos, _rubrosHabilitados, _subExcluidos));
  const i = _productos.findIndex(x => x.id === p.id);
  if (i !== -1) _productos[i] = p;
}

/* ── Avisos que ve el cliente ──────────────────────────────────────────────── */

// Los avisos guardados pasan por la memoria compartida del panel, igual que la
// lista de rubros publicados: el guardado siembra acá lo que acaba de escribir.
const CLAVE_AVISOS = 'tienda:avisos';

/** Lo que hay hoy en `tienda_config/avisos`, en la forma que usa el diálogo. */
async function leerAvisosGuardados(db) {
  return getCached(CLAVE_AVISOS, async () => {
    // Cache primero y revalidación atrás: un getDoc directo acá dejaba el
    // botón "Avisos" mudo hasta un minuto, encolado detrás de los listeners.
    // Estricto: si no se pudo leer falla, en vez de abrir el diálogo vacío.
    // "Guardar" reemplaza los dos mapas enteros: con una lectura fallida
    // borraba todos los avisos.
    const d = await leerDocRapido(doc(db, 'tienda_config', 'avisos'),
                                  { etiqueta: 'tienda_config/avisos', vacio: {}, estricto: true }) || {};
    return {
      rubros: d.rubros && typeof d.rubros === 'object' ? d.rubros : {},
      subrubros: d.subrubros && typeof d.subrubros === 'object' ? d.subrubros : {},
    };
  }, { ttl: 60000, memOnly: true });
}

/**
 * Los avisos son lo que el local necesita que el cliente lea ANTES de comprar:
 * "mercería no tiene cambio ni devolución", "las telas se cortan a pedido".
 *
 * Se cargan por rubro entero, que es como se piensan en el mostrador, y quedan
 * en un solo documento (`tienda_config/avisos`) que la tienda lee de una. Un
 * producto puede tener el suyo propio desde su editor, y ese le gana al del
 * rubro: lo específico manda.
 */
async function abrirAvisos(db, rubros) {
  let guardados = { rubros: {}, subrubros: {} };
  try {
    guardados = await leerAvisosGuardados(db);
  } catch (e) {
    console.warn('avisos: no se pudieron leer', e?.message || e);
  }

  document.querySelector('.avisos-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay avisos-overlay';
  overlay.innerHTML = `
    <div class="modal" style="max-width:640px;width:100%">
      <div class="modal-header">
        <h3 style="margin:0;font-size:16px">Avisos para el cliente</h3>
        <button class="avisos-cerrar" style="background:none;border:none;cursor:pointer;color:var(--text-muted)">
          <span class="material-icons">close</span>
        </button>
      </div>
      <div style="padding:0 20px 8px;color:var(--text-muted);font-size:12.5px;line-height:1.5">
        Lo que escribas acá aparece en la ficha de cada producto del rubro, arriba
        del botón de agregar, y en el pedido. Dejalo vacío para no mostrar nada.
      </div>
      <div style="padding:8px 20px 20px;max-height:56vh;overflow:auto;display:flex;flex-direction:column;gap:12px">
        ${rubros.map(r => `
          <label style="display:block">
            <span style="font-size:12px;font-weight:700;color:var(--text-muted);
                         text-transform:uppercase;letter-spacing:.4px">${escHtml(nombreBonito(r))}</span>
            <input type="text" data-aviso-rubro="${escHtml(r)}" maxlength="160"
                   value="${escHtml(guardados.rubros?.[r] || '')}"
                   placeholder="Sin aviso"
                   style="width:100%;margin-top:4px;padding:9px 11px;border:1.5px solid var(--border);
                          border-radius:8px;font-size:13px;box-sizing:border-box">
          </label>`).join('')}
      </div>
      <div style="padding:12px 20px;border-top:1px solid var(--border);display:flex;
                  justify-content:flex-end;gap:8px;background:var(--surface-2)">
        <button class="pc-btn avisos-cancelar">Cancelar</button>
        <button class="btn-primary avisos-guardar">Guardar avisos</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const cerrar = () => overlay.remove();
  overlay.querySelector('.avisos-cerrar').addEventListener('click', cerrar);
  overlay.querySelector('.avisos-cancelar').addEventListener('click', cerrar);
  // Seleccionar texto de un campo y soltar el mouse afuera también dispara
  // "click" en el overlay: sin este control, cerraba el diálogo solo por
  // marcar texto.
  let avisosBajoPropio = false;
  overlay.addEventListener('mousedown', ev => { avisosBajoPropio = ev.target === overlay; });
  overlay.addEventListener('click', ev => { if (ev.target === overlay && avisosBajoPropio) cerrar(); });

  overlay.querySelector('.avisos-guardar').addEventListener('click', async ev => {
    const boton = ev.currentTarget;
    boton.disabled = true;
    boton.textContent = 'Guardando…';
    const nuevos = {};
    overlay.querySelectorAll('[data-aviso-rubro]').forEach(inp => {
      const texto = inp.value.trim();
      if (texto) nuevos[inp.dataset.avisoRubro] = texto;
    });
    try {
      // Los dos mapas se reemplazan enteros: así un aviso que se borró del
      // campo se va de verdad (con merge profundo quedaba la clave vieja).
      const documento = { rubros: nuevos, subrubros: guardados.subrubros || {} };
      await actualizarDoc(db, 'tienda_config', 'avisos', documento, { crearSiFalta: true });
      // La escritura fue por REST y nadie escucha este documento: el cache del
      // SDK sigue con la versión de antes. Sin sembrar lo recién guardado, la
      // segunda vez que se abría el diálogo en la misma sesión mostraba los
      // avisos previos al guardado, y si ahí se corregía uno y se guardaba, lo
      // que no se retipeó volvía atrás.
      setCacheValue(CLAVE_AVISOS, documento);
      cerrar();
      avisar(`${Object.keys(nuevos).length} rubro(s) con aviso`);
    } catch (e) {
      boton.disabled = false;
      boton.textContent = 'Guardar avisos';
      alertDialog({ title: 'No se pudo guardar', message: escHtml(e?.message || String(e)), type: 'error' });
    }
  });
}

/* ── Grupos de tamaños ─────────────────────────────────────────────────────
 * El mismo producto cargado como "Cierre Común 10 cm", "12 cm", "14 cm"… sale
 * en la tienda como UNA publicación: la card muestra el grupo y el cliente
 * elige el tamaño adentro de la ficha. Acá se arma el grupo: se tildan los
 * productos, el nombre y las etiquetas se proponen solos desde los nombres
 * (tienda_grupos.js), y todo queda en campos `tienda_*` del catálogo.
 */

function cerrarGrupoEditor() {
  const previo = document.querySelector('.tienda-overlay[data-grupo-editor]');
  if (!previo) return;
  if (previo._alTeclado) document.removeEventListener('keydown', previo._alTeclado);
  previo.remove();
}

/**
 * El editor de UN grupo.
 *
 * @param {string|null} nombreGrupo  grupo existente a editar, o null para nuevo
 * @param {object|null} semilla      producto con el que arranca un grupo nuevo
 * @param {Function|null} alGuardar  se llama después de guardar bien
 */
function abrirGrupo(nombreGrupo = null, semilla = null, alGuardar = null) {
  cerrarGrupoEditor();

  let miembros = nombreGrupo ? _productos.filter(x => x.grupo === nombreGrupo) : [];
  if (semilla && !miembros.some(x => x.id === semilla.id)) {
    miembros = [...miembros, _productos.find(x => x.id === semilla.id) || semilla];
  }

  // La propuesta: el nombre del grupo y la etiqueta de cada tamaño salen de lo
  // que los nombres comparten. Lo ya guardado no se pisa.
  const sugerido = sugerirGrupo(miembros.map(x => x.nombre));
  let nombre = nombreGrupo || sugerido.grupo;
  const tamanos = {};
  miembros.forEach((x, i) => {
    tamanos[x.id] = x.tamano || sugerido.tamanos[i] || '';
  });

  const capa = document.createElement('div');
  capa.className = 'tienda-overlay';
  capa.setAttribute('data-grupo-editor', '');
  capa.innerHTML = `
    <div class="tienda-editor" style="max-width:680px" role="dialog" aria-modal="true">
      <header>
        <div style="min-width:0;flex:1">
          <h3>${nombreGrupo ? 'Grupo de tamaños' : 'Nuevo grupo de tamaños'}</h3>
          <p>El grupo sale en la tienda como una sola publicación; el cliente
             elige el tamaño adentro de la ficha.</p>
        </div>
        <button class="pc-btn" data-accion="cerrar" style="padding:6px 10px">
          <span class="material-icons">close</span>
        </button>
      </header>
      <div class="cuerpo">
        <div class="tienda-campo">
          <label>Cómo se llama en la tienda</label>
          <input type="text" id="grNombre" maxlength="90" value="${escHtml(nombre)}"
                 placeholder="Cierre Común">
          <div class="tienda-pista">
            Es el título que ve el cliente. Los nombres del catálogo general no
            cambian.
          </div>
        </div>

        <div class="tienda-campo" style="margin-top:14px">
          <label>Los tamaños del grupo</label>
          <div id="grMiembros"></div>
          <div class="tienda-pista">
            La etiqueta es lo que se elige en la ficha: "10 cm", "Nº 3",
            "Grande". Sale sola del nombre; corregila si quedó rara.
          </div>
        </div>

        <div class="tienda-campo" style="margin-top:14px">
          <label>Agregar productos al grupo</label>
          <input type="text" id="grBuscar" placeholder="Buscá por nombre, marca o código…"
                 autocomplete="off">
          <div id="grResultados"></div>
        </div>
      </div>
      <footer>
        <span id="grEstado" style="margin-right:auto;font-size:12.5px;color:var(--text-muted)"></span>
        <button class="pc-btn" data-accion="cerrar" style="padding:9px 16px">Cancelar</button>
        <button class="pc-btn" id="grGuardar"
                style="padding:9px 20px;background:#4361ee;color:#fff;border-color:#4361ee">
          Guardar el grupo
        </button>
      </footer>
    </div>`;

  const $g = sel => capa.querySelector(sel);
  const estado = () => $g('#grEstado');

  function pintarMiembros() {
    const caja = $g('#grMiembros');
    if (!miembros.length) {
      caja.innerHTML = `
        <div class="tienda-pista" style="margin:2px 0 0">
          Todavía no hay productos: buscalos abajo y agregalos.
        </div>`;
      return;
    }
    caja.innerHTML = miembros.map(x => `
      <div class="tienda-grupo-fila" data-id="${escHtml(x.id)}">
        ${x.imagenes[0]
          ? `<img class="tienda-foto" style="width:34px;height:34px" src="${escHtml(x.imagenes[0])}" alt="">`
          : '<div class="tienda-foto tienda-foto--falta" style="width:34px;height:34px"><span class="material-icons" style="font-size:16px">image_not_supported</span></div>'}
        <div style="min-width:0;flex:1">
          <div class="tienda-nombre" style="font-size:12.5px">${escHtml(x.nombre)}</div>
          <div class="tienda-sub">${pesos(x.medidas.precio)} · ${
            x.medidas.stock > 0 ? `${x.medidas.stock} en stock` : 'sin stock'}</div>
        </div>
        <input type="text" data-tamano maxlength="30" value="${escHtml(tamanos[x.id] || '')}"
               placeholder="10 cm" aria-label="Etiqueta de tamaño de ${escHtml(x.nombre)}">
        <button class="pc-btn" data-quitar title="Sacar del grupo" style="padding:5px 8px">
          <span class="material-icons" style="font-size:16px">close</span>
        </button>
      </div>`).join('');
  }

  function pintarResultados() {
    const caja = $g('#grResultados');
    const q = normalizar($g('#grBuscar').value.trim());
    if (q.length < 2) { caja.innerHTML = ''; return; }

    const candidatos = _productos
      .filter(x => !miembros.some(m => m.id === x.id) && x.buscable.includes(q))
      .slice(0, 12);

    caja.innerHTML = candidatos.length ? candidatos.map(x => `
      <button class="tienda-grupo-candidato" data-agregar="${escHtml(x.id)}">
        <span style="min-width:0;flex:1;text-align:left">
          <span class="tienda-nombre" style="font-size:12.5px;display:block">${escHtml(x.nombre)}</span>
          <span class="tienda-sub">${escHtml(x.rubro)} · ${pesos(x.medidas.precio)}${
            x.grupo ? ` · hoy está en «${escHtml(x.grupo)}», se muda` : ''}</span>
        </span>
        <span class="material-icons" style="font-size:18px">add</span>
      </button>`).join('')
      : '<div class="tienda-pista" style="margin-top:6px">Nada se llama así.</div>';
  }

  function reproponer() {
    // Con más miembros la propuesta mejora; lo que ya se tipeó no se pisa.
    const propuesta = sugerirGrupo(miembros.map(x => x.nombre));
    if (!$g('#grNombre').value.trim() && propuesta.grupo) {
      $g('#grNombre').value = propuesta.grupo;
    }
    const grupoActual = $g('#grNombre').value.trim();
    miembros.forEach((x, i) => {
      if (!tamanos[x.id]) {
        tamanos[x.id] = restoDeNombre(x.nombre, grupoActual) || propuesta.tamanos[i] || '';
      }
    });
  }

  capa.addEventListener('input', ev => {
    if (ev.target.id === 'grBuscar') { pintarResultados(); return; }
    if (ev.target.matches('[data-tamano]')) {
      const id = ev.target.closest('[data-id]').dataset.id;
      tamanos[id] = ev.target.value;
    }
  });

  let bajoPropio = false;
  capa.addEventListener('mousedown', ev => { bajoPropio = ev.target === capa; });
  capa.addEventListener('click', async ev => {
    if (ev.target === capa && bajoPropio) { cerrarGrupoEditor(); return; }
    if (ev.target.closest('[data-accion="cerrar"]')) { cerrarGrupoEditor(); return; }

    const agregar = ev.target.closest('[data-agregar]');
    if (agregar) {
      const x = _productos.find(z => z.id === agregar.dataset.agregar);
      if (x) {
        miembros = [...miembros, x];
        tamanos[x.id] = x.tamano || '';
        reproponer();
        pintarMiembros();
        pintarResultados();
      }
      return;
    }

    const quitar = ev.target.closest('[data-quitar]');
    if (quitar) {
      const id = quitar.closest('[data-id]').dataset.id;
      miembros = miembros.filter(x => x.id !== id);
      delete tamanos[id];
      pintarMiembros();
      pintarResultados();
      return;
    }

    if (ev.target.closest('#grGuardar')) {
      const boton = $g('#grGuardar');
      const nombreFinal = $g('#grNombre').value.trim();
      if (!nombreFinal) {
        estado().textContent = 'Ponele un nombre al grupo.';
        $g('#grNombre').focus();
        return;
      }
      if (miembros.length < 2) {
        estado().textContent = 'Un grupo necesita al menos dos productos.';
        return;
      }

      // Los que estaban en el grupo y ya no: se les borra el campo, así el
      // sync no los vuelve a juntar.
      const sacados = (nombreGrupo ? _productos.filter(x => x.grupo === nombreGrupo) : [])
        .filter(x => !miembros.some(m => m.id === x.id));

      boton.disabled = true;
      const total = miembros.length + sacados.length;
      let hechos = 0;
      try {
        for (const m of miembros) {
          estado().textContent = `Guardando ${++hechos} de ${total}…`;
          await guardar(m, {
            tienda_grupo: nombreFinal,
            tienda_tamano: String(tamanos[m.id] || '').trim() || undefined,
          });
        }
        for (const s of sacados) {
          estado().textContent = `Guardando ${++hechos} de ${total}…`;
          await guardar(s, { tienda_grupo: undefined, tienda_tamano: undefined });
        }

        // El conteo de la portada (un grupo cuenta UNA vez por rubro) ya lo
        // programó cada `guardar`: se rehace solo unos segundos después del
        // último producto y en una sola escritura. Pedirlo también acá eran
        // dos conteos completos por cada grupo guardado.

        cerrarGrupoEditor();
        refrescar();
        avisar(`Grupo «${nombreFinal}» guardado, con ${miembros.length} tamaños.`);
        alGuardar?.();
      } catch (err) {
        console.error('[tienda] grupo:', err);
        boton.disabled = false;
        estado().textContent = 'No se pudo guardar. Probá de nuevo.';
      }
    }
  });

  capa._alTeclado = ev => { if (ev.key === 'Escape') cerrarGrupoEditor(); };
  document.addEventListener('keydown', capa._alTeclado);
  document.body.appendChild(capa);
  pintarMiembros();
  if (!miembros.length) $g('#grBuscar').focus();
}

/** La lista de todos los grupos, para verlos y entrarles desde un solo lugar. */
function abrirGrupos() {
  document.querySelector('.tienda-overlay[data-grupos]')?.remove();

  const porGrupo = new Map();
  for (const x of _productos) {
    if (!x.grupo) continue;
    if (!porGrupo.has(x.grupo)) porGrupo.set(x.grupo, []);
    porGrupo.get(x.grupo).push(x);
  }
  const grupos = [...porGrupo.entries()].sort((a, b) => a[0].localeCompare(b[0], 'es'));

  const capa = document.createElement('div');
  capa.className = 'tienda-overlay';
  capa.setAttribute('data-grupos', '');
  capa.innerHTML = `
    <div class="tienda-editor" style="max-width:600px" role="dialog" aria-modal="true">
      <header>
        <div style="min-width:0;flex:1">
          <h3>Grupos de tamaños</h3>
          <p>El mismo producto en varios tamaños, como una sola publicación de
             la tienda.</p>
        </div>
        <button class="pc-btn" data-accion="cerrar" style="padding:6px 10px">
          <span class="material-icons">close</span>
        </button>
      </header>
      <div class="cuerpo">
        ${grupos.length ? `
          <div class="tienda-campo" style="margin-bottom:12px">
            <input type="text" id="grsBuscar" autocomplete="off"
                   placeholder="Buscar entre los ${grupos.length} grupos…">
          </div>
          <div data-lista-grupos></div>` : `
          <div class="tienda-pista" style="margin-top:0">
            Todavía no hay ningún grupo. Armá el primero: buscá los productos
            que son lo mismo en distinto tamaño ("Cierre Común 10 cm", "12 cm"…)
            y juntalos. En la tienda van a salir una sola vez, con el tamaño
            para elegir adentro.
          </div>`}
      </div>
      <footer>
        <button class="pc-btn" data-accion="nuevo" style="padding:9px 16px">
          <span class="material-icons" style="font-size:17px">add</span> Nuevo grupo
        </button>
        <button class="pc-btn" data-accion="cerrar" style="padding:9px 16px;margin-left:auto">
          Cerrar
        </button>
      </footer>
    </div>`;

  // Con cientos de grupos la lista entera no se recorre con el ojo: se filtra
  // por nombre del grupo, rubro, etiqueta de tamaño o cualquiera de los
  // productos que tiene adentro.
  const buscables = grupos.map(([g, xs]) => [g, xs, normalizar(
    [g, xs[0]?.rubro, ...xs.map(x => x.tamano), ...xs.map(x => x.nombre)]
      .filter(Boolean).join(' '))]);

  function pintarListaGrupos() {
    const caja = capa.querySelector('[data-lista-grupos]');
    if (!caja) return;
    const q = normalizar(capa.querySelector('#grsBuscar')?.value.trim() || '');
    const filtrados = q ? buscables.filter(([, , texto]) => texto.includes(q)) : buscables;

    caja.innerHTML = filtrados.length ? filtrados.map(([g, xs]) => {
      const publicados = xs.filter(x => x.publicado).length;
      const etiquetas = xs.map(x => x.tamano).filter(Boolean);
      return `
        <button class="tienda-grupo-item" data-grupo="${escHtml(g)}">
          <span style="min-width:0;flex:1;text-align:left">
            <span class="tienda-nombre" style="display:block">${escHtml(g)}</span>
            <span class="tienda-sub">${xs.length} tamaños · ${publicados} en la tienda${
              etiquetas.length ? ` · ${escHtml(etiquetas.slice(0, 6).join(', '))}${
                etiquetas.length > 6 ? '…' : ''}` : ''}</span>
          </span>
          <span class="material-icons" style="font-size:18px;color:var(--text-muted)">chevron_right</span>
        </button>`;
    }).join('')
      : '<div class="tienda-pista" style="margin-top:6px">Ningún grupo se llama así.</div>';
  }

  const cerrar = () => {
    if (capa._alTeclado) document.removeEventListener('keydown', capa._alTeclado);
    capa.remove();
  };

  let bajoPropio = false;
  capa.addEventListener('mousedown', ev => { bajoPropio = ev.target === capa; });
  capa.addEventListener('input', ev => {
    if (ev.target.id === 'grsBuscar') pintarListaGrupos();
  });
  capa.addEventListener('click', ev => {
    if (ev.target === capa && bajoPropio) { cerrar(); return; }
    if (ev.target.closest('[data-accion="cerrar"]')) { cerrar(); return; }
    if (ev.target.closest('[data-accion="nuevo"]')) {
      cerrar();
      abrirGrupo(null, null, () => abrirGrupos());
      return;
    }
    const item = ev.target.closest('[data-grupo]');
    if (item) {
      cerrar();
      abrirGrupo(item.dataset.grupo, null, () => abrirGrupos());
    }
  });

  capa._alTeclado = ev => { if (ev.key === 'Escape') cerrar(); };
  document.addEventListener('keydown', capa._alTeclado);
  document.body.appendChild(capa);
  pintarListaGrupos();
  capa.querySelector('#grsBuscar')?.focus();
}

/* ── Editor ───────────────────────────────────────────────────────────────── */

function abrirEditor(p) {
  const m = p.medidas;
  let ajustes = (p.datos.tienda_variedades && typeof p.datos.tienda_variedades === 'object')
    ? { ...p.datos.tienda_variedades } : {};

  // Las variedades salen del catálogo del POS, con el nombre tal cual lo
  // cargaron ahí. Lo que se edita es si se publican y cómo se llaman.
  const colores = (Array.isArray(p.datos.conjunto_colores) ? p.datos.conjunto_colores : [])
    .filter(c => c && String(c.color || '').trim())
    .map(c => {
      const original = String(c.color).trim();
      const contenido = Number(p.datos.conjunto_contenido) || 0;
      return {
        original,
        clave: normalizar(original),
        stock: Math.max(0, Math.trunc((Number(c.unidades) || 0) * contenido + (Number(c.restante) || 0))),
        precio: Number(c.precio) || null,
      };
    });

  let imagenes = p.imagenes.slice();

  const overlay = document.createElement('div');
  overlay.className = 'tienda-overlay';
  overlay.innerHTML = `
    <div class="tienda-editor" role="dialog" aria-modal="true">
      <header>
        <div style="min-width:0;flex:1">
          <h3>${escHtml(p.nombre)}</h3>
          <p>
            Publicación de
            <button class="tienda-vinculo" data-abrir-catalogo
                    title="Abrir este producto en el catálogo general">
              <span class="material-icons">open_in_new</span>
              ${escHtml(p.nombreCatalogo)}
            </button>
            ${p.codigo ? ` · código ${escHtml(p.codigo)}` : ''}
            ${p.marca ? ` · ${escHtml(p.marca)}` : ''}
          </p>
        </div>
        <button class="pc-btn" data-cerrar style="padding:6px 10px">
          <span class="material-icons">close</span>
        </button>
      </header>

      <div class="cuerpo">
        <div id="edBanner"></div>
        <div class="tienda-columnas">

        <div class="tienda-bloque">
          <h4>En la tienda</h4>
          <div class="tienda-opciones" id="edPublicar">
            <button class="tienda-opcion" data-valor="auto">Según el rubro</button>
            <button class="tienda-opcion" data-valor="si">Publicar siempre</button>
            <button class="tienda-opcion" data-valor="no">No publicar</button>
          </div>
          <label style="display:flex;align-items:center;gap:9px;margin-top:12px;cursor:pointer;font-size:13.5px">
            <input type="checkbox" id="edDestacado" ${p.destacado ? 'checked' : ''}
                   style="width:17px;height:17px;cursor:pointer">
            Mostrar en la portada, entre los destacados
          </label>
        </div>

        <div class="tienda-bloque">
          <h4>Cómo se ve</h4>
          <div class="tienda-campo">
            <label>Nombre público</label>
            <input type="text" id="edNombre" maxlength="90"
                   value="${escHtml(String(p.datos.tienda_nombre || nombreBonito(p.nombreCatalogo)))}">
            <div class="tienda-pista">
              Es el nombre solo de la tienda: al guardar queda fijado acá, y un
              cambio de nombre en el catálogo general ya no lo toca.
            </div>
          </div>
          <div class="tienda-campo">
            <label>Descripción</label>
            <textarea id="edDescripcion" maxlength="600"
              placeholder="Para qué sirve, qué medida tiene, qué trae. Se lee abajo del precio.">${escHtml(String(p.datos.tienda_descripcion || ''))}</textarea>
          </div>
          <div class="tienda-campo">
            <label>Aviso antes de comprar</label>
            <input type="text" id="edAvisoTexto" maxlength="160"
              value="${escHtml(String(p.datos.tienda_aviso || ''))}"
              placeholder="Sin cambio ni devolución · Se corta a pedido">
            <div class="tienda-pista">Vacío usa el aviso del rubro.</div>
          </div>
        </div>

        <div class="tienda-bloque">
          <h4>Fotos</h4>
          <div class="tienda-fotos" id="edFotos"></div>
          <div class="tienda-pista" id="edFotosPista">
            La portada es la que se ve en el listado y abre la ficha; las demás
            se ven como miniaturas debajo. Se guardan al instante.
          </div>
          <input type="file" id="edArchivo" accept="image/*" multiple hidden>
          <input type="file" id="edArchivoVariedad" accept="image/*" hidden>
        </div>

        </div>

        <div class="tienda-bloque">
          <h4>Tamaños</h4>
          <div id="edGrupo"></div>
        </div>

        <div class="tienda-bloque">
          <h4>Cómo se vende</h4>
          <div class="tienda-dos">
            <div class="tienda-campo">
              <label>Se vende por</label>
              <select id="edUnidad">
                <option value="">Como dice el POS (${m.unidad === 'metro' ? 'metro' : 'unidad'})</option>
                <option value="unidad">Unidad</option>
                <option value="metro">Metro</option>
              </select>
            </div>
            <div class="tienda-campo">
              <label>Ofrecer el pack entero</label>
              <select id="edPack">
                <option value="">Automático</option>
                <option value="si">Sí</option>
                <option value="no">No</option>
              </select>
            </div>
          </div>
          <div class="tienda-campo" id="edPackNombreCampo">
            <label>Cómo se llama el pack</label>
            <input type="text" id="edPackNombre" maxlength="40"
                   value="${escHtml(String(p.datos.tienda_pack_nombre || ''))}"
                   placeholder="${escHtml(nombreBonito(String(p.datos.conjunto_tipo || 'pack')))}">
          </div>

          <div class="tienda-dos">
            <div class="tienda-campo">
              <label>Mínimo que se puede llevar</label>
              <input type="number" id="edMinimo" min="0" step="0.5"
                     value="${escHtml(String(p.datos.tienda_minimo ?? ''))}"
                     placeholder="${m.unidad === 'metro' ? '0,5' : '1'}">
            </div>
            <div class="tienda-campo">
              <label>De a cuánto sube</label>
              <input type="number" id="edPaso" min="0" step="0.5"
                     value="${escHtml(String(p.datos.tienda_paso ?? ''))}"
                     placeholder="${m.unidad === 'metro' ? '0,5' : '1'}">
            </div>
          </div>
          <div class="tienda-pista" id="edMinimoPista"></div>
          <div class="tienda-pista">
            ${m.precio_pack
              ? `Hoy se ofrece el ${escHtml((m.pack_nombre || '').toLowerCase())} de
                 ${m.pack_contenido} a ${pesos(m.precio_pack)}, además de
                 ${pesos(m.precio)} ${m.unidad === 'metro' ? 'el metro' : 'la unidad'}.`
              : `Hoy se vende solo por ${m.unidad === 'metro' ? 'metro' : 'unidad'},
                 a ${pesos(m.precio)}.`}
            El precio y el stock salen del catálogo del POS; acá no se tocan.
          </div>
        </div>

        ${colores.length ? `
        <div class="tienda-bloque">
          <h4>Variedades</h4>
          <div id="edVariedades"></div>
          <div class="tienda-pista">
            Las que se apaguen no salen en la tienda y su stock no cuenta para el
            total publicado. El nombre en blanco usa el del catálogo. La foto de
            cada una se ve al elegirla en la ficha; sin foto propia se ve la portada.
          </div>
        </div>` : ''}
      </div>

      <footer>
        <span id="edEstado" style="margin-right:auto;font-size:12.5px;color:var(--text-muted)"></span>
        <button class="pc-btn" data-cerrar style="padding:9px 16px">Cancelar</button>
        <button class="pc-btn" id="edGuardar"
                style="padding:9px 20px;background:#4361ee;color:#fff;border-color:#4361ee">
          Guardar cambios
        </button>
      </footer>
    </div>`;

  document.body.appendChild(overlay);

  const $ = sel => overlay.querySelector(sel);
  const estado = $('#edEstado');

  /* ── Estado de publicación ── */
  let interruptor = p.interruptor;

  function pintarPublicar() {
    $('#edPublicar').querySelectorAll('[data-valor]').forEach(boton => {
      boton.setAttribute('aria-pressed', String(boton.dataset.valor === interruptor));
    });

    // El aviso dice qué pasa de verdad, que no siempre es lo que dice el
    // interruptor: "publicar siempre" no publica nada si el producto no tiene
    // stock, y sin decirlo el panel parece roto.
    const simulado = {
      ...p.datos,
      tienda_publicar: interruptor === 'si' ? true : interruptor === 'no' ? false : undefined,
    };
    const motivo = motivoDeNoPublicar(simulado, _rubrosHabilitados, _subExcluidos);
    $('#edBanner').innerHTML = motivo
      ? `<div class="tienda-aviso freno">
           <span class="material-icons">visibility_off</span>
           <div>No está en la tienda: <b>${escHtml(motivo)}</b>.
           ${motivo === 'sin stock'
             ? ' Vuelve sola apenas entre mercadería.'
             : motivo === 'el rubro no está habilitado'
               ? ' Se prende el rubro entero en Configuración de la Tienda; "Publicar siempre" no lo fuerza.'
               : ''}</div>
         </div>`
      : `<div class="tienda-aviso ok">
           <span class="material-icons">storefront</span>
           <div>Se está mostrando en la tienda.</div>
         </div>`;
  }

  $('#edPublicar').addEventListener('click', ev => {
    const boton = ev.target.closest('[data-valor]');
    if (!boton) return;
    interruptor = boton.dataset.valor;
    pintarPublicar();
  });

  /* ── El grupo de tamaños ── */
  function pintarGrupo() {
    const caja = $('#edGrupo');
    if (!caja) return;
    const grupo = String(p.datos.tienda_grupo || '').trim();
    const tamano = String(p.datos.tienda_tamano || '').trim();

    caja.innerHTML = grupo
      ? `<div class="tienda-grupo-actual">
           <span class="material-icons">straighten</span>
           <div style="flex:1;min-width:0">
             Sale en la tienda dentro de <b>${escHtml(grupo)}</b>${
               tamano ? ` como <b>${escHtml(tamano)}</b>` : ', todavía sin etiqueta de tamaño'}.
             El cliente ve una sola publicación y elige el tamaño adentro.
           </div>
         </div>
         <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
           <button class="pc-btn" data-grupo="editar">Cambiar el grupo</button>
           <button class="pc-btn" data-grupo="sacar">Sacar de este grupo</button>
         </div>`
      : `<div class="tienda-pista" style="margin-top:0">
           ¿Se hace en varios tamaños? Agrupalos y en la tienda salen como una
           sola publicación, con el tamaño para elegir adentro de la ficha.
         </div>
         <button class="pc-btn" data-grupo="editar" style="margin-top:10px">
           <span class="material-icons" style="font-size:16px;vertical-align:-3px">straighten</span>
           Agrupar tamaños…
         </button>`;
  }
  pintarGrupo();

  $('#edGrupo').addEventListener('click', async ev => {
    const boton = ev.target.closest('[data-grupo]');
    if (!boton) return;

    if (boton.dataset.grupo === 'editar') {
      abrirGrupo(String(p.datos.tienda_grupo || '').trim() || null, p, pintarGrupo);
      return;
    }

    // Sacar del grupo se guarda al toque, como las fotos: es una acción
    // puntual y esperar al "Guardar cambios" del editor confunde.
    boton.disabled = true;
    estado.textContent = 'Sacando del grupo…';
    try {
      await guardar(p, { tienda_grupo: undefined, tienda_tamano: undefined });
      estado.textContent = 'Quedó fuera del grupo.';
      pintarGrupo();
      refrescar();
    } catch (err) {
      console.error('[tienda] grupo:', err);
      boton.disabled = false;
      estado.textContent = 'No se pudo sacar del grupo.';
    }
  });

  /* ── Forma de venta ── */
  $('#edUnidad').value = String(p.datos.tienda_unidad || '');
  $('#edPack').value = p.datos.tienda_ofrecer_pack === true ? 'si'
                     : p.datos.tienda_ofrecer_pack === false ? 'no' : '';

  function pintarPackNombre() {
    // Sin pack que ofrecer, ponerle nombre no significa nada.
    const hay = $('#edPack').value !== 'no'
      && (m.precio_pack || $('#edPack').value === 'si');
    $('#edPackNombreCampo').style.display = hay ? '' : 'none';
  }
  $('#edPack').addEventListener('change', pintarPackNombre);
  pintarPackNombre();

  /* ── De a cuánto se vende ── */
  // Un pedido online cuesta el mismo trabajo valga $500 o $50.000: leerlo,
  // buscar la cosa entre miles, embalarla, despacharla. Hay productos que en el
  // mostrador se llevan de a uno y por la web no pagan ni el minuto de ir a
  // buscarlos. Acá se ve en pesos cuánto deja el mínimo elegido, que es la
  // única forma de decidirlo sin adivinar.
  function pintarMinimo() {
    const unidad = $('#edUnidad').value || m.unidad;
    const natural = unidad === 'metro' ? 0.5 : 1;
    const paso = Number($('#edPaso').value) > 0 ? Number($('#edPaso').value) : natural;
    let minimo = Number($('#edMinimo').value) > 0 ? Number($('#edMinimo').value) : paso;
    if (minimo % paso) minimo = Math.ceil(minimo / paso) * paso;

    const comoSeVende = unidad === 'metro'
      ? `desde ${String(minimo).replace('.', ',')} m, de a ${String(paso).replace('.', ',')} m`
      : `desde ${minimo} ${minimo === 1 ? 'unidad' : 'unidades'}` +
        (paso > 1 ? `, de a ${paso}` : '');

    const ajustado = Number($('#edMinimo').value) > 0 && minimo !== Number($('#edMinimo').value)
      ? ` El mínimo se subió a ${String(minimo).replace('.', ',')} para que caiga justo en un paso.`
      : '';

    $('#edMinimoPista').innerHTML =
      `Se vende ${escHtml(comoSeVende)}: el renglón más chico queda en
       <b>${pesos(m.precio * minimo)}</b>.${escHtml(ajustado)}
       ${p.medidas.stock < minimo
         ? '<b style="color:var(--tint-red-fg)"> No hay stock suficiente para ese mínimo:'
           + ' el producto no se va a poder comprar.</b>' : ''}
       En blanco queda como siempre: de a ${unidad === 'metro' ? 'medio metro' : 'uno'}.`;
  }
  ['#edMinimo', '#edPaso', '#edUnidad'].forEach(sel =>
    $(sel).addEventListener('input', pintarMinimo));
  $('#edUnidad').addEventListener('change', pintarMinimo);
  pintarMinimo();

  /* ── Fotos ── */
  // La galería se guarda al instante (cada foto es una subida que ya pasó);
  // lo demás del editor espera a "Guardar cambios". Las operaciones sobre la
  // lista viven en tienda_galeria.js, que es lo que se prueba.
  // Con variedades, cada foto lleva arriba una franja que dice de qué colores
  // es ("Rojo, Verde") o invita a vincularla. Tocarla abre la lista para
  // tildar: es el mismo dato que el cuadrito de cada variedad, visto desde la
  // foto en vez de desde el color.
  const ordenColores = colores.map(c => c.clave);
  function nombreDeClave(clave) {
    const c = colores.find(x => x.clave === clave);
    const ajuste = ajustes[clave] || {};
    return String(ajuste.nombre || '').trim() || nombreBonito(c?.original || clave);
  }
  function franjaColores(url, i) {
    if (!colores.length) return '';
    const claves = variedadesDeFoto(ajustes, url, ordenColores);
    const nombres = claves.map(nombreDeClave);
    const texto = !nombres.length ? 'Vincular a un color'
      : nombres.length <= 2 ? nombres.join(', ')
      : `${nombres.slice(0, 2).join(', ')} +${nombres.length - 2}`;
    return `<button class="tienda-foto-colores ${claves.length ? 'con' : ''}"
                    data-foto="colores" data-i="${i}"
                    title="${escHtml(nombres.length ? `Es la foto de: ${nombres.join(', ')}` : 'Decir de qué color es esta foto')}">
              ${escHtml(texto)}
            </button>`;
  }

  function pintarFotos() {
    const ultima = imagenes.length - 1;
    $('#edFotos').innerHTML = imagenes.map((url, i) => `
      <div class="tienda-foto-item ${i === 0 ? 'es-portada' : ''} ${colores.length ? 'con-colores' : ''}">
        <img src="${escHtml(url)}" alt="" loading="lazy" data-foto="ver" data-i="${i}">
        ${franjaColores(url, i)}
        ${i === 0 ? '<span class="principal">PORTADA</span>' : ''}
        <div class="tienda-foto-acciones">
          ${i > 0 ? `<button data-foto="portada" data-i="${i}" title="Usar de portada">
                       <span class="material-icons">star</span></button>` : ''}
          ${i > 0 ? `<button data-foto="izquierda" data-i="${i}" title="Mover a la izquierda">
                       <span class="material-icons">chevron_left</span></button>` : ''}
          ${i < ultima ? `<button data-foto="derecha" data-i="${i}" title="Mover a la derecha">
                       <span class="material-icons">chevron_right</span></button>` : ''}
          <button data-foto="borrar" data-i="${i}" title="Borrar">
            <span class="material-icons">delete</span></button>
        </div>
      </div>`).join('')
      + `<button class="tienda-subir" data-foto="agregar">
           <span class="material-icons">add_photo_alternate</span> Agregar
         </button>`;
  }
  pintarFotos();

  async function guardarFotos(mensaje, extra = {}) {
    $('#edFotosPista').textContent = 'Guardando…';
    try {
      await guardar(p, { tienda_imagenes: imagenes, ...extra });
      $('#edFotosPista').textContent = mensaje;
      refrescar();
      return true;
    } catch (err) {
      console.error('[tienda] fotos:', err);
      $('#edFotosPista').textContent = 'No se pudo guardar. Probá de nuevo.';
      return false;
    }
  }

  let ocupadoFotos = false;

  $('#edFotos').addEventListener('click', async ev => {
    const boton = ev.target.closest('[data-foto]');
    if (!boton) return;
    const i = Number(boton.dataset.i);
    const accion = boton.dataset.foto;

    if (accion === 'ver') { verFotoGrande(imagenes[i]); return; }
    if (accion === 'agregar') { $('#edArchivo').click(); return; }
    if (accion === 'colores') { abrirColoresDeFoto(imagenes[i]); return; }

    // Dos clicks seguidos mientras se guarda el primero mandarían dos listas
    // distintas y ganaría la que llegue última, no la última que se pidió.
    if (ocupadoFotos) return;
    ocupadoFotos = true;
    try {
      if (accion === 'portada') {
        imagenes = ponerDePortada(imagenes, i);
        pintarFotos();
        await guardarFotos('Listo, esa es la portada.');
        return;
      }

      if (accion === 'izquierda' || accion === 'derecha') {
        imagenes = moverFoto(imagenes, i, accion === 'izquierda' ? i - 1 : i + 1);
        pintarFotos();
        await guardarFotos('Orden guardado.');
        return;
      }

      if (accion === 'borrar') {
        const url = imagenes[i];
        // Si una variedad la tenía puesta, se le saca en el mismo guardado:
        // dejarla apuntando a una foto borrada es una imagen rota en la ficha
        // hasta que alguien toque "Guardar cambios".
        const quitada = quitarFoto(imagenes, ajustes, url);
        imagenes = quitada.imagenes;
        ajustes = quitada.ajustes;
        pintarFotos();
        pintarVariedades();

        // Lo que se persiste son los ajustes GUARDADOS sin esa foto, no los
        // que se están editando: cancelar después tiene que seguir siendo
        // cancelar. Se mira lo guardado por separado porque puede diferir de
        // lo que se edita (le sacaron la foto en memoria y todavía no guardaron).
        const guardados = desvincularFoto(p.datos.tienda_variedades, url);
        const extra = guardados.desvinculadas.length
          ? { tienda_variedades: limpiarAjustes(guardados.ajustes) }
          : {};
        const cuantas = new Set([...quitada.desvinculadas, ...guardados.desvinculadas]).size;
        const guardado = await guardarFotos(
          cuantas === 0 ? 'Foto borrada.'
            : cuantas === 1 ? 'Foto borrada. Una variedad la usaba y quedó sin foto.'
            : `Foto borrada. ${cuantas} variedades la usaban y quedaron sin foto.`,
          extra);
        // Recién se saca de Storage cuando el producto ya no la referencia: al
        // revés, un fallo al guardar deja el producto apuntando a una foto que
        // ya no existe.
        if (guardado) borrarFoto(url);
      }
    } finally {
      ocupadoFotos = false;
    }
  });

  $('#edArchivo').addEventListener('change', async ev => {
    const archivos = Array.from(ev.target.files || []);
    ev.target.value = '';
    if (!archivos.length) return;

    for (const [i, archivo] of archivos.entries()) {
      $('#edFotosPista').textContent = archivos.length > 1
        ? `Subiendo ${i + 1} de ${archivos.length}…` : 'Subiendo…';
      try {
        const url = await subirFoto(p.id, archivo,
          { alProgreso: t => { $('#edFotosPista').textContent = t; } });
        imagenes = [...imagenes, url];
        pintarFotos();
      } catch (err) {
        console.error('[tienda] subida:', err);
        $('#edFotosPista').textContent = `No se pudo subir ${archivo.name}: ${err.message}`;
        return;
      }
    }
    await guardarFotos(archivos.length > 1 ? 'Fotos agregadas.' : 'Foto agregada.');
  });

  /* ── Variedades ── */
  function pintarVariedades() {
    const caja = $('#edVariedades');
    if (!caja) return;
    caja.innerHTML = colores.map(c => {
      const ajuste = ajustes[c.clave] || {};
      const publicada = ajuste.publicar !== false;
      const foto = fotoDeVariedad(ajustes, c.clave);
      return `
        <div class="tienda-variedad ${publicada ? '' : 'apagada'}" data-clave="${escHtml(c.clave)}">
          <button class="tienda-switch" style="width:36px;height:21px" data-variedad="interruptor"
                  aria-checked="${publicada}"></button>
          <button class="tienda-variedad-foto ${foto ? 'con-foto' : ''}" data-variedad="foto"
                  title="${foto ? 'Cambiar la foto de esta variedad' : 'Ponerle una foto a esta variedad'}">
            ${foto
              ? `<img src="${escHtml(foto)}" alt="" loading="lazy">`
              : '<span class="material-icons">add_photo_alternate</span>'}
          </button>
          <div>
            <div class="original">${escHtml(nombreBonito(c.original))}</div>
            <div class="datos">
              ${c.stock > 0 ? `${c.stock} en stock` : 'sin stock'}${c.precio ? ` · ${pesos(c.precio)}` : ''}
            </div>
          </div>
          <input type="text" data-variedad="nombre" maxlength="40"
                 value="${escHtml(String(ajuste.nombre || ''))}"
                 placeholder="${escHtml(nombreBonito(c.original))}">
          <div class="datos" style="text-align:right">
            ${publicada ? 'se muestra' : 'oculta'}
          </div>
        </div>`;
    }).join('');
  }
  pintarVariedades();

  $('#edVariedades')?.addEventListener('click', ev => {
    const boton = ev.target.closest('[data-variedad="interruptor"], [data-variedad="foto"]');
    if (!boton) return;
    const clave = boton.closest('[data-clave]').dataset.clave;

    if (boton.dataset.variedad === 'foto') {
      const color = colores.find(c => c.clave === clave);
      abrirFotoDeVariedad(clave, nombreBonito(color?.original || clave));
      return;
    }

    const ajuste = ajustes[clave] || {};
    ajustes[clave] = { ...ajuste, publicar: ajuste.publicar === false };
    pintarVariedades();
  });

  /* ── La foto de una variedad ──
     Puede ser una de la galería (lo normal: la portada muestra el producto y
     cada color tiene su foto adentro) o una subida solo para ella. La elección
     queda en `ajustes` y se guarda con "Guardar cambios", igual que el nombre;
     lo que se sube acá se sube ya, y si después se cancela se borra. */
  const subidasEnSesion = [];
  let claveEligiendo = null;

  function cerrarFotoDeVariedad() {
    const previo = document.querySelector('.tienda-overlay[data-foto-variedad]');
    if (!previo) return;
    if (previo._alTeclado) document.removeEventListener('keydown', previo._alTeclado);
    previo.remove();
  }

  function abrirFotoDeVariedad(clave, nombreVariedad) {
    cerrarFotoDeVariedad();
    claveEligiendo = clave;
    const actual = fotoDeVariedad(ajustes, clave);

    // La propia (subida solo para esta variedad) no está en la galería: se
    // muestra primero, marcada, para que se vea qué tiene puesto hoy.
    const propia = actual && !imagenes.includes(actual) ? actual : null;
    const opciones = [
      ...(propia ? [{ url: propia, etiqueta: 'PROPIA' }] : []),
      ...imagenes.map((url, i) => ({ url, etiqueta: i === 0 ? 'PORTADA' : '' })),
    ];

    const capa = document.createElement('div');
    capa.className = 'tienda-overlay';
    capa.setAttribute('data-foto-variedad', '');
    capa.innerHTML = `
      <div class="tienda-editor" style="max-width:560px" role="dialog" aria-modal="true">
        <header>
          <div style="min-width:0;flex:1">
            <h3>Foto de ${escHtml(nombreVariedad)}</h3>
            <p>Se ve en la ficha al elegir esta variedad, y en el carrito.</p>
          </div>
          <button class="pc-btn" data-accion="cerrar" style="padding:6px 10px">
            <span class="material-icons">close</span>
          </button>
        </header>
        <div class="cuerpo">
          ${opciones.length ? `
            <div class="tienda-pista" style="margin-bottom:10px">Elegí una de las fotos del producto:</div>
            <div class="tienda-fotos">
              ${opciones.map(o => `
                <button class="tienda-foto-item tienda-foto-elegible" data-accion="elegir"
                        data-url="${escHtml(o.url)}" aria-pressed="${o.url === actual}"
                        title="${o.url === actual ? 'Es la que tiene puesta' : 'Usar esta'}">
                  <img src="${escHtml(o.url)}" alt="" loading="lazy">
                  ${o.etiqueta ? `<span class="principal">${o.etiqueta}</span>` : ''}
                  ${o.url === actual ? '<span class="tienda-foto-tilde"><span class="material-icons">check</span></span>' : ''}
                </button>`).join('')}
            </div>` : `
            <div class="tienda-pista" style="margin-bottom:10px">
              El producto todavía no tiene fotos en la galería. Podés subir una
              solo para esta variedad.
            </div>`}
          <div class="tienda-pista" id="edVariedadFotoEstado" style="margin-top:12px"></div>
        </div>
        <footer>
          <button class="pc-btn" data-accion="subir" style="padding:9px 16px">
            <span class="material-icons" style="font-size:17px">upload</span> Subir una foto
          </button>
          ${actual ? `
            <button class="pc-btn" data-accion="quitar" style="padding:9px 16px">
              <span class="material-icons" style="font-size:17px">hide_image</span> Sin foto
            </button>` : ''}
          <button class="pc-btn" data-accion="cerrar" style="padding:9px 16px;margin-left:auto">
            Cerrar
          </button>
        </footer>
      </div>`;

    let bajoPropio = false;
    capa.addEventListener('mousedown', ev => { bajoPropio = ev.target === capa; });
    capa.addEventListener('click', ev => {
      const boton = ev.target.closest('[data-accion]');
      const accion = boton?.dataset.accion;
      if (!accion) {
        if (ev.target === capa && bajoPropio) cerrarFotoDeVariedad();
        return;
      }
      if (accion === 'cerrar') { cerrarFotoDeVariedad(); return; }
      if (accion === 'elegir') {
        ajustes = vincularFoto(ajustes, clave, boton.dataset.url);
        pintarVariedades();
        cerrarFotoDeVariedad();
        return;
      }
      if (accion === 'quitar') {
        ajustes = vincularFoto(ajustes, clave, null);
        pintarVariedades();
        cerrarFotoDeVariedad();
        return;
      }
      if (accion === 'subir') { $('#edArchivoVariedad').click(); }
    });

    capa._alTeclado = ev => { if (ev.key === 'Escape') cerrarFotoDeVariedad(); };
    document.addEventListener('keydown', capa._alTeclado);
    document.body.appendChild(capa);
  }

  /* ── De qué colores es una foto ──
     Lo mismo que el cuadrito de cada variedad, pero al revés: se parte de la
     foto y se tildan los colores que la llevan. Una foto puede ser la de
     varios colores (la caja surtida es la de todos), y tildar un color que ya
     tenía otra foto se la reemplaza. Se guarda con "Guardar cambios". */
  function cerrarColoresDeFoto() {
    const previo = document.querySelector('.tienda-overlay[data-colores-foto]');
    if (!previo) return;
    if (previo._alTeclado) document.removeEventListener('keydown', previo._alTeclado);
    previo.remove();
  }

  function abrirColoresDeFoto(url) {
    cerrarColoresDeFoto();
    if (!colores.length || !url) return;

    const capa = document.createElement('div');
    capa.className = 'tienda-overlay';
    capa.setAttribute('data-colores-foto', '');
    capa.innerHTML = `
      <div class="tienda-editor" style="max-width:520px" role="dialog" aria-modal="true">
        <header>
          <div style="min-width:0;flex:1">
            <h3>¿De qué color es esta foto?</h3>
            <p>Tildá los colores que se ven en ella. Al elegir ese color en la
               ficha, se muestra esta foto.</p>
          </div>
          <button class="pc-btn" data-accion="cerrar" style="padding:6px 10px">
            <span class="material-icons">close</span>
          </button>
        </header>
        <div class="cuerpo">
          <div style="display:flex;gap:16px;align-items:flex-start">
            <div class="tienda-foto-item" style="flex:none">
              <img src="${escHtml(url)}" alt="" data-accion="ver">
            </div>
            <div style="flex:1;min-width:0" data-lista></div>
          </div>
        </div>
        <footer>
          <button class="pc-btn" data-accion="cerrar"
                  style="padding:9px 20px;margin-left:auto;background:#4361ee;color:#fff;border-color:#4361ee">
            Listo
          </button>
        </footer>
      </div>`;

    function pintarLista() {
      capa.querySelector('[data-lista]').innerHTML = colores.map(c => {
        const foto = fotoDeVariedad(ajustes, c.clave);
        const tildado = foto === url;
        const otra = foto && !tildado;
        return `
          <button class="tienda-color-tilde" data-accion="tildar" data-clave="${escHtml(c.clave)}"
                  aria-pressed="${tildado}">
            <span class="material-icons">${tildado ? 'check_box' : 'check_box_outline_blank'}</span>
            <span style="min-width:0;flex:1">
              <span class="original">${escHtml(nombreDeClave(c.clave))}</span>
              <span class="datos">${c.stock > 0 ? `${c.stock} en stock` : 'sin stock'}${
                otra ? ' · hoy tiene otra foto, se reemplaza' : ''}</span>
            </span>
            ${otra ? `<img src="${escHtml(foto)}" alt="" class="tienda-color-otra">` : ''}
          </button>`;
      }).join('');
    }

    let bajoPropio = false;
    capa.addEventListener('mousedown', ev => { bajoPropio = ev.target === capa; });
    capa.addEventListener('click', ev => {
      const boton = ev.target.closest('[data-accion]');
      const accion = boton?.dataset.accion;
      if (!accion) {
        if (ev.target === capa && bajoPropio) cerrarColoresDeFoto();
        return;
      }
      if (accion === 'cerrar') { cerrarColoresDeFoto(); return; }
      if (accion === 'ver') { verFotoGrande(url); return; }
      if (accion === 'tildar') {
        const clave = boton.dataset.clave;
        const tildado = fotoDeVariedad(ajustes, clave) === url;
        ajustes = vincularFoto(ajustes, clave, tildado ? null : url);
        pintarLista();
        pintarFotos();
        pintarVariedades();
      }
    });

    capa._alTeclado = ev => { if (ev.key === 'Escape') cerrarColoresDeFoto(); };
    document.addEventListener('keydown', capa._alTeclado);
    document.body.appendChild(capa);
    pintarLista();
  }

  $('#edArchivoVariedad').addEventListener('change', async ev => {
    const [archivo] = Array.from(ev.target.files || []);
    ev.target.value = '';
    if (!archivo || !claveEligiendo) return;
    const clave = claveEligiendo;
    const decir = t => {
      const caja = document.getElementById('edVariedadFotoEstado');
      if (caja) caja.textContent = t;
    };

    try {
      const url = await subirFoto(p.id, archivo, { alProgreso: decir });
      subidasEnSesion.push(url);
      ajustes = vincularFoto(ajustes, clave, url);
      pintarVariedades();
      cerrarFotoDeVariedad();
      estado.textContent = 'Foto puesta. Se guarda con "Guardar cambios".';
    } catch (err) {
      console.error('[tienda] foto de variedad:', err);
      decir(`No se pudo subir: ${err.message}`);
    }
  });

  $('#edVariedades')?.addEventListener('input', ev => {
    const campo = ev.target.closest('[data-variedad="nombre"]');
    if (!campo) return;
    const clave = campo.closest('[data-clave]').dataset.clave;
    ajustes[clave] = { ...(ajustes[clave] || {}), nombre: campo.value.trim() };
    // La franja de la foto muestra el nombre público: que acompañe.
    if (fotoDeVariedad(ajustes, clave)) pintarFotos();
  });

  /* ── Cerrar y guardar ── */
  const cerrar = () => {
    cerrarFotoDeVariedad();
    cerrarColoresDeFoto();
    overlay.remove();
    document.removeEventListener('keydown', alTeclado);
    // Lo subido para una variedad que al final no se guardó (se cerró sin
    // guardar, o se cambió por otra) queda huérfano en Storage: se borra acá.
    // Se compara contra lo GUARDADO, no contra lo que se estaba editando.
    //
    // Con un guardado que no se pudo confirmar no se borra nada: si el
    // catálogo llegó a quedar con esa foto puesta y acá se compara contra una
    // memoria que quedó atrás, se saca de Storage una foto que el producto
    // sigue mostrando. Una imagen de más cuesta centavos; una rota en la
    // vidriera la ve el cliente.
    if (p.sinConfirmar) return;
    fotosHuerfanas(subidasEnSesion, p.imagenes, p.datos.tienda_variedades)
      .forEach(url => borrarFoto(url));
  };
  const alTeclado = ev => {
    if (ev.key !== 'Escape') return;
    // Con un selector abierto encima, Escape cierra ese y no el editor.
    if (document.querySelector('.tienda-overlay[data-foto-variedad], .tienda-overlay[data-colores-foto], .tienda-overlay[data-grupo-editor], .tienda-overlay[data-grupos]')) return;
    cerrar();
  };
  document.addEventListener('keydown', alTeclado);

  // Precio, stock, variedades y nombre interno se editan en el catálogo
  // general, que es donde vive el producto de verdad. Desde acá se salta con el
  // editor de ese producto ya abierto, y se vuelve con un botón sin perder
  // dónde estabas.
  overlay.querySelector('[data-abrir-catalogo]')?.addEventListener('click', () => {
    window.__pendingCatalogoOpen = p.id;
    window.__catalogoVolverA = 'tienda_catalogo';
    cerrar();
    window.navigateToPage?.('catalogo');
  });

  // Seleccionar texto (nombre, descripción) y soltar el mouse afuera del
  // recuadro también dispara "click" en el overlay: sin este control, cerraba
  // el editor solo por marcar texto.
  let editorBajoPropio = false;
  overlay.addEventListener('mousedown', ev => { editorBajoPropio = ev.target === overlay; });
  overlay.addEventListener('click', ev => {
    if (ev.target.closest('[data-cerrar]')) { cerrar(); return; }
    if (ev.target === overlay && editorBajoPropio) cerrar();
  });

  $('#edGuardar').addEventListener('click', async () => {
    const boton = $('#edGuardar');
    boton.disabled = true;
    estado.textContent = 'Guardando…';

    // Las variedades sin nada que decir no se guardan (limpiarAjustes lo
    // resuelve): un mapa lleno de entradas vacías engorda el documento.
    const limpias = limpiarAjustes(ajustes);

    // El nombre queda fijado tal cual se ve, aunque coincida con el del
    // catálogo: así un cambio de nombre en el catálogo general ya no pisa el
    // de la tienda, ni al guardar la ficha ni en el sync.
    const nombre = $('#edNombre').value.trim();
    const descripcion = $('#edDescripcion').value.trim();
    const packNombre = $('#edPackNombre').value.trim();
    const unidad = $('#edUnidad').value;
    const pack = $('#edPack').value;
    const minimo = Number($('#edMinimo').value) || 0;
    const paso = Number($('#edPaso').value) || 0;

    try {
      const { publicado, motivo } = await guardar(p, {
        tienda_publicar: interruptor === 'si' ? true : interruptor === 'no' ? false : undefined,
        // Tres estados a propósito. Destildar lo que estaba marcado a mano
        // guarda `false` y no borra el campo: sin el campo, el espejo conserva
        // el destacado que había elegido el sync por ventas (destacadoQueQueda
        // en tienda_espejo.js) y destildarlo no haría nada hasta la corrida
        // siguiente. Y guardar la ficha con el casillero como estaba no escribe
        // ninguna decisión: al que eligió el sync no lo baja de la portada
        // quien entró a cambiar la descripción.
        tienda_destacado: $('#edDestacado').checked ? true : (p.destacado ? false : undefined),
        tienda_nombre: nombre || undefined,
        tienda_descripcion: descripcion || undefined,
        tienda_aviso: ($('#edAvisoTexto').value || '').trim() || undefined,
        tienda_unidad: unidad || undefined,
        tienda_ofrecer_pack: pack === 'si' ? true : pack === 'no' ? false : undefined,
        tienda_pack_nombre: packNombre || undefined,
        tienda_minimo: minimo > 0 ? minimo : undefined,
        tienda_paso: paso > 0 ? paso : undefined,
        tienda_variedades: limpias,
      });

      // Ya está todo guardado: cerrar() no encuentra nada huérfano que borrar.
      cerrar();
      refrescar();
      avisar(publicado
        ? 'Guardado. Ya se ve en la tienda.'
        : `Guardado. No se publica: ${motivo}.`);
    } catch (err) {
      console.error('[tienda] guardar:', err);
      boton.disabled = false;
      estado.textContent = 'No se pudo guardar.';
      alertDialog({ title: 'No se pudo guardar', message: String(err?.message || err) });
    }
  });

  pintarPublicar();
  $('#edNombre').focus();
}

/* ── Avisos ───────────────────────────────────────────────────────────────── */

let _avisoTimer = null;

function avisar(texto) {
  const caja = document.getElementById('tiendaAviso');
  if (!caja) return;
  caja.textContent = texto;
  caja.style.opacity = '1';
  clearTimeout(_avisoTimer);
  _avisoTimer = setTimeout(() => { caja.style.opacity = '0'; }, 4000);
}

function refrescar() {
  pintarResumen();
  pintarLista();
  // Los números de los filtros acompañan lo que se ve: sacar un producto con
  // el interruptor mueve "Fuera de la tienda" en el momento.
  pintarContadores();
}

/* ── Entrada ──────────────────────────────────────────────────────────────── */

export async function renderTiendaCatalogo(container, db) {
  _db = db;
  _mostrando = POR_TANDA;
  // Se entra con los filtros limpios. Quedaban en memoria de la visita
  // anterior y la lista salía filtrada mientras el selector decía "Todos los
  // rubros" y el buscador estaba vacío: parecía que faltaban productos.
  _filtro = 'todos';
  _rubro = '';
  _busqueda = '';

  container.innerHTML = `
    <div class="tienda-resumen" id="tiendaResumen">
      ${Array(5).fill('<div class="skel skel-card" style="height:64px"></div>').join('')}
    </div>

    <div class="filter-bar" id="tiendaFiltros" style="margin-bottom:14px;flex-wrap:wrap;gap:8px;align-items:center">
      ${FILTROS.map(f => `<button class="pc-btn" data-filtro="${f.clave}">${f.texto}</button>`).join('')}
      <select id="tiendaRubro" style="min-width:150px"><option value="">Todos los rubros</option></select>
      <input type="text" id="tiendaBuscar" placeholder="Nombre, marca o código…"
             style="flex:1;min-width:200px;max-width:320px">
      <button class="pc-btn" id="tiendaGrupos"
              title="El mismo producto en varios tamaños, como una sola publicación">
        <span class="material-icons" style="font-size:16px;vertical-align:-3px">straighten</span>
        Tamaños
      </button>
      <button class="pc-btn" id="tiendaAvisos" title="Avisos que ve el cliente antes de comprar">
        <span class="material-icons" style="font-size:16px;vertical-align:-3px">campaign</span>
        Avisos
      </button>
      <span id="tiendaAviso" style="font-size:12.5px;color:var(--tint-green-fg);font-weight:600;
                                    opacity:0;transition:opacity .2s"></span>
    </div>

    <div id="tiendaLista" style="display:flex;flex-direction:column;gap:8px">
      ${Array(8).fill('<div class="skel skel-card" style="height:72px"></div>').join('')}
    </div>`;

  // `catalogo:all` lo mantiene vivo el store; el fetcher es el plan B para
  // cuando todavía no llegó el primer snapshot.
  let catalogo, publicacion;
  try {
    [catalogo, publicacion] = await Promise.all([
      getCached('catalogo:all', async () => {
        const snap = await getDocs(query(collection(db, 'catalogo'), orderBy('nombre')));
        return snap.docs.map(d => ({ ...d.data(), doc_id: d.id }));
      }, { ttl: 10 * 60 * 1000, memOnly: true }),
      leerPublicacionDeLaTienda(db),
    ]);
  } catch (err) {
    console.error('[tienda] no se pudo leer qué se publica', err);
    const lista = document.getElementById('tiendaLista');
    if (!lista) return;
    lista.innerHTML = `
      <div class="bal-error-carga">
        <span class="material-icons">cloud_off</span>
        <div><b>No se pudo traer qué rubros salen a la tienda.</b> Revisá la conexión.
          No se muestra la lista para no marcar todo como "fuera de la tienda".</div>
        <button type="button" class="bal-btn" data-reintentar><span class="material-icons">refresh</span> Reintentar</button>
      </div>`;
    lista.querySelector('[data-reintentar]').addEventListener('click', () => renderTiendaCatalogo(container, db));
    return;
  }

  const habilitados = publicacion.rubros;
  _rubrosHabilitados = habilitados;
  _subExcluidos = publicacion.subrubrosExcluidos;
  _productos = prepararTodos(catalogo, habilitados, _subExcluidos);
  // Presta el catálogo para rehacer el conteo de la portada tras cada cambio.
  usarCatalogoParaRecontar(() => _productos.map(x => x.datos));

  // El rubro se elige de los que existen de verdad en el catálogo, no de una
  // lista fija: los rubros los inventa quien carga los productos en el POS.
  const rubros = [...new Set(_productos.map(p => p.rubro).filter(Boolean))].sort();
  const selector = document.getElementById('tiendaRubro');
  selector.innerHTML = '<option value="">Todos los rubros</option>'
    + rubros.map(r => {
        const n = _productos.filter(p => p.rubro === r).length;
        const marca = habilitados.includes(r) ? '' : ' (fuera de la tienda)';
        return `<option value="${escHtml(r)}">${escHtml(nombreBonito(r))} · ${n}${marca}</option>`;
      }).join('');

  refrescar();

  /* ── El catálogo vivo ─────────────────────────────────────────────────
     La pantalla pinta primero con la foto guardada del catálogo, que puede
     ser de ayer: rápida, pero sin lo que cambió desde entonces (un grupo
     recién armado, un nombre). Cuando el listener del store trae el catálogo
     fresco, la lista se rehace sola — sin tocar el filtro, la búsqueda ni un
     diálogo abierto. Sin esto, el diálogo Tamaños decía "no hay ningún
     grupo" hasta recargar la página a mano. Mismo patrón que fiados.js. */
  if (_storeUnsub) { try { _storeUnsub(); } catch (_) {} _storeUnsub = null; }
  _storeUnsub = onStoreChange(col => {
    if (col !== 'catalogo') return;

    // La página se desmontó (el usuario navegó a otra): soltar el listener.
    if (!document.body.contains(container)) {
      try { _storeUnsub && _storeUnsub(); } catch (_) {}
      _storeUnsub = null;
      clearTimeout(_refrescoTimer);
      return;
    }

    // Cada venta del POS toca `catalogo`: se junta la ráfaga y se rehace una
    // sola vez. Con un editor o diálogo abierto no se pisa nada; el próximo
    // cambio (o guardar, que ya refresca) vuelve a pintar.
    clearTimeout(_refrescoTimer);
    _refrescoTimer = setTimeout(() => {
      if (!document.body.contains(container)) return;
      if (document.querySelector('.tienda-overlay')) return;
      const datos = peekCacheValue('catalogo:all');
      if (!Array.isArray(datos) || !datos.length) return;
      _productos = prepararTodos(datos, _rubrosHabilitados, _subExcluidos);
      refrescar();
    }, 400);
  });

  /* ── Eventos ── */
  document.getElementById('tiendaFiltros').addEventListener('click', ev => {
    const boton = ev.target.closest('[data-filtro]');
    if (!boton) return;
    _filtro = boton.dataset.filtro;
    _mostrando = POR_TANDA;
    pintarContadores();
    pintarLista();
  });

  selector.addEventListener('change', () => {
    _rubro = selector.value;
    _mostrando = POR_TANDA;
    // Repinta también la tarjeta de arriba: el rubro acota toda la pantalla,
    // no solo la lista. Quedaba con los números del catálogo entero al lado de
    // los chips ya acotados al rubro.
    refrescar();
  });

  document.getElementById('tiendaAvisos').addEventListener('click', () => {
    abrirAvisos(db, rubros);
  });

  document.getElementById('tiendaGrupos').addEventListener('click', () => {
    abrirGrupos();
  });

  const buscador = document.getElementById('tiendaBuscar');
  buscador.addEventListener('input', () => {
    _busqueda = buscador.value;
    _mostrando = POR_TANDA;
    // Lo mismo que el rubro: buscar acota la pantalla entera.
    refrescar();
  });

  document.getElementById('tiendaLista').addEventListener('click', async ev => {
    if (ev.target.closest('#tiendaMas')) {
      _mostrando += POR_TANDA;
      pintarLista();
      return;
    }

    const filaEl = ev.target.closest('[data-id]');
    if (!filaEl) return;
    const p = _productos.find(x => x.id === filaEl.dataset.id);
    if (!p) return;

    const interruptor = ev.target.closest('[data-accion="interruptor"]');
    if (!interruptor) { abrirEditor(p); return; }

    // El interruptor de la fila es el atajo: publicar o sacar sin abrir nada.
    // Sacar algo que no está publicado por otro motivo (sin stock, rubro
    // apagado) no tiene sentido, así que ahí se abre el editor y se explica.
    // El rubro apagado no se fuerza desde acá desde el 2026-09-08: manda
    // Configuración de la Tienda.
    if (!p.publicado && p.motivo !== 'excluido a mano') {
      abrirEditor(p);
      return;
    }

    interruptor.disabled = true;
    try {
      const { publicado, motivo } = await guardar(p, {
        tienda_publicar: p.publicado ? false : true,
      });
      refrescar();
      avisar(publicado ? 'Publicado.' : `Fuera de la tienda${motivo ? `: ${motivo}` : ''}.`);
    } catch (err) {
      console.error('[tienda] interruptor:', err);
      interruptor.disabled = false;
      alertDialog({ title: 'No se pudo guardar', message: String(err?.message || err) });
    }
  });
}
