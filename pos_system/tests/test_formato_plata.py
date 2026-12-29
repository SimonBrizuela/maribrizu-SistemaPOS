"""Un solo formato de plata en pantalla, y lo tipeado se lee como se escribe acá.

"1.500" en Varios 2 emitía una factura de $1,50, y en el cobro era $1,50 de
efectivo recibido.
"""
import os

import pytest

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')

from pos_system.utils.formato import leer_plata, numero_ar, plata  # noqa: E402


@pytest.mark.parametrize('n,esperado', [
    (0, '$0'), (None, '$0'), (950, '$950'), (1500, '$1.500'), (1148450.0, '$1.148.450'),
    (1500.5, '$1.500,50'), (0.1 + 0.2, '$0,30'), (999.999, '$1.000'), ('x', '$0'),
])
def test_plata(n, esperado):
    assert plata(n) == esperado


def test_numero_negativo():
    assert numero_ar(-1500.5) == '-1.500,50'


@pytest.mark.parametrize('texto,esperado', [
    ('1500', 1500), ('1.500', 1500), ('1.234.567', 1234567), ('1500,50', 1500.5),
    ('1.500,50', 1500.5), ('$ 1.500', 1500), ('12.5', 12.5), ('1500.00', 1500), ('0,5', 0.5),
])
def test_leer_plata(texto, esperado):
    assert leer_plata(texto) == pytest.approx(esperado)


@pytest.mark.parametrize('texto', ['', None, '  ', 'abc', '.', ',', '-5', '1e5', 'nan', '1.2.3'])
def test_lo_que_no_es_un_importe_no_se_inventa(texto):
    assert leer_plata(texto) is None


@pytest.mark.parametrize('n', [0, 7, 1500, 1500.5, 999999.99, 1148450])
def test_lo_que_se_muestra_se_puede_volver_a_leer(n):
    assert leer_plata(plata(n)) == pytest.approx(n)


# ── En las ventanas ─────────────────────────────────────────────────────────

pytest.importorskip('PyQt5.QtWidgets')
from PyQt5.QtWidgets import QApplication  # noqa: E402

_ABIERTAS = []


@pytest.fixture(scope='module')
def app():
    yield QApplication.instance() or QApplication([])
    _ABIERTAS.clear()


@pytest.mark.parametrize('teclas,importe,visto', [
    ('1500', 1500, '1.500'), ('1.500', 1500, '1.500'), ('1500.5', 1500.5, '1.500,5'),
    ('12.50', 12.5, '12,50'), ('1500.505', 1500.5, '1.500,50'), ('0.505', 0.5, '0,50'),
])
def test_teclado_del_cobro(teclas, importe, visto):
    from pos_system.ui.sales_view import PaymentDialog
    buf = ''
    for t in teclas:
        buf = PaymentDialog._sumar_tecla(buf, t)
    assert float(buf) == pytest.approx(importe)
    assert PaymentDialog._fmt_input(buf) == visto


def test_varios_con_punto_de_miles(app):
    from pos_system.ui.sales_view import VariosItemDialog
    d = VariosItemDialog()
    _ABIERTAS.append(d)
    d.name_input.setText('Cuaderno')
    d.price_input.setText('1.500')
    d._on_ok()
    assert d.unit_price == 1500


def test_varios_2_con_punto_de_miles(app, monkeypatch):
    """Es el que emite la factura de AFIP directo."""
    from PyQt5.QtWidgets import QDialog, QLineEdit
    from pos_system.ui import sales_view as sv

    def tipear(dlg):
        _ABIERTAS.append(dlg)
        dlg.findChild(QLineEdit).setText('1.500')
        return QDialog.Accepted
    monkeypatch.setattr(QDialog, 'exec_', tipear)

    from PyQt5.QtWidgets import QWidget
    padre = QWidget()
    _ABIERTAS.append(padre)
    assert sv.SalesView._ask_varios2_amount(padre) == 1500


def test_descuento_fijo_con_punto_de_miles(app):
    from pos_system.ui.descuento_dialog import DescuentoDialog
    carrito = [{'product_id': 1, 'product_name': 'X', 'quantity': 1, 'unit_price': 9000.0,
                'subtotal': 9000.0, 'original_price': 9000.0, 'discount_amount': 0}]
    d = DescuentoDialog(None, cart=carrito)
    _ABIERTAS.append(d)
    d.rb_monto.setChecked(True)
    d.valor_input.setText('1.500')
    assert d.calcular()[0] == pytest.approx(1500)


def test_retiro_de_caja_con_punto_de_miles(app):
    from pos_system.ui.components import PriceInput
    c = PriceInput()
    _ABIERTAS.append(c)
    avisos = []
    c.valueChanged.connect(avisos.append)
    c._edit.setText('1.500')
    assert c.value() == 1500
    assert avisos[-1] == 1500


def test_el_campo_bloqueado_se_ve_gris(app):
    """`setReadOnly` estaba definido dos veces y ganaba el que no pintaba."""
    from pos_system.ui.components import PriceInput
    c = PriceInput()
    _ABIERTAS.append(c)
    c.setReadOnly(True)
    assert c.isReadOnly()
    assert '#f2efe9' in c._edit.styleSheet()
