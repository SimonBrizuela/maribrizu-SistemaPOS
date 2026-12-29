"""Detalles de pantalla que ya se rompieron una vez y no se ven compilando."""
import os
import re
from pathlib import Path

import pytest

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
pytest.importorskip('PyQt5.QtWidgets')

from PyQt5.QtCore import QRect, Qt  # noqa: E402
from PyQt5.QtTest import QTest  # noqa: E402
from PyQt5.QtWidgets import (QApplication, QPushButton, QTableWidget)  # noqa: E402

from pos_system.database.db_manager import DatabaseManager  # noqa: E402
from pos_system.models.product import Product  # noqa: E402
from pos_system.utils.formato import fecha_ar  # noqa: E402

_ABIERTAS = []


@pytest.fixture(scope='module')
def app():
    yield QApplication.instance() or QApplication([])
    _ABIERTAS.clear()


@pytest.fixture
def db(tmp_path):
    base = DatabaseManager(str(tmp_path / 'pos.db'))
    base.initialize_database()
    return base


def _guardar(w):
    _ABIERTAS.append(w)
    return w


@pytest.mark.parametrize('entra, sale', [
    ('2026-12-29T10:30:00', '29/12/2026 10:30'),
    ('2026-12-29 10:30:59.123', '29/12/2026 10:30'),
    ('2026-12-29', '29/12/2026 00:00'),
    ('ayer', 'ayer'), ('', ''), (None, ''),
])
def test_fecha_ar(entra, sale):
    assert fecha_ar(entra) == sale


def test_fecha_ar_sin_hora():
    assert fecha_ar('2026-12-29T10:30:00', con_hora=False) == '29/12/2026'


class TestCampoDePrecio:
    def campo(self, valor=None):
        from pos_system.ui.components import PriceInput
        c = _guardar(PriceInput())
        if valor is not None:
            c.setValue(valor)
        return c

    @pytest.mark.parametrize('tipeado, vale', [
        ('1500', 1500), ('1.500', 1500), ('1500,50', 1500.5), ('1500.50', 1500.5),
        ('1.148.550', 1148550), ('1.148.550,75', 1148550.75), ('0,5', 0.5),
    ])
    def test_se_puede_tipear_y_vale_lo_que_dice(self, app, tipeado, vale):
        c = self.campo()
        QTest.keyClicks(c._edit, tipeado)
        assert c._edit.text() == tipeado
        assert c.value() == pytest.approx(vale)

    def test_muestra_los_miles_cuando_no_se_escribe(self, app):
        """1148550 no se lee; pero mientras se corrige van sin puntos, porque
        borrar una cifra de "1.500" dejaría "1.50"."""
        from PyQt5.QtGui import QFocusEvent
        from PyQt5.QtCore import QEvent
        c = self.campo(1148550)
        avisos = []
        c.valueChanged.connect(avisos.append)
        assert c._edit.text() == '1.148.550'
        c._edit.focusInEvent(QFocusEvent(QEvent.FocusIn))
        assert c._edit.text() == '1148550'
        c._edit.setText('1500,5')
        c._edit.focusOutEvent(QFocusEvent(QEvent.FocusOut))
        assert c._edit.text() == '1.500,50'
        assert c.value() == pytest.approx(1500.5)
        assert avisos == [1500.5]

    def test_no_entran_letras_ni_signos(self, app):
        c = self.campo()
        QTest.keyClicks(c._edit, '-1a5$0')
        assert c._edit.text() == '150'

    def test_se_corrige_una_cifra_sin_borrar_todo(self, app):
        c = self.campo(3500)
        c._mostrar(miles=False)  # lo que hace el campo al recibir el foco
        c._edit.setCursorPosition(1)
        QTest.keyClick(c._edit, Qt.Key_Delete)
        QTest.keyClicks(c._edit, '9')
        assert c.value() == 3900

    @pytest.mark.parametrize('valor', [1, 900, 1500.5, 1148550, 2666.67])
    def test_lo_que_se_carga_vuelve_igual(self, app, valor):
        assert self.campo(valor).value() == pytest.approx(valor)


def test_cada_icono_del_estilo_existe():
    """Un ícono que falta no avisa: la flecha del combo queda en blanco."""
    from pos_system.ui.theme import ICONOS
    qss = (Path(__file__).parents[1] / 'ui' / 'styles_graphite.qss').read_text(encoding='utf-8')
    nombres = set(re.findall(r'@iconos/([\w@.]+)', qss))
    assert nombres
    for n in nombres:
        assert (Path(ICONOS) / n).is_file(), n
        assert (Path(ICONOS) / n.replace('.png', '@2x.png')).is_file(), n


def test_alinear_cabecera(app):
    from pos_system.ui.tablas import alinear_cabecera
    t = _guardar(QTableWidget(0, 3))
    t.setHorizontalHeaderLabels(['Nombre', 'Precio', 'Fav.'])
    alinear_cabecera(t, derecha=(1,), centro=(2,))
    lados = [t.horizontalHeaderItem(c).textAlignment() & Qt.AlignHorizontal_Mask for c in range(3)]
    assert lados == [Qt.AlignLeft, Qt.AlignRight, Qt.AlignHCenter]


class TestTablaDeProductos:
    @pytest.fixture
    def vista(self, app, db, monkeypatch):
        from pos_system.database import db_manager
        from pos_system.ui import products_view as pv
        p = Product(db)
        p.create({'name': 'CUADERNO', 'price': 1500.0, 'cost': 900.0, 'stock': 2,
                  'barcode': '779001', 'category': 'LIBRERIA'})
        p.create({'name': 'RESMA', 'price': 9000.0, 'cost': 6000.0, 'stock': 80, 'barcode': '779002'})
        monkeypatch.setattr(db_manager, 'DatabaseManager', lambda *a, **k: db)
        return _guardar(pv.ProductsView())

    def fila(self, vista, f=0):
        t = vista.products_table
        return {t.horizontalHeaderItem(c).text(): t.item(f, c).text()
                for c in range(1, t.columnCount())}

    def test_stock_bajo_pone_cada_dato_en_su_columna(self, vista):
        """Mostraba el costo en Descuento, el stock en Costo y el código en Stock."""
        vista.show_low_stock()
        assert vista.products_table.rowCount() == 1
        f = self.fila(vista)
        assert (f['Nombre'], f['Precio'], f['Costo'], f['Stock'], f['Cód. Barras'], f['Descuento']) == (
            'CUADERNO', '$1.500', '$900', '2', '779001', '')

    def test_actualizar_recarga_lo_que_se_buscaba(self, vista, db):
        """Editar un producto encontrado por nombre dejaba el precio viejo a la vista."""
        vista.search_input.setText('cuad')
        vista.filter_products()
        db.execute_update("UPDATE products SET price = 1800 WHERE name = 'CUADERNO'")
        vista.refresh_data()
        assert self.fila(vista)['Precio'] == '$1.800'

    def test_actualizar_en_stock_bajo_sigue_en_stock_bajo(self, app, vista, db):
        vista.show()
        vista.show_low_stock()
        db.execute_update("UPDATE products SET stock = 1 WHERE name = 'RESMA'")
        vista.refresh_data()
        assert vista.products_table.rowCount() == 2
        vista.search_input.setText('resma')
        vista.filter_products()
        vista.refresh_data()
        assert vista.products_table.rowCount() == 1
        assert self.fila(vista)['Nombre'] == 'RESMA'
        vista.hide()


def test_la_limpieza_no_reescribe_lo_ya_marcado(db):
    """Reescribía los mismos 102 productos en cada arranque."""
    p = Product(db)
    viejo = p.create({'name': 'GOMA', 'price': 100.0, 'stock': 3})
    queda = p.create({'name': 'GOMA', 'price': 100.0, 'stock': 5})
    db.execute_update("UPDATE products SET firebase_id = 'abc' WHERE id = ?", (queda,))
    with db.get_connection() as c:
        c.execute('PRAGMA foreign_keys = OFF')
        c.execute("INSERT INTO sales (id, total_amount, payment_type) VALUES (1, 100, 'cash')")
        c.execute('INSERT INTO sale_items (sale_id, product_id, product_name, quantity, unit_price, '
                  "original_price, subtotal) VALUES (1, ?, 'GOMA', 1, 100, 100, 100)", (viejo,))
        c.commit()
    db.cleanup_duplicate_products()
    foto = db.execute_query('SELECT * FROM products WHERE id = ?', (viejo,))[0]
    assert foto['name'] == '[DUPLICADO] GOMA' and foto['stock'] == 0
    db.execute_update("UPDATE products SET updated_at = '2020-01-01' WHERE id = ?", (viejo,))
    db.cleanup_duplicate_products()
    assert db.execute_query('SELECT updated_at FROM products WHERE id = ?',
                            (viejo,))[0]['updated_at'] == '2020-01-01'
    assert db.execute_query('SELECT name, stock FROM products WHERE id = ?',
                            (queda,))[0] == {'name': 'GOMA', 'stock': 5}


class TestTurno:
    def test_confirmar_se_lee(self, app, db, monkeypatch):
        """El fondo de la barra le ganaba al botón: letra blanca sobre blanco."""
        from pos_system.database import db_manager
        from pos_system.ui.turno_dialog import TurnoDialog
        monkeypatch.setattr(db_manager, 'DatabaseManager', lambda *a, **k: db)
        d = _guardar(TurnoDialog(None, current_user={'username': 'x', 'role': 'admin'}))
        d._timer.stop()
        d.show()
        app.processEvents()
        boton = next(b for b in d.findChildren(QPushButton) if b.objectName() == 'confirmBtn')
        assert boton.grab().toImage().pixelColor(12, boton.height() // 2).name() == '#c1521f'
        d.hide()


@pytest.mark.parametrize('alto', [582, 688, 1000])
def test_el_cobro_entra_en_la_pantalla(app, monkeypatch, alto):
    from pos_system.ui import sales_view as sv

    class Pantalla:
        def availableGeometry(self):
            return QRect(0, 0, 1093, alto)

    monkeypatch.setattr(sv.QApplication, 'primaryScreen', staticmethod(lambda: Pantalla()))
    carrito = [{'product_name': 'X', 'quantity': 1, 'unit_price': 10, 'subtotal': 10}] * 9
    d = _guardar(sv.PaymentDialog(None, total=90.0, cart=carrito))
    d.show()
    app.processEvents()
    assert d.height() <= alto
    d.hide()


@pytest.mark.parametrize('tipo, entero, cerrados', [
    ('caja', 'Caja entera', 'Cajas cerradas'), ('rollo', 'Rollo entero', 'Rollos cerrados'),
    ('unidad', 'Unidad entera', 'Unidades cerradas'), ('pack', 'Pack entero', 'Packs cerrados'),
    ('carton', 'Cartón entero', 'Cartones cerrados'), ('goma_eva', 'Goma Eva entera', 'Gomas Eva cerradas'),
    ('inventado', 'Otro entero', 'Otros cerrados'),
])
def test_los_conjuntos_se_nombran_bien(tipo, entero, cerrados):
    from pos_system.models.conjunto import cerrados_de, nombre_entero
    assert (nombre_entero(tipo), cerrados_de(tipo)) == (entero, cerrados)


def test_la_clave_de_fabrica_se_muestra_solo_mientras_sirve(app, db):
    from pos_system.models.user import User, _hash_password
    from pos_system.ui.login_dialog import LoginDialog
    from PyQt5.QtWidgets import QLabel

    def cartel():
        d = _guardar(LoginDialog(db))
        return next(x for x in d.findChildren(QLabel) if 'admin123' in x.text()).isHidden()

    assert not cartel()
    assert User(db).tiene_clave_de_fabrica()
    db.execute_update("UPDATE users SET password_hash = ? WHERE username = 'admin'", (_hash_password('otra'),))
    assert cartel()
    assert User(db).authenticate('admin', 'otra')


# En otro proceso: si esto se rompe, Qt no da un error, mata a Python.
_CERRAR_CON_CARGA = """
import gc, os, sys, time
sys.path.insert(0, sys.argv[1])
os.environ['QT_QPA_PLATFORM'] = 'offscreen'
from PyQt5.QtCore import QEvent, QThread
from PyQt5.QtWidgets import QApplication
import pos_system.database.db_manager as dbm
base = dbm.DatabaseManager(sys.argv[2]); base.initialize_database()
dbm.DatabaseManager = lambda *a, **k: base
from pos_system.ui import sales_history_view as h
from pos_system.ui.hilos import arrancar_hilo, esperar_hilos
h.DatabaseManager = dbm.DatabaseManager
h.Sale.get_all = lambda self, *a, **k: time.sleep(0.4) or []
app = QApplication([])
v = h.SalesHistoryView(None)
assert v._loader_thread.isRunning() or v._loader_thread.isFinished()
v.refresh_data(); v.show(); app.processEvents()
v.close(); v.deleteLater(); del v
app.processEvents(); app.sendPostedEvents(None, QEvent.DeferredDelete); gc.collect()

class Lento(QThread):
    hecho = False
    def run(self):
        time.sleep(0.3); Lento.hecho = True

t = Lento(); arrancar_hilo(t); del t; gc.collect()

class Escucha(QThread):
    def run(self):
        self.exec_()

e = Escucha(); arrancar_hilo(e); time.sleep(0.2)
t0 = time.monotonic(); esperar_hilos(5)
assert Lento.hecho and e.isFinished() and time.monotonic() - t0 < 3
print('sigue vivo'); sys.stdout.flush()
os._exit(0)
"""


def test_cerrar_una_pantalla_con_una_carga_en_curso_no_tira_el_programa(tmp_path):
    import subprocess
    import sys
    raiz = str(Path(__file__).parents[2])
    r = subprocess.run([sys.executable, '-c', _CERRAR_CON_CARGA, raiz, str(tmp_path / 'h.db')],
                       capture_output=True, text=True, timeout=60)
    assert r.returncode == 0 and 'sigue vivo' in r.stdout, r.stderr[-800:]


def test_ningun_hilo_se_arranca_suelto():
    """Todo QThread de las pantallas pasa por `arrancar_hilo`."""
    ui = Path(__file__).parents[1] / 'ui'
    sueltos = [f'{f.name}: {linea.strip()}' for f in ui.glob('*.py')
               for linea in f.read_text(encoding='utf-8').splitlines()
               if re.search(r'(worker|_loader_thread|_listener|hilo|\bw)\.start\(\)', linea)
               and f.name != 'hilos.py']
    assert sueltos == []
    import importlib
    for f in ui.glob('*.py'):
        if 'arrancar_hilo(' in f.read_text(encoding='utf-8'):
            assert hasattr(importlib.import_module(f'pos_system.ui.{f.stem}'), 'arrancar_hilo'), f.name


@pytest.mark.parametrize('palabra, n, sale', [
    ('unidad', 1, 'unidad'), ('unidad', 45, 'unidades'), ('pack', 8, 'packs'),
    ('caja', 2, 'cajas'), ('ítem', 0, 'ítems'), ('línea', 1, 'línea'), ('', 3, ''),
])
def test_plural(palabra, n, sale):
    from pos_system.utils.formato import plural
    assert plural(palabra, n) == sale


@pytest.mark.parametrize('ancho, alto', [(1093, 582), (1366, 728), (1920, 1040)])
def test_el_teclado_de_variantes_no_se_encima(app, monkeypatch, ancho, alto):
    """En notebooks las teclas se montaban una sobre otra y el 0 quedaba cortado."""
    from PyQt5.QtGui import QScreen
    from pos_system.ui import mp_variant_dialog as mp
    monkeypatch.setattr(QScreen, 'availableGeometry', lambda s: QRect(0, 0, ancho, alto))
    monkeypatch.setattr(mp, '_SCALE_CACHE', None)
    hoja = {'id': 'n1', 'nombre': 'Azul', 'precio_venta': 480, 'presentaciones': [
        {'id': 'p1', 'tipo': 'unidad', 'label': 'Unidad', 'stock': 45, 'precio_venta': 480}]}
    d = _guardar(mp.MPVariantDialog({'id': 'm1', 'nombre': 'Marcador'}, [hoja], []))
    d.show()
    for _ in range(3):
        d._on_agregar_subtotal()
        d._on_card_clicked(hoja)
    app.processEvents()
    assert d.width() <= ancho and d.height() <= alto
    teclado = d.findChild(mp._Keypad)
    teclas = {b.text(): b for b in teclado.findChildren(QPushButton)}
    filas = [teclas[t].geometry() for t in ('7', '4', '1', '0')]
    for arriba, abajo in zip(filas, filas[1:]):
        assert arriba.bottom() < abajo.top()
    assert filas[-1].bottom() <= teclado.height()
    fin = d._btn_ok.mapTo(d, d._btn_ok.rect().bottomLeft()).y()
    assert fin <= d.height()


def test_el_buscador_avisa_cuando_no_hay_nada(app, db):
    from pos_system.ui.sales_view import SpotlightDialog
    Product(db).create({'name': 'CUADERNO RAYADO', 'price': 500.0, 'stock': 4})
    d = _guardar(SpotlightDialog(None, db=db, initial_text='zzzz'))
    d.show()
    d._do_search()
    assert not d._sin_resultados.isHidden() and 'zzzz' in d._sin_resultados.text()
    d.search_input.setText('cuaderno')
    d._do_search()
    assert d._results and d._sin_resultados.isHidden()


def test_un_precio_cargado_se_corrige_con_el_teclado_de_verdad(app):
    """Con foco real: entra, se corrige la última cifra y sale."""
    from PyQt5.QtWidgets import QLineEdit, QVBoxLayout, QWidget
    from pos_system.ui.components import PriceInput
    w = _guardar(QWidget())
    v = QVBoxLayout(w)
    c, otro = PriceInput(), QLineEdit()
    v.addWidget(otro)
    v.addWidget(c)
    c.setValue(3500)
    w.show()
    app.setActiveWindow(w)
    otro.setFocus()
    app.processEvents()
    assert c._edit.text() == '3.500'
    c._edit.setFocus()
    app.processEvents()
    assert c._edit.text() == '3500'
    QTest.keyClick(c._edit, Qt.Key_End)
    QTest.keyClick(c._edit, Qt.Key_Backspace)
    assert c.value() == 350
    QTest.keyClicks(c._edit, '9')
    otro.setFocus()
    app.processEvents()
    assert c.value() == 3509 and c._edit.text() == '3.509'
