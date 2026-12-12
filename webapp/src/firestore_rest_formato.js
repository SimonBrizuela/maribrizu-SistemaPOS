/**
 * La forma de los datos en la API REST de Firestore, ida y vuelta.
 *
 * Puro y sin dependencias: lo usan `tienda_espejo.js` (la sección Tienda) y
 * `firestore_rapido.js` (todas las escrituras del panel). Estaba adentro de
 * `tienda_espejo.js`; se separó el 12-12 para que la capa de escrituras no
 * arrastre todo el espejo.
 */

const PROYECTO = 'mari-d7c71';
export const BASE = `projects/${PROYECTO}/databases/(default)/documents`;

/* Los valores de la REST de Firestore vienen tipados ({integerValue: "3"},
   {stringValue: "x"}, {mapValue: {fields}}). Esto los pasa a JS común. */
export function decodificarCampos(fields) {
  const salida = {};
  for (const [clave, valor] of Object.entries(fields || {})) salida[clave] = decodificarValor(valor);
  return salida;
}

export function decodificarValor(v) {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return new Date(v.timestampValue);
  if ('arrayValue' in v) return (v.arrayValue?.values || []).map(decodificarValor);
  if ('mapValue' in v) return decodificarCampos(v.mapValue?.fields);
  if ('referenceValue' in v) return String(v.referenceValue).split('/').pop();
  return null;
}

/** El camino inverso: un valor de JS en la forma tipada de la REST. */
export function codificarValor(valor) {
  if (valor === null || valor === undefined) return { nullValue: null };
  if (typeof valor === 'boolean') return { booleanValue: valor };
  if (typeof valor === 'number') {
    if (!Number.isFinite(valor)) return { nullValue: null };
    return Number.isInteger(valor) ? { integerValue: String(valor) } : { doubleValue: valor };
  }
  if (typeof valor === 'string') return { stringValue: valor };
  if (valor instanceof Date) return { timestampValue: valor.toISOString() };
  // Un centinela del SDK (serverTimestamp(), deleteField()) no se puede mandar
  // por REST tal cual: quien escribe tiene que usar `marcaTiempo` / undefined.
  if (typeof valor?._methodName === 'string') {
    throw new Error(`No se puede mandar ${valor._methodName}() por REST`);
  }
  // Timestamp del SDK de Firestore.
  if (typeof valor?.toDate === 'function') return { timestampValue: valor.toDate().toISOString() };
  if (Array.isArray(valor)) {
    return { arrayValue: { values: valor.filter(v => v !== undefined).map(codificarValor) } };
  }
  if (typeof valor === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(valor)) {
      if (v !== undefined) fields[k] = codificarValor(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(valor) };
}

/** Las escrituras en la forma que espera `documents:commit`. Puro, para probar. */
export function armarEscrituras(escrituras) {
  return escrituras.map(e => {
    const name = `${BASE}/${e.col}/${e.id}`;
    if (e.tipo === 'borrar') return { delete: name };

    // Un serverTimestamp() en los datos se manda como transformación: la REST
    // no acepta el centinela del SDK y el que escribe no tiene por qué saberlo.
    const marcas = [];

    if (e.tipo === 'actualizar') {
      const fields = {};
      const fieldPaths = [];
      for (const [clave, valor] of Object.entries(e.datos || {})) {
        // `rutasConPunto`: la clave es un camino como en updateDoc
        // ('meses.2026-12.rubros'); sin eso, un punto es parte del nombre.
        const camino = e.rutasConPunto ? clave.split('.') : [clave];
        const ruta = camino.map(rutaDeCampo).join('.');
        if (esHoraDelServidor(valor)) { marcas.push(e.rutasConPunto ? camino : clave); continue; }
        fieldPaths.push(ruta);
        // En la máscara pero sin valor: eso es borrar el campo.
        if (valor === undefined || esBorrarCampo(valor)) continue;
        let nivel = fields;
        for (const parte of camino.slice(0, -1)) {
          nivel[parte] = nivel[parte] || { mapValue: { fields: {} } };
          nivel = nivel[parte].mapValue.fields;
        }
        nivel[camino[camino.length - 1]] = codificarValor(valor);
      }
      const w = { update: { name, fields }, updateMask: { fieldPaths } };
      if (!e.crearSiFalta) w.currentDocument = { exists: true };
      if (marcas.length) w.updateTransforms = marcas.map(transformacionDeHora);
      return w;
    }

    // fusionar: lo mismo que setDoc con { merge: true } del SDK. La máscara
    // lleva cada hoja del objeto (no las claves de arriba): así `{ dias: { '10':
    // {...} } }` toca solo el día 10 y deja el resto del mes como estaba.
    if (e.tipo === 'fusionar') {
      const fieldPaths = [];
      const hojas = (obj, ruta) => {
        const fields = {};
        for (const [clave, valor] of Object.entries(obj || {})) {
          if (valor === undefined) continue;
          const camino = [...ruta, clave];
          if (esHoraDelServidor(valor)) { marcas.push(camino); continue; }
          if (esBorrarCampo(valor)) { fieldPaths.push(camino.map(rutaDeCampo).join('.')); continue; }
          if (esMapa(valor) && Object.keys(valor).length) {
            const hijos = hojas(valor, camino);
            if (Object.keys(hijos).length) fields[clave] = { mapValue: { fields: hijos } };
            continue;
          }
          fieldPaths.push(camino.map(rutaDeCampo).join('.'));
          fields[clave] = codificarValor(valor);
        }
        return fields;
      };
      const fields = hojas(e.datos, []);
      const w = { update: { name, fields }, updateMask: { fieldPaths } };
      if (marcas.length) {
        w.updateTransforms = marcas.map(transformacionDeHora);
      }
      return w;
    }

    // reemplazar / crear
    if (e.marcaTiempo) marcas.push(e.marcaTiempo);
    const fields = {};
    for (const [clave, valor] of Object.entries(e.datos || {})) {
      if (clave === e.marcaTiempo) continue;
      if (esHoraDelServidor(valor)) { marcas.push(clave); continue; }
      if (valor !== undefined) fields[clave] = codificarValor(valor);
    }
    const w = { update: { name, fields } };
    // `crear` no pisa: si el documento ya existe, el commit entero se rechaza.
    if (e.tipo === 'crear') w.currentDocument = { exists: false };
    if (marcas.length) w.updateTransforms = marcas.map(transformacionDeHora);
    return w;
  });
}

function esHoraDelServidor(valor) {
  return valor?._methodName === 'serverTimestamp';
}

function esBorrarCampo(valor) {
  return valor?._methodName === 'deleteField';
}

// Un objeto común (no Date, Timestamp, array ni centinela del SDK).
function esMapa(valor) {
  return valor !== null && typeof valor === 'object' && !Array.isArray(valor)
    && !(valor instanceof Date) && typeof valor.toDate !== 'function'
    && typeof valor._methodName !== 'string';
}

function transformacionDeHora(campo) {
  const ruta = Array.isArray(campo) ? campo.map(rutaDeCampo).join('.') : rutaDeCampo(campo);
  return { fieldPath: ruta, setToServerValue: 'REQUEST_TIME' };
}

/** El commit se rechazó porque un `crear` encontró el documento ya hecho. */
export function esDocumentoYaExistente(err) {
  return err?.estado === 'ALREADY_EXISTS' || err?.estado === 'FAILED_PRECONDITION'
    || err?.code === 'already-exists';
}

// Los nombres de campo con caracteres raros van entre acentos graves en la
// máscara. Los nuestros son `tienda_*`, pero mejor no depender de eso.
function rutaDeCampo(clave) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(clave) ? clave : '`' + String(clave).replace(/`/g, '\\`') + '`';
}

/** 'catalogo/123' a partir de una escritura de `documents:commit`. */
export function rutaDeEscritura(w) {
  const nombre = w?.update?.name || w?.delete || '';
  return String(nombre).split('/documents/')[1] || '';
}
