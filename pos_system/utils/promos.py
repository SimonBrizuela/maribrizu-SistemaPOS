"""
Reglas de las promociones del panel (colección `promociones` de Firestore),
en funciones puras para que el POS las aplique igual en todos lados y se
puedan probar sin Qt ni base de datos.

La regla la define el panel web (webapp/src/pages/promociones.js); acá se
replica, no se inventa otra:

  - `productos`: doc_ids del catálogo a los que aplica la promo.
  - `variantes`: [{producto_id, color}] para variantes puntuales.
  - `modos`:     {key: {'pack': {'min': N}, 'unidad': {'min': N}}}
                 key = doc_id o "doc_id::var::Color".
                 * Modo PRESENTE en la entrada = habilitado para esa key.
                 * Modo AUSENTE = la promo NO aplica en ese modo de venta.
                 * min = 0 -> usa la `cantidad_minima` global de la promo.
                 * Si la key no tiene entrada en `modos` = todos los modos,
                   mínimo global (el panel solo guarda lo que difiere del
                   default).
                 * Forma legacy: {key: ['pack', 'unidad']} (lista = modos
                   habilitados, sin override de mínimo).
  - `rubros`:    rubros enteros a los que aplica (diciembre 2026, Juguetería
                 para Navidad). Se comparan sin tildes ni mayúsculas: el
                 catálogo tiene "JUGUETERÍA" y también "LIBRERIA" sin tilde.
  - `medios_pago`: ['efectivo', 'transferencia'] = la promo solo vale si se
                 paga así. Vacío o ausente = cualquier medio. Estas promos no
                 tocan el carrito: se aplican en la pantalla de Cobrar, cuando
                 ya se sabe cómo paga el cliente (`descuentos_por_pago`).

Probado por pos_system/tests/test_promos_modos.py y
pos_system/tests/test_promos_rubro_pago.py.
"""
import unicodedata

from pos_system.models.promotion import Promotion


def normalizar_rubro(rubro) -> str:
    """'Juguetería ' -> 'JUGUETERIA'. Así se compara un rubro con otro."""
    txt = unicodedata.normalize('NFKD', str(rubro or ''))
    txt = ''.join(c for c in txt if not unicodedata.combining(c))
    return ' '.join(txt.upper().split())


def promo_es_por_pago(fb_promo: dict) -> bool:
    """True si la promo depende del medio de pago (se aplica al cobrar)."""
    return bool(fb_promo.get('medios_pago'))


def medios_del_pago(payment_type: str, payment_subtype: str = '') -> set:
    """Cómo paga el cliente, en las palabras que guarda el panel.

    Pago mixto es efectivo + transferencia: las dos partes cuentan.
    Con tarjeta (débito o crédito) no hay medio que califique.
    """
    if payment_type == 'cash':
        return {'efectivo'}
    if payment_type == 'mixed':
        return {'efectivo', 'transferencia'}
    if payment_type == 'transfer':
        sub = str(payment_subtype or '').strip().upper()
        if sub == 'TRANSFERENCIA':
            return {'transferencia'}
        if 'CREDITO' in sub:
            return {'credito'}
        if 'DEBITO' in sub:
            return {'debito'}
    return set()


def promo_vale_con_pago(fb_promo: dict, payment_type: str, payment_subtype: str = '') -> bool:
    """La promo por medio de pago vale si TODO lo que paga el cliente está
    entre los medios permitidos."""
    permitidos = {str(m).strip().lower() for m in (fb_promo.get('medios_pago') or [])}
    if not permitidos:
        return True
    pago = medios_del_pago(payment_type, payment_subtype)
    return bool(pago) and pago <= permitidos


def promo_match_key(fb_promo: dict, refs: tuple, color: str = '', sale_mode: str = '',
                    rubro: str = ''):
    """Si la promo matchea este item, devuelve la key matcheada; sino None.

    refs: identificadores posibles del producto (firebase_id, barcode, id, nombre).
    color: color/variante del item conjunto. '' = sin variante.
    sale_mode: 'pack' | 'unidad' | '' (N/A: el filtro de modos no aplica).
    rubro: rubro del producto, para las promos que van a un rubro entero.
    """
    modos_map = fb_promo.get('modos') or {}
    if not isinstance(modos_map, dict):
        modos_map = {}

    def _modo_ok(key: str) -> bool:
        if not sale_mode:
            return True
        allowed = modos_map.get(key)
        if not allowed:
            return True  # default: cualquier modo
        return sale_mode in allowed  # dict o list: mismo `in`

    prod_refs = fb_promo.get('productos') or []
    for p in prod_refs:
        if p in refs and _modo_ok(p):
            return p
    variantes = fb_promo.get('variantes') or []
    if color and variantes:
        color_lc = str(color).strip().lower()
        for v in variantes:
            if not isinstance(v, dict):
                continue
            pid = v.get('producto_id') or v.get('product_id')
            vcolor = str(v.get('color') or '').strip().lower()
            if pid in refs and vcolor == color_lc:
                key = f"{pid}::var::{v.get('color')}"
                if _modo_ok(key):
                    return key
    rubro_n = normalizar_rubro(rubro)
    if rubro_n:
        for r in (fb_promo.get('rubros') or []):
            if normalizar_rubro(r) == rubro_n:
                return f'rubro::{rubro_n}'
    return None


def promo_min_override(fb_promo: dict, key: str, sale_mode: str) -> int:
    """Cantidad mínima por modo definida en el chip del producto/variante.
    0 si no hay override (se cae al `cantidad_minima` global de la promo).
    """
    if not key or not sale_mode:
        return 0
    modos_map = fb_promo.get('modos') or {}
    if not isinstance(modos_map, dict):
        return 0
    entry = modos_map.get(key)
    if not isinstance(entry, dict):
        return 0
    mode_entry = entry.get(sale_mode)
    if isinstance(mode_entry, dict):
        return max(0, int(mode_entry.get('min') or 0))
    if isinstance(mode_entry, (int, float)):
        return max(0, int(mode_entry))
    return 0


def promo_a_formato_local(fb_promo: dict) -> dict:
    """Doc de Firestore -> formato de Promotion.calculate_promo_for_cart_item."""
    return {
        'promo_type':        fb_promo.get('tipo', ''),
        'discount_value':    float(fb_promo.get('valor') or 0),
        'required_quantity': int(fb_promo.get('cantidad_requerida') or 1),
        'free_quantity':     max(0, int(fb_promo.get('cantidad_requerida') or 1)
                                    - int(fb_promo.get('cantidad_paga') or 1)),
        'max_quantity':      int(fb_promo.get('cantidad_maxima') or 0),
        'name':              fb_promo.get('nombre', ''),
    }


def evaluar_promo_linea(fb_promo: dict, refs: tuple, qty: int, unit_price: float,
                        color: str = '', sale_mode: str = '', rubro: str = ''):
    """Evalúa UNA promo contra una línea del carrito.

    Devuelve (eff_unit_price, discount_total, label) si aplica; None si no
    (inactiva, no matchea producto/variante/modo, o no llega al mínimo).
    """
    if not fb_promo.get('activo', True):
        return None
    key = promo_match_key(fb_promo, refs, color=color, sale_mode=sale_mode, rubro=rubro)
    if not key:
        return None
    cant_min_global = int(fb_promo.get('cantidad_minima') or 1)
    cant_min_modo   = promo_min_override(fb_promo, key, sale_mode)
    if qty < max(cant_min_global, cant_min_modo):
        return None
    eff, disc, label = Promotion.calculate_promo_for_cart_item(
        promo_a_formato_local(fb_promo), qty, unit_price
    )
    if disc <= 0:
        return None
    return eff, disc, label


def mejor_promo_linea(fb_promos: list, refs: tuple, qty: int, unit_price: float,
                      color: str = '', sale_mode: str = '', rubro: str = ''):
    """La promo que más descuenta para esta línea, o None si ninguna aplica.

    Las promos que dependen del medio de pago quedan afuera: en el carrito
    todavía no se sabe cómo paga el cliente (ver `descuentos_por_pago`).

    Devuelve (fb_promo, eff_unit_price, discount_total, label).
    """
    best = None
    for fb_promo in (fb_promos or []):
        if promo_es_por_pago(fb_promo):
            continue
        r = evaluar_promo_linea(fb_promo, refs, qty, unit_price,
                                color=color, sale_mode=sale_mode, rubro=rubro)
        if r is None:
            continue
        if best is None or r[1] > best[2]:
            best = (fb_promo, r[0], r[1], r[2])
    return best


# ── Promos por medio de pago (se aplican en la pantalla de Cobrar) ──────────

def descuentos_por_pago(lineas: list, datos: list, fb_promos: list,
                        payment_type: str, payment_subtype: str = '') -> dict:
    """Qué descuento por medio de pago le toca a cada renglón del carrito.

    lineas: el carrito tal como se va a cobrar (con el F6 ya repartido).
    datos:  por renglón, {'refs': tuple, 'rubro': str} o None si el renglón
            no es un producto del catálogo (Varios, productos madre).
    Devuelve {indice: (monto, fb_promo)}.

    Reglas:
      - Un renglón que ya tiene una promo propia (promo_id) no suma esta:
        las promos no se apilan, igual que en el carrito.
      - El descuento con nombre (F6) sí convive: lo puso el cajero a mano.
      - Cantidades con decimales (1,5 m) entran por su subtotal.
    """
    promos = [p for p in (fb_promos or [])
              if p.get('activo', True) and promo_es_por_pago(p)
              and promo_vale_con_pago(p, payment_type, payment_subtype)]
    if not promos:
        return {}
    salida = {}
    for i, linea in enumerate(lineas or []):
        dato = datos[i] if i < len(datos or []) else None
        if not dato or linea.get('promo_id'):
            continue
        subtotal = float(linea.get('subtotal') or 0)
        qty = float(linea.get('quantity') or 0)
        if subtotal <= 0 or qty <= 0:
            continue
        _vp = (linea.get('conjunto_vender_por') or '').lower()
        sale_mode = 'pack' if _vp == 'conjunto' else ('unidad' if _vp in ('unidad', 'fraccion') else '')
        color = str(linea.get('conjunto_color') or '').strip()
        entera = abs(qty - round(qty)) < 1e-9
        mejor = None
        for p in promos:
            if entera:
                r = evaluar_promo_linea(p, dato.get('refs') or (), int(round(qty)),
                                        subtotal / qty, color=color, sale_mode=sale_mode,
                                        rubro=dato.get('rubro') or '')
                monto = r[1] if r else 0.0
            else:
                # Metros o kilos: solo los porcentajes tienen sentido.
                key = promo_match_key(p, dato.get('refs') or (), color=color,
                                      sale_mode=sale_mode, rubro=dato.get('rubro') or '')
                monto = 0.0
                if key and p.get('tipo') == 'percentage':
                    monto = subtotal * min(float(p.get('valor') or 0), 100.0) / 100.0
            monto = round(min(monto, subtotal), 2)
            if monto > 0 and (mejor is None or monto > mejor[0]):
                mejor = (monto, p)
        if mejor:
            salida[i] = mejor
    return salida


def aplicar_descuentos_por_pago(lineas: list, descuentos: dict) -> list:
    """Copia del carrito con cada descuento por pago restado de su renglón,
    para que la venta, el ticket y la factura muestren lo que se cobró."""
    salida = []
    for i, linea in enumerate(lineas or []):
        if i not in descuentos:
            salida.append(linea)
            continue
        monto, p = descuentos[i]
        nueva = dict(linea)
        qty = float(linea.get('quantity') or 1) or 1
        nuevo_sub = max(0.0, round(float(linea.get('subtotal') or 0) - monto, 2))
        if not nueva.get('original_price'):
            nueva['original_price'] = float(linea.get('unit_price') or 0)
        nueva['subtotal'] = nuevo_sub
        nueva['unit_price'] = round(nuevo_sub / qty, 4)
        nueva['discount_amount'] = round(float(linea.get('discount_amount') or 0) + monto, 2)
        if linea.get('discount_type') == 'manual':
            # Ya tenía un F6: el ticket no puede decir "10% OFF" con un monto
            # que suma los dos descuentos. Queda como descuento con nombre.
            nueva['descuento_nombre'] = (f"{linea.get('descuento_nombre') or 'Descuento'}"
                                         f" + {p.get('nombre', '')}")
        else:
            nueva['discount_type'] = p.get('tipo', '')
            nueva['discount_value'] = float(p.get('valor') or 0)
        nueva['promo_id'] = p.get('_id', '')
        nueva['promo_label'] = f"[Web] {p.get('nombre', '')}"
        salida.append(nueva)
    return salida


def texto_medios_pago(fb_promo: dict) -> str:
    """'efectivo o transferencia', para los carteles."""
    medios = [str(m).strip().lower() for m in (fb_promo.get('medios_pago') or [])]
    nombres = {'efectivo': 'efectivo', 'transferencia': 'transferencia',
               'debito': 'débito', 'credito': 'crédito'}
    partes = [nombres.get(m, m) for m in medios if m]
    if not partes:
        return ''
    if len(partes) == 1:
        return partes[0]
    return ', '.join(partes[:-1]) + ' o ' + partes[-1]
