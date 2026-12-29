"""
Promos por rubro y por medio de pago.

    python -m pytest pos_system/tests/test_promos_rubro_pago.py -q

Nace del pedido de Navidad 2026: "toda la juguetería con 10% pagando en
efectivo o transferencia, que lo haga el sistema solo". Con el local lleno el
cajero se olvida de ponerlo a mano.

  · la promo va a un rubro entero, sin elegir producto por producto,
  · el rubro se compara sin tildes (el catálogo tiene JUGUETERÍA y LIBRERIA),
  · en el carrito no se aplica: todavía no se sabe cómo paga el cliente,
  · en Cobrar se aplica con efectivo, transferencia o mixto, y no con tarjeta,
  · no se apila con otra promo del mismo renglón; con el F6 sí convive.
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.abspath(__file__)))))

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')

from pos_system.utils.formato import plata  # noqa: E402
from pos_system.utils.promos import (  # noqa: E402
    aplicar_descuentos_por_pago, descuentos_por_pago, medios_del_pago,
    mejor_promo_linea, normalizar_rubro, promo_match_key, promo_vale_con_pago,
    texto_medios_pago,
)

JUGUETERIA = {
    '_id': 'PROMO_JUG',
    'nombre': 'JUGUETERIA',
    'tipo': 'percentage',
    'valor': 10,
    'cantidad_minima': 1,
    'cantidad_maxima': 0,
    'productos': [],
    'variantes': [],
    'modos': {},
    'rubros': ['JUGUETERÍA'],
    'medios_pago': ['efectivo', 'transferencia'],
    'activo': True,
}

REFS_PELUCHE = ('FB_PELUCHE', '779000000001', '10', 'PELUCHE LABUBU')
REFS_RESMA = ('FB_RESMA', '779000000002', '11', 'RESMA PAMPA')


def linea(nombre, qty, precio, **extra):
    d = {'product_id': 1, 'product_name': nombre, 'quantity': qty,
         'unit_price': precio, 'subtotal': round(qty * precio, 2),
         'promo_id': None, 'discount_amount': 0}
    d.update(extra)
    return d


# ── Rubro ────────────────────────────────────────────────────────────────────

def test_el_rubro_se_compara_sin_tildes_ni_mayusculas():
    assert normalizar_rubro('Juguetería ') == 'JUGUETERIA'
    assert normalizar_rubro('JUGUETERÍA') == normalizar_rubro('jugueteria')
    assert normalizar_rubro(None) == ''


def test_la_promo_de_rubro_reconoce_cualquier_producto_del_rubro():
    assert promo_match_key(JUGUETERIA, REFS_PELUCHE, rubro='JUGUETERIA')
    assert promo_match_key(JUGUETERIA, REFS_RESMA, rubro='LIBRERÍA') is None
    assert promo_match_key(JUGUETERIA, REFS_RESMA, rubro='') is None


def test_rubro_sin_medio_de_pago_se_aplica_en_el_carrito():
    promo = dict(JUGUETERIA, medios_pago=[])
    best = mejor_promo_linea([promo], REFS_PELUCHE, 2, 19100.0, rubro='JUGUETERÍA')
    assert best is not None
    assert best[2] == pytest.approx(3820.0)


def test_la_promo_por_medio_de_pago_no_toca_el_carrito():
    assert mejor_promo_linea([JUGUETERIA], REFS_PELUCHE, 1, 19100.0, rubro='JUGUETERÍA') is None


# ── Medio de pago ────────────────────────────────────────────────────────────

@pytest.mark.parametrize('tipo,sub,vale', [
    ('cash', 'Efectivo', True),
    ('transfer', 'Transferencia', True),
    ('mixed', 'Mixto', True),
    ('transfer', 'T. DEBITO', False),
    ('transfer', 'T. CREDITO', False),
    ('', '', False),
])
def test_que_medios_de_pago_califican(tipo, sub, vale):
    assert promo_vale_con_pago(JUGUETERIA, tipo, sub) is vale


def test_medios_del_pago():
    assert medios_del_pago('mixed') == {'efectivo', 'transferencia'}
    assert medios_del_pago('transfer', 'T. DEBITO') == {'debito'}


def test_texto_para_los_carteles():
    assert texto_medios_pago(JUGUETERIA) == 'efectivo o transferencia'
    assert texto_medios_pago({'medios_pago': []}) == ''


# ── Descuento en Cobrar ──────────────────────────────────────────────────────

def _carrito():
    lineas = [
        linea('PELUCHE LABUBU', 2, 19100.0),
        linea('RESMA PAMPA', 1, 9000.0),
        linea('Varios', 1, 500.0, is_varios=True, product_id=None),
        linea('AUTITO CON PROMO', 3, 1000.0, promo_id='OTRA',
              discount_amount=300.0, subtotal=2700.0),
    ]
    datos = [
        {'refs': REFS_PELUCHE, 'rubro': 'JUGUETERÍA'},
        {'refs': REFS_RESMA, 'rubro': 'LIBRERÍA'},
        None,
        {'refs': ('FB_AUTO', '', '12', 'AUTITO'), 'rubro': 'JUGUETERIA'},
    ]
    return lineas, datos


def test_efectivo_descuenta_solo_la_jugueteria_sin_otra_promo():
    lineas, datos = _carrito()
    d = descuentos_por_pago(lineas, datos, [JUGUETERIA], 'cash', 'Efectivo')
    assert list(d) == [0]
    assert d[0][0] == pytest.approx(3820.0)


def test_con_tarjeta_no_hay_descuento():
    lineas, datos = _carrito()
    assert descuentos_por_pago(lineas, datos, [JUGUETERIA], 'transfer', 'T. CREDITO') == {}


def test_promo_inactiva_no_descuenta():
    lineas, datos = _carrito()
    apagada = dict(JUGUETERIA, activo=False)
    assert descuentos_por_pago(lineas, datos, [apagada], 'cash', 'Efectivo') == {}


def test_el_renglon_queda_con_el_precio_cobrado_y_la_promo():
    lineas, datos = _carrito()
    d = descuentos_por_pago(lineas, datos, [JUGUETERIA], 'transfer', 'Transferencia')
    nuevas = aplicar_descuentos_por_pago(lineas, d)
    peluche = nuevas[0]
    assert peluche['subtotal'] == pytest.approx(34380.0)
    assert peluche['unit_price'] == pytest.approx(17190.0)
    assert peluche['original_price'] == pytest.approx(19100.0)
    assert peluche['discount_amount'] == pytest.approx(3820.0)
    assert peluche['promo_id'] == 'PROMO_JUG'
    assert nuevas[1] is lineas[1]  # lo que no tiene promo no se toca
    assert lineas[0]['subtotal'] == pytest.approx(38200.0)  # el original sigue intacto


def test_convive_con_el_f6_y_se_calcula_sobre_lo_ya_descontado():
    lineas, datos = _carrito()
    lineas[0] = dict(lineas[0], subtotal=36290.0, discount_type='manual',
                     discount_amount=1910.0, original_price=19100.0)
    lineas[0]['descuento_nombre'] = 'Jubilados'
    d = descuentos_por_pago(lineas, datos, [JUGUETERIA], 'cash', 'Efectivo')
    assert d[0][0] == pytest.approx(3629.0)
    # En el ticket no puede decir "10% OFF" con un monto que suma los dos.
    nueva = aplicar_descuentos_por_pago(lineas, d)[0]
    assert nueva['discount_type'] == 'manual'
    assert nueva['descuento_nombre'] == 'Jubilados + JUGUETERIA'
    assert nueva['discount_amount'] == pytest.approx(1910.0 + 3629.0)


def test_metros_o_kilos_con_porcentaje():
    lineas = [linea('CINTA RASO', 1.5, 1000.0)]
    datos = [{'refs': ('FB_CINTA',), 'rubro': 'JUGUETERIA'}]
    d = descuentos_por_pago(lineas, datos, [JUGUETERIA], 'cash', 'Efectivo')
    assert d[0][0] == pytest.approx(150.0)


# ── La pantalla de Cobrar ────────────────────────────────────────────────────

@pytest.fixture(scope='module')
def app():
    pytest.importorskip('PyQt5.QtWidgets')
    from PyQt5.QtWidgets import QApplication
    yield QApplication.instance() or QApplication([])


def test_cobrar_cambia_el_total_segun_el_medio(app):
    from pos_system.ui import sales_view
    lineas, datos = _carrito()
    total = sum(l['subtotal'] for l in lineas)  # 38200 + 9000 + 500 + 2700
    dlg = sales_view.PaymentDialog(None, total=total, cart=lineas,
                                   promos_pago=[JUGUETERIA], datos_pago=datos)
    try:
        # Arranca en efectivo: ya viene con el 10% de la juguetería.
        assert dlg.payment_type == 'cash'
        assert dlg.total == pytest.approx(total - 3820.0)
        assert dlg.total_lbl.text() == plata(total - 3820.0)
        assert not dlg._promo_pago_lbl.isHidden()
        assert 'JUGUETERIA' in dlg._promo_pago_lbl.text()

        dlg._set_payment('transfer')  # entra en T. Débito
        assert dlg.total == pytest.approx(total)
        assert 'pagando en efectivo o transferencia' in dlg._promo_pago_lbl.text()

        dlg._set_subtype('Transferencia', dlg._subtype_btns['Transferencia'])
        assert dlg.total == pytest.approx(total - 3820.0)

        dlg._set_payment('mixed')
        assert dlg.total == pytest.approx(total - 3820.0)

        dlg._set_payment('cash')
        dlg._raw_amount = '50000'
        dlg._confirm()
        assert dlg.change_given == pytest.approx(50000 - (total - 3820.0))
        assert dlg.cart[0]['promo_id'] == 'PROMO_JUG'
        assert dlg.descuento_pago_monto == pytest.approx(3820.0)
        assert dlg.descuento_pago_detalle == 'JUGUETERIA: -$3.820'
    finally:
        dlg.deleteLater()


def test_cobrar_sin_promos_por_pago_queda_igual(app):
    from pos_system.ui import sales_view
    lineas, _datos = _carrito()
    dlg = sales_view.PaymentDialog(None, total=1000.0, cart=lineas)
    try:
        dlg._set_payment('transfer')
        assert dlg.total == pytest.approx(1000.0)
        assert dlg.cart == lineas
        assert dlg._promo_pago_lbl is None
    finally:
        dlg.deleteLater()
