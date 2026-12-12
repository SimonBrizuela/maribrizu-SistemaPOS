/**
 * Documentos que esta pestaña escribió por REST.
 *
 * Lo escrito por REST no pasa por el cache local del SDK: hasta que el
 * listener lo traiga, `getDocFromCache` devuelve lo de antes. `leerDocRapido`
 * mira esta lista para no leer del cache un documento que sabe atrasado.
 * Sin dependencias a propósito: lo importan `config.js`, `tienda_espejo.js` y
 * `firestore_rapido.js`.
 */
const _escritos = new Set();

/** @param {string} ruta  'coleccion/id' */
export function marcarEscritoPorRest(ruta) {
  if (ruta) _escritos.add(String(ruta));
}

export function fueEscritoPorRest(ruta) {
  return _escritos.has(String(ruta));
}
