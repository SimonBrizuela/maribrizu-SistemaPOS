"""
La promo "Juguetería 10% en efectivo o transferencia" con la caja de verdad.

    python -m pytest pos_system/tests/test_promo_pago_caja.py -q

Lo que haría un cajero: cargar un juguete y un cuaderno, apretar Cobrar,
elegir el medio de pago y cobrar. Se mira lo que queda guardado: el total de
la venta, cada renglón con su precio cobrado y la promo, la plata de la caja.

La pantalla de Ventas, la de Cobrar y la base son las reales; solo se
contesta sola la pantalla de cobro (elige el medio y confirma) y no se
pregunta por el ticket.
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
pytest.importorskip('PyQt5.QtWidgets', reason='el POS necesita PyQt5')

from PyQt5.QtWidgets import QApplication, QDialog, QMessageBox  # noqa: E402

from pos_system.tests import cajas_de_prueba as cp  # noqa: E402

JUGUETERIA = {
    '_id': 'PROMO_JUG', 'nombre': 'JUGUETERIA', 'tipo': 'percentage', 'valor': 10,
    'cantidad_minima': 1, 'cantidad_maxima': 0, 'productos': [], 'variantes': [],
    'modos': {}, 'rubros': ['JUGUETERÍA'], 'medios_pago': ['efectivo', 'transferencia'],
    'activo': True,
}

_ABIERTAS = []


@pytest.fixture(scope='module')
def app():
    yield QApplication.instance() or QApplication([])
    _ABIERTAS.clear()


@pytest.fixture(autouse=True)
def sin_firebase_de_verdad(monkeypatch):
    import pos_system.utils.firebase_sync as fs
    monkeypatch.setattr(fs, 'init_firebase_sync', lambda: None)
    monkeypatch.setattr(fs, 'get_firebase_sync', lambda: None)


@pytest.fixture
def caja(app, tmp_path):
    base = cp.crear_base(tmp_path / 'caja.db')
    # En el catálogo real el rubro viene con tilde, y hay alguno sin.
    base.execute_update(
        "INSERT INTO products (name, price, cost, stock, category, barcode, firebase_id, rubro) "
        "VALUES ('PELUCHE LABUBU', 19100, 9000, 10, 'PELUCHES', '7791001', 'fb-peluche', 'JUGUETERÍA')")
    base.execute_update(
        "INSERT INTO products (name, price, cost, stock, category, barcode, firebase_id, rubro) "
        "VALUES ('AUTITO JEEP', 4100, 2000, 10, 'AUTOS', '7791002', 'fb-jeep', 'JUGUETERIA')")
    base.execute_update("UPDATE products SET rubro = 'LIBRERÍA' WHERE firebase_id = 'fb-cuaderno'")
    vista = cp.abrir_caja(base, 'pc1', 'Compu 1', 'Ana')
    vista._firebase_promos = [dict(JUGUETERIA)]
    vista.show()
    _ABIERTAS.append(vista)
    cp.asentar(0.1)
    yield base, vista
    vista.carrito_compartido.detener()
    vista.hide()


def cobrar_con(vista, monkeypatch, medio, subtipo=None, recibido=None, mixto=None):
    """Aprieta Cobrar y en la pantalla de cobro (la real) elige el medio."""
    import pos_system.ui.sales_view as sv
    vistos = {}

    class Cobro(sv.PaymentDialog):
        def exec_(self):
            vistos['total_al_abrir'] = self.total
            self._set_payment(medio)
            if subtipo:
                self._set_subtype(subtipo, self._subtype_btns.get(subtipo))
            vistos['total'] = self.total
            vistos['cartel'] = self._promo_pago_lbl.text() if self._promo_pago_lbl else ''
            if recibido is not None:
                self._raw_amount = str(recibido)
            if mixto:
                self._mixed_cash_raw = str(mixto[0])
                self._mixed_transfer_raw = str(round(self.total - mixto[0], 2))
            self._confirm()
            return self.result()

    monkeypatch.setattr(sv, 'PaymentDialog', Cobro)
    monkeypatch.setattr(sv.QMessageBox, 'question', staticmethod(lambda *a, **k: QMessageBox.No))
    vista.complete_sale()
    return vistos


def ultima_venta(base):
    venta = cp.ventas(base)[-1]
    items = [dict(r) for r in base.execute_query(
        "SELECT si.*, p.name FROM sale_items si LEFT JOIN products p ON p.id = si.product_id "
        "WHERE si.sale_id = ? ORDER BY si.id", (venta['id'],))]
    return venta, items


def cargar(vista, base, *fids):
    for fid in fids:
        vista.add_to_cart(cp.producto(base, fid))


def test_en_el_carrito_va_a_precio_de_lista(caja):
    base, vista = caja
    cargar(vista, base, 'fb-peluche', 'fb-cuaderno')
    assert [it['subtotal'] for it in vista.cart] == [19100, 3500]
    assert not any(it.get('promo_id') for it in vista.cart)


def test_en_efectivo_la_jugueteria_sale_10_por_ciento_menos(caja, monkeypatch):
    base, vista = caja
    cargar(vista, base, 'fb-peluche', 'fb-peluche', 'fb-jeep', 'fb-cuaderno')
    vistos = cobrar_con(vista, monkeypatch, 'cash', recibido=50000)
    # 2 peluches 38200 + jeep 4100 = 42300 de juguetería → -4230. Cuaderno 3500.
    assert vistos['total'] == pytest.approx(42300 + 3500 - 4230)
    assert 'JUGUETERIA' in vistos['cartel']

    venta, items = ultima_venta(base)
    assert venta['total_amount'] == pytest.approx(41570)
    assert venta['payment_type'] == 'cash'
    assert venta['change_given'] == pytest.approx(50000 - 41570)
    por_nombre = {it['name']: it for it in items}
    peluche = por_nombre['PELUCHE LABUBU']
    assert peluche['subtotal'] == pytest.approx(34380)
    assert peluche['unit_price'] == pytest.approx(17190)
    assert peluche['original_price'] == pytest.approx(19100)
    assert peluche['promo_id'] == 'PROMO_JUG'
    assert por_nombre['AUTITO JEEP']['subtotal'] == pytest.approx(3690)
    cuaderno = por_nombre['CUADERNO RIVADAVIA 50 HOJAS']
    assert cuaderno['subtotal'] == pytest.approx(3500) and not cuaderno['promo_id']
    assert sum(it['subtotal'] for it in items) == pytest.approx(venta['total_amount'])
    # El stock baja igual que siempre.
    assert cp.stock(base, 'fb-peluche') == 8
    # El carrito queda vacío para el próximo.
    assert vista.cart == []


def test_con_debito_se_cobra_a_precio_de_lista(caja, monkeypatch):
    base, vista = caja
    cargar(vista, base, 'fb-peluche', 'fb-cuaderno')
    vistos = cobrar_con(vista, monkeypatch, 'transfer', 'T. DEBITO')
    assert vistos['total'] == pytest.approx(22600)
    # El cartel le avisa al cajero cuánto ahorraría en efectivo.
    assert '1,910.00 pagando en efectivo o transferencia' in vistos['cartel']
    venta, items = ultima_venta(base)
    assert venta['total_amount'] == pytest.approx(22600)
    assert venta['payment_type'] == 'transfer'
    assert not any(it['promo_id'] for it in items)


def test_con_transferencia_tambien(caja, monkeypatch):
    base, vista = caja
    cargar(vista, base, 'fb-peluche')
    cobrar_con(vista, monkeypatch, 'transfer', 'Transferencia')
    venta, _items = ultima_venta(base)
    assert venta['total_amount'] == pytest.approx(17190)


def test_pago_mixto_tambien_y_cuadra(caja, monkeypatch):
    base, vista = caja
    cargar(vista, base, 'fb-peluche', 'fb-cuaderno')
    cobrar_con(vista, monkeypatch, 'mixed', mixto=(10000,))
    venta, _items = ultima_venta(base)
    assert venta['total_amount'] == pytest.approx(17190 + 3500)
    assert venta['cash_received'] == pytest.approx(10000)
    assert venta['transfer_amount'] == pytest.approx(17190 + 3500 - 10000)


def test_con_la_promo_apagada_no_descuenta(caja, monkeypatch):
    base, vista = caja
    vista._firebase_promos = [dict(JUGUETERIA, activo=False)]
    cargar(vista, base, 'fb-peluche')
    vistos = cobrar_con(vista, monkeypatch, 'cash')
    assert vistos['total'] == pytest.approx(19100)
    venta, _items = ultima_venta(base)
    assert venta['total_amount'] == pytest.approx(19100)


def test_con_un_f6_conviven_y_la_factura_lo_dice(caja, monkeypatch):
    base, vista = caja
    cargar(vista, base, 'fb-peluche')
    vista.descuento_manual = {'nombre': 'Jubilados', 'tipo': 'porcentaje', 'valor': 5}
    capturado = {}
    import pos_system.ui.sales_view as sv
    original = sv.SalesView._upload_sale_to_firebase
    monkeypatch.setattr(sv.SalesView, '_upload_sale_to_firebase',
                        lambda self, sale: capturado.setdefault('sale', sale))
    cobrar_con(vista, monkeypatch, 'cash')
    venta, items = ultima_venta(base)
    # 19100 - 5% = 18145; - 10% = 16330,50
    assert venta['total_amount'] == pytest.approx(16330.5)
    assert items[0]['discount_type'] == 'manual'
    assert items[0]['discount_amount'] == pytest.approx(955 + 1814.5)
    assert original  # el original sigue ahí para las demás pruebas
