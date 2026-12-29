"""Lo que hacía lento al mostrador, y los arreglos que no pueden volver atrás."""
import json
import os
import threading
import time

import pytest

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')
pytest.importorskip('PyQt5.QtWidgets')

from PyQt5.QtWidgets import (QApplication, QHeaderView, QTableWidget,  # noqa: E402
                             QTableWidgetItem)

from pos_system.database.db_manager import DatabaseManager  # noqa: E402
from pos_system.models.product import Product  # noqa: E402
from pos_system.utils.stock_links import has_links  # noqa: E402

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


def _producto(db, nombre, **campos):
    pid = Product(db).create({'name': nombre, 'price': 100.0, 'stock': campos.pop('stock', 1)})
    for k, v in campos.items():
        db.execute_update(f'UPDATE products SET {k} = ? WHERE id = ?', (v, pid))
    return pid


def test_contar_stock_bajo_da_lo_mismo_que_la_lista(db):
    """El cartel y la lista no pueden decir dos números distintos."""
    _producto(db, 'POCO', stock=2)
    _producto(db, 'AGOTADO', stock=0)
    _producto(db, 'SOBRA', stock=90)
    _producto(db, 'RESMA', stock=15, stock_min=20)
    _producto(db, 'IMPRESION', stock=1,
              vinculaciones=json.dumps([{'doc_id': '9', 'cantidad': 1}]))
    _producto(db, 'IMPRESION VIEJA', stock=1, vinculado_a='9', vinculado_cantidad=1)
    _producto(db, 'VINCULO VACIO', stock=1, vinculaciones='[]')
    _producto(db, 'VINCULO SIN CANTIDAD', stock=1, vinculado_a='9', vinculado_cantidad=0)
    _producto(db, 'CINTA', stock=5, es_conjunto=1, conjunto_contenido=25, conjunto_total=2)
    _producto(db, 'CINTA LLENA', stock=5, es_conjunto=1, conjunto_contenido=25, conjunto_total=200)
    _producto(db, 'CARTULINA', stock=5, es_conjunto=1, conjunto_contenido=50, conjunto_total=304,
              conjunto_colores=json.dumps([{'color': 'Rojo', 'unidades': 0, 'restante': 1}]))
    p = Product(db)
    lista = [x for x in p.get_low_stock(threshold=3) if (x['stock'] or 0) > 0 and not has_links(x)]
    assert sorted(x['name'] for x in lista) == [
        'CARTULINA', 'CINTA', 'POCO', 'RESMA', 'VINCULO SIN CANTIDAD', 'VINCULO VACIO']
    assert p.contar_stock_bajo(threshold=3) == len(lista)


def test_la_base_queda_en_wal(db):
    """Se pide una vez por archivo, no en cada consulta: hay que verificar que quede."""
    assert db.execute_query('PRAGMA journal_mode')[0]['journal_mode'] == 'wal'
    otra = DatabaseManager(str(db.db_path))
    assert otra.execute_query('PRAGMA journal_mode')[0]['journal_mode'] == 'wal'


def test_llenando_mide_las_columnas_al_final_y_las_deja_automaticas(app):
    from pos_system.ui.tablas import llenando
    t = QTableWidget(1, 2)
    _ABIERTAS.append(t)
    h = t.horizontalHeader()
    h.setSectionResizeMode(0, QHeaderView.Stretch)
    h.setSectionResizeMode(1, QHeaderView.ResizeToContents)
    with pytest.raises(RuntimeError):
        with llenando(t):
            t.setItem(0, 1, QTableWidgetItem('un texto bastante más largo que la columna'))
            raise RuntimeError
    assert h.sectionResizeMode(0) == QHeaderView.Stretch
    assert h.sectionResizeMode(1) == QHeaderView.ResizeToContents
    assert t.updatesEnabled()
    assert t.columnWidth(1) >= t.sizeHintForColumn(1)


class _Ventas:
    """SalesView sin pantalla: solo lo que usa el catálogo en memoria."""

    def __new__(cls, db):
        from pos_system.ui.sales_view import SalesView

        class Reloj:
            arranques = 0

            def start(self):
                self.arranques += 1

        class V:
            pass
        for n in ('_ensure_catalog_cache', '_armar_catalogo', '_invalidate_catalog_cache',
                  '_precalentar_catalogo'):
            setattr(V, n, getattr(SalesView, n))
        V._norm_search = staticmethod(SalesView._norm_search)
        v = V()
        v.db, v._catalog_cache, v._catalog_haystack = db, None, None
        v._catalog_version, v._catalog_lock, v._catalog_timer = 0, threading.Lock(), Reloj()
        return v


def test_el_catalogo_se_vuelve_a_armar_solo_cuando_cambia(db):
    _producto(db, 'CUADERNO')
    v = _Ventas(db)
    v._ensure_catalog_cache()
    _producto(db, 'BIROME')
    v._invalidate_catalog_cache()
    assert v._catalog_timer.arranques == 1
    v._precalentar_catalogo()
    limite = time.time() + 5
    while v._catalog_cache is None and time.time() < limite:
        time.sleep(0.01)
    nombres = [p['name'] for p in v._catalog_cache]
    assert 'BIROME' in nombres
    assert len(v._catalog_haystack) == len(v._catalog_cache)


def test_un_cambio_mientras_se_arma_no_deja_el_catalogo_viejo(db):
    """El hilo leyó, entró una venta y recién ahí guardaba: quedaba lo viejo."""
    pid = _producto(db, 'CUADERNO')
    v = _Ventas(db)
    original, vueltas = v._armar_catalogo, []

    def armar():
        r = original()
        if not vueltas:
            Product(db).update(pid, price=999.0)
            v._invalidate_catalog_cache()
        vueltas.append(1)
        return r
    v._armar_catalogo = armar
    v._ensure_catalog_cache()
    assert len(vueltas) == 2
    assert [p['price'] for p in v._catalog_cache if p['id'] == pid] == [999.0]


class TestDesdeOtroHilo:
    """QTimer.singleShot desde un hilo sin Qt no dispara nunca: después de una
    sincronización pedida por el admin, la pantalla quedaba con lo viejo."""

    def ventana(self):
        from PyQt5.QtWidgets import QMainWindow
        from pos_system.ui.main_window import MainWindow

        w = MainWindow.__new__(MainWindow)
        QMainWindow.__init__(w)
        w._sig_en_pantalla.connect(w._correr_en_pantalla)
        _ABIERTAS.append(w)
        return w

    def test_la_tarea_corre_en_el_hilo_de_la_pantalla(self, app):
        w, donde = self.ventana(), []
        h = threading.Thread(target=lambda: w._sig_en_pantalla.emit(
            lambda: donde.append(threading.current_thread())))
        h.start()
        h.join()
        limite = time.time() + 3
        while not donde and time.time() < limite:
            app.processEvents()
        assert donde == [threading.main_thread()]

    def test_no_quedan_timers_lanzados_desde_hilos(self):
        """Los que quedan en la ventana corren todos en el hilo de Qt."""
        import inspect
        from pos_system.ui.main_window import MainWindow
        for metodo in ('_run_sync_worker', '_cmd_reconcile_orphans', '_cmd_purge_by_codes',
                       '_sync_promos_now'):
            assert 'singleShot' not in inspect.getsource(getattr(MainWindow, metodo)), metodo


def test_el_cajero_tambien_recibe_los_precios_del_arranque(app, monkeypatch):
    """Sin pestaña Productos el aviso del arranque reventaba y Ventas no se enteraba."""
    from pos_system.ui import main_window as mw

    class Vista:
        refrescos = 0

        def refresh_data(self):
            self.refrescos += 1

    monkeypatch.setattr(mw.Toast, 'info', lambda *a, **k: None)

    class Cajero:
        products_view = None
        sales_view = Vista()
        _refrescar_por_stock = mw.MainWindow._refrescar_por_stock
        _check_low_stock_badge = mw.MainWindow._check_low_stock_badge
    c = Cajero()
    mw.MainWindow._on_delta_sync_done(c, 3)
    assert c.sales_view.refrescos == 1


def test_ultimo_acceso_del_cajero_se_lee(app, db):
    from pos_system.models.user import User
    from pos_system.ui.users_view import UsersView
    User(db).ensure_default_admin()
    db.execute_update("UPDATE users SET last_login = '2026-04-12T12:39:17.819200'")
    v = UsersView.__new__(UsersView)
    from PyQt5.QtWidgets import QWidget
    QWidget.__init__(v)
    _ABIERTAS.append(v)
    v.db, v.user_model, v.current_user = db, User(db), {'id': 1, 'role': 'admin'}
    v.table = QTableWidget(0, 6, v)
    v.refresh_data()
    assert v.table.item(0, 5).text() == '12/04/2026 12:39'
