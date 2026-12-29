"""
Las cuentas de un producto conjunto, en un solo lugar.

Un conjunto se guarda en dos numeros que se suman y nunca se pisan:

    total = unidades × contenido + restante

`unidades` son los packs CERRADOS y `restante` son las unidades sueltas. Cuando
se abre un pack para vender suelto, ese pack baja de `unidades` y su contenido
pasa a `restante`: por eso los dos se suman sin descontar nada.

Este modulo existe porque esa cuenta estaba escrita a mano en nueve lugares del
POS y del panel, y no todos la hacian igual. Dos se desviaban:

  · Al revertir una venta se hacia `unidades = cerrados + 1` cuando quedaba
    resto, que agrega un pack cerrado inexistente. Con 35 sueltas y cajas de 60
    el producto pasaba a figurar con 95.
  · Al recalcular el total de un producto con variedades se usaba siempre el
    `conjunto_contenido` del producto, aunque la variedad tuviera el suyo. Un
    producto con azules por 50 y violetas por 12 quedaba mal en las dos.
"""

EPS = 1e-9

# ── Como se llama cada presentacion y cada unidad ─────────────────────────
#
# Viven aca, en un modulo sin Qt, porque no las usa solo el dialogo de venta:
# el POS escribe el nombre del renglon con estas etiquetas ("PAPEL A4 · 1
# pack(s)", "CINTA · 2,5 m") y el panel las vuelve a leer para saber cuanto
# stock devolver cuando se borra una venta (`webapp/src/stock_revert.js`, que
# tiene su copia). Si una etiqueta cambia de un lado y no del otro, borrar la
# venta NO devuelve el stock de ese producto y solo queda un aviso en consola.
#
# `tienda/pruebas/stock_revert.test.js` compara las dos tablas.

TIPOS = {
    'rollo':     {'label': 'Rollo',     'unidad_default': 'm',  'vende_por': ['fraccion', 'conjunto']},
    'pack':      {'label': 'Pack',      'unidad_default': 'u',  'vende_por': ['unidad', 'conjunto']},
    'caja':      {'label': 'Caja',      'unidad_default': 'u',  'vende_por': ['unidad', 'conjunto']},
    'bobina':    {'label': 'Bobina',    'unidad_default': 'm',  'vende_por': ['fraccion', 'conjunto']},
    'bolsa':     {'label': 'Bolsa',     'unidad_default': 'kg', 'vende_por': ['fraccion', 'conjunto']},
    'plancha':   {'label': 'Plancha',   'unidad_default': 'm2', 'vende_por': ['fraccion', 'conjunto']},
    'cartulina': {'label': 'Cartulina', 'unidad_default': 'u',  'vende_por': ['unidad', 'conjunto']},
    'papel':     {'label': 'Papel',     'unidad_default': 'u',  'vende_por': ['unidad', 'conjunto']},
    'carton':    {'label': 'Cartón',    'unidad_default': 'u',  'vende_por': ['unidad', 'conjunto']},
    'goma_eva':  {'label': 'Goma Eva',  'unidad_default': 'u',  'vende_por': ['unidad', 'conjunto']},
    'cinta':     {'label': 'Cinta',     'unidad_default': 'm',  'vende_por': ['fraccion', 'conjunto']},
    'tela':      {'label': 'Tela',      'unidad_default': 'm',  'vende_por': ['fraccion', 'conjunto']},
    'unidad':    {'label': 'Unidad',    'unidad_default': 'u',  'vende_por': ['unidad', 'conjunto']},
    'otro':      {'label': 'Otro',      'unidad_default': 'u',  'vende_por': ['unidad', 'conjunto']},
}

_TIPOS_MASCULINOS = ('rollo', 'pack', 'papel', 'carton', 'otro')


def nombre_entero(tipo) -> str:
    """'Rollo entero', 'Caja entera'."""
    t = tipo if tipo in TIPOS else 'otro'
    return f'{TIPOS[t]["label"]} {"entero" if t in _TIPOS_MASCULINOS else "entera"}'


def cerrados_de(tipo) -> str:
    """'Rollos cerrados', 'Unidades cerradas'."""
    t = tipo if tipo in TIPOS else 'otro'
    primera, _, resto = TIPOS[t]['label'].partition(' ')
    plural = primera + ('s' if primera[-1] in 'aeiouáéó' else 'es')
    plural = plural.replace('ónes', 'ones').replace('Packes', 'Packs')
    return (f'{plural}{" " + resto if resto else ""} '
            f'{"cerrados" if t in _TIPOS_MASCULINOS else "cerradas"}')


UNIDADES = {
    'm':   {'label': 'metros',      'short': 'm',  'base': 'longitud', 'factor': 1.0},
    'cm':  {'label': 'centímetros', 'short': 'cm', 'base': 'longitud', 'factor': 0.01},
    'u':   {'label': 'unidades',    'short': 'u',  'base': 'cuenta',   'factor': 1.0},
    'g':   {'label': 'gramos',      'short': 'g',  'base': 'masa',     'factor': 0.001},
    'kg':  {'label': 'kilogramos',  'short': 'kg', 'base': 'masa',     'factor': 1.0},
    'l':   {'label': 'litros',      'short': 'L',  'base': 'volumen',  'factor': 1.0},
    'ml':  {'label': 'mililitros',  'short': 'mL', 'base': 'volumen',  'factor': 0.001},
    'm2':  {'label': 'metro²',      'short': 'm²', 'base': 'area',     'factor': 1.0},
}

# La webapp guarda nombres largos ('metros', 'unidades'); aca se normalizan al
# short. Gemelo de UNIDAD_WEBAPP en `webapp/src/stock_revert.js`.
WEBAPP_UNIDAD = {
    'metros':      'm',
    'centimetros': 'cm',
    'cm':          'cm',
    'unidades':    'u',
    'gramos':      'g',
    'kilos':       'kg',
    'kg':          'kg',
    'litros':      'l',
    'l':           'l',
    'm2':          'm2',
}


def _num(x, por_defecto=0.0):
    try:
        return float(x if x not in (None, '') else por_defecto)
    except (TypeError, ValueError):
        return por_defecto


def contenido_de(variedad, contenido_producto):
    """
    Cuantas unidades trae el pack de esta variedad.

    Una variedad puede venir en otra presentacion que el resto del producto
    (los boligrafos azules por caja de 50 y los violetas por caja de 12). Si
    tiene el suyo se usa ese; si no, el del producto.
    """
    propio = _num((variedad or {}).get('contenido'))
    if propio > 0:
        return propio
    return _num(contenido_producto)


def total_variedad(variedad, contenido_producto):
    """Unidades sueltas totales de una variedad: cerrados × contenido + sueltos."""
    v = variedad or {}
    return _num(v.get('unidades')) * contenido_de(v, contenido_producto) + _num(v.get('restante'))


def total_conjunto(colores, contenido_producto):
    """Lo mismo, sumado sobre todas las variedades."""
    return sum(total_variedad(c, contenido_producto)
               for c in (colores or []) if isinstance(c, dict))


def repartir_total(total, contenido):
    """
    Parte un total en (packs cerrados, sueltos), que es la inversa exacta de
    `total_variedad`: repartir_total(t, c) devuelve (u, r) tal que u × c + r == t.

    Sin contenido no hay packs posibles y todo queda como suelto.
    """
    t = max(0.0, _num(total))
    c = _num(contenido)
    if c <= 0:
        return 0.0, t
    cerrados = int(t // c)
    resto = t - cerrados * c
    if resto < EPS:
        return float(cerrados), 0.0
    return float(cerrados), resto


def descontar_de_total(total, delta, contenido):
    """
    Saca `delta` unidades sueltas de un conjunto y vuelve a partir lo que queda
    en (cerrados, sueltos). Si los sueltos no alcanzan, se abre un pack solo.
    `delta` negativo devuelve mercaderia. Nunca baja de cero.

    Devuelve (total, unidades, restante).
    """
    nuevo = max(0.0, _num(total) - _num(delta))
    u, r = repartir_total(nuevo, contenido)
    return nuevo, u, r


def packs_a_guardar(packs_vistos, sueltos):
    """
    Traduccion HISTORICA de la "regla del estante" (vigente 22-08 a 31-08):
    los packs tipeados incluian el abierto, y con sueltos uno de ellos no se
    contaba entero ("3 packs y 36 sueltos" eran 2 cerrados mas uno abierto
    con 36). Desde el 31-08 el panel guarda literal y ya no traduce; esto
    queda solo para `scripts/corregir_pack_abierto.py`, la migracion que
    dejo el catalogo entero en packs cerrados.
    """
    p = max(0.0, _num(packs_vistos))
    return max(0.0, p - 1) if _num(sueltos) > 0 else p


def packs_a_mostrar(cerrados, sueltos):
    """Inversa de `packs_a_guardar`, historica igual que ella."""
    c = max(0.0, _num(cerrados))
    return c + 1 if _num(sueltos) > 0 else c


def precio_desde_variedades(colores):
    """
    Precio y costo del producto sacados de sus variedades: la mas barata
    (precio del pack, o el unitario si no hay pack) y el costo de esa misma.
    None si ninguna tiene precio. Espejo de `precioDesdeVariedades()` en
    `webapp/src/conjunto.js`.
    """
    con_precio = []
    for c in colores or []:
        if not isinstance(c, dict):
            continue
        precio = _num(c.get('precio_pack')) or _num(c.get('precio'))
        if precio > 0:
            con_precio.append((precio, _num(c.get('costo'))))
    if not con_precio:
        return None
    precio, costo = min(con_precio, key=lambda pc: pc[0])
    return precio, (costo if costo > 0 else precio)


def precio_vendible(doc):
    """
    (precio, costo) con que la caja guarda un producto del catalogo, o None si
    no se vende.

    Un producto en 0 o 'sin_precio' se descarta, salvo el conjunto que tiene el
    precio cargado solo en sus variedades: ese antes quedaba afuera de todas
    las cajas (REPUESTO DIBUJO DOBLE OFICIO, 2026-10-06) aunque cada variedad
    se cobra con su propio precio.
    """
    d = doc or {}
    precio = _num(d.get('precio_venta') or d.get('precio') or d.get('price'))
    costo = _num(d.get('costo') or d.get('cost'))
    estado = str(d.get('estado') or 'activo').lower()
    if precio > 0 and estado != 'sin_precio':
        return precio, costo
    if not d.get('es_conjunto'):
        return None
    desde = precio_desde_variedades(d.get('conjunto_colores'))
    if desde is None:
        return None
    return (precio if precio > 0 else desde[0]), (costo if costo > 0 else desde[1])
