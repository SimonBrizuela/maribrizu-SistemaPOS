"""
Abrir todas las pantallas del POS, de verdad.

Que un archivo compile no dice nada: los diálogos revientan al construirse, no
al importarse. Un campo que cambió de nombre, un producto sin un dato que el
layout da por hecho, un `QSS` global que deja el texto ilegible — todo eso
aparece recién cuando la ventana se arma, y hasta ahora aparecía con el cliente
enfrente.

Esta prueba construye las 12 pestañas y los 15 diálogos del POS contra una base
temporal, los muestra y los cierra. No prueba qué hacen: prueba que se puedan
abrir, que es la falla que más veces llegó al mostrador.

Corre sin pantalla (`QT_QPA_PLATFORM=offscreen`). Si no hay PyQt5, se saltea.
"""
import os
import sys

import gc

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

os.environ.setdefault('QT_QPA_PLATFORM', 'offscreen')

pytest.importorskip('PyQt5.QtWidgets', reason='el POS necesita PyQt5 para abrir pantallas')

from PyQt5.QtCore import QEvent
from PyQt5.QtWidgets import QApplication  # noqa: E402

from pos_system.database.db_manager import DatabaseManager  # noqa: E402
from pos_system.models.cash_register import CashRegister  # noqa: E402
from pos_system.models.product import Product  # noqa: E402
from pos_system.models.sale import Sale  # noqa: E402
from pos_system.models.user import User  # noqa: E402


@pytest.fixture(autouse=True)
def sin_firebase_de_verdad(monkeypatch):
    """Ventas y Promociones arrancan en otro hilo la conexión a Firebase con la
    cuenta de servicio de la PC. En una prueba eso es escribir contra la base
    del local, y con dos ventanas en el mismo proceso el hilo de gRPC tiraba
    abajo Python entero (access violation al abrir la segunda)."""
    import pos_system.utils.firebase_sync as fs
    monkeypatch.setattr(fs, 'init_firebase_sync', lambda: None)
    monkeypatch.setattr(fs, 'get_firebase_sync', lambda: None)


@pytest.fixture(scope='module')
def app():
    """Una sola QApplication para todo el módulo: Qt no admite dos."""
    aplicacion = QApplication.instance() or QApplication([])
    yield aplicacion
    try:
        import matplotlib.pyplot as plt
        plt.close('all')
    except Exception:
        pass
    aplicacion.processEvents()


@pytest.fixture(scope='module')
def local(tmp_path_factory):
    """Un local con lo mínimo para que las pantallas tengan algo que mostrar.

    Varias vistas hacen `DatabaseManager()` sin argumentos, que apunta a la base
    real de la PC. Se la cambia por la temporal en todos los módulos que ya la
    importaron, o la prueba escribiría sobre las ventas del local.
    """
    ruta = str(tmp_path_factory.mktemp('pos') / 'pantallas.db')
    base = DatabaseManager(ruta)
    base.initialize_database()

    import pos_system.database.db_manager as dbm
    original = dbm.DatabaseManager

    class BaseDePrueba(original):
        def __new__(cls, *a, **k):
            return base

    # Se anota dónde se pisó para poder devolverlo todo: si queda puesto, las
    # demás pruebas del archivo siguiente reciben ESTA base en vez de la suya y
    # fallan por algo que no tiene que ver con lo que están probando.
    pisados = [dbm]
    dbm.DatabaseManager = BaseDePrueba
    for mod in list(sys.modules.values()):
        if (mod and getattr(mod, '__name__', '').startswith('pos_system')
                and getattr(mod, 'DatabaseManager', None) is original):
            mod.DatabaseManager = BaseDePrueba
            pisados.append(mod)

    User(base).ensure_default_admin()
    admin = User(base).get_by_username('admin')
    CashRegister(base).open_register(initial_amount=1000.0)
    pid = Product(base).create({'name': 'CUADERNO PRUEBA', 'price': 3000.0,
                                'stock': 20, 'category': 'LIBRERIA'})
    sid = Sale(base).create({
        'total_amount': 3000.0, 'payment_type': 'cash', 'cash_received': 3000.0,
        'items': [{'product_id': pid, 'product_name': 'CUADERNO PRUEBA',
                   'quantity': 1, 'unit_price': 3000.0}]})

    datos = {
        'db': base,
        'admin': admin,
        'venta': Sale(base).get_by_id(sid),
        'sale_id': sid,
        'carrito': [{'product_id': pid, 'product_name': 'CUADERNO PRUEBA',
                     'quantity': 2, 'unit_price': 3000.0, 'subtotal': 6000.0,
                     'original_price': 3000.0, 'discount_amount': 0,
                     'discount_type': None, 'promo_id': None}],
        # Un rollo de 25 m: 3 cerrados y 10 sueltos.
        'conjunto': dict(Product(base).get_by_id(pid), es_conjunto=1,
                         conjunto_tipo='rollo', conjunto_unidad_medida='metros',
                         conjunto_contenido=25, conjunto_unidades=3,
                         conjunto_restante=10, conjunto_total=85,
                         conjunto_precio_unidad=200.0),
    }
    yield datos

    for mod in pisados:
        mod.DatabaseManager = original


def destruir(app, w):
    """Cierra la pantalla y la suelta del todo antes de abrir la siguiente.

    Cada pantalla se destruye acá, entera, mientras la QApplication está viva.

    Antes se las guardaba en una lista hasta el final del módulo, para que el
    recolector de Python no las fuera soltando en cualquier orden. Eso evitaba
    un crash y traía otro: siete ventanas vivas a la vez en un proceso sin
    pantalla, y Qt se llevaba puesto el proceso entero al abrir la siguiente
    —sin ninguna prueba en rojo, así que la suite "pasaba" sin haber corrido.
    Reventaba o no según cuánto tardara la salida por consola, que es la peor
    forma de fallar que hay. Soltándolas de a una no queda ninguna acumulada.

    Las tres vueltas son necesarias y en este orden: `processEvents` corre los
    `deleteLater` ya agendados, `sendPostedEvents` fuerza los que esos
    destructores agendan a su vez (los hijos del widget), y el `gc.collect`
    saca los envoltorios de Python que quedaron sin dueño. Sacando cualquiera
    de las tres, vuelve a caerse.
    """
    w.close()
    app.processEvents()
    w.setParent(None)
    w.deleteLater()
    app.processEvents()
    app.sendPostedEvents(None, QEvent.DeferredDelete)
    app.processEvents()
    gc.collect()


def abrir(app, construir):
    """Arma la pantalla, la muestra, procesa los eventos y la cierra."""
    w = construir()
    w.show()
    app.processEvents()
    destruir(app, w)


# ── Las pestañas ──────────────────────────────────────────────────────────

def pestanas(d):
    from pos_system.ui.cash_view import CashView
    from pos_system.ui.dashboard import DashboardView
    from pos_system.ui.fiados_view import FiadosView
    from pos_system.ui.fiscal_view import FiscalView
    from pos_system.ui.observations_view import ObservationsView
    from pos_system.ui.pedidos_web_view import PedidosWebView
    from pos_system.ui.presupuestos_view import PresupuestosView
    from pos_system.ui.products_view import ProductsView
    from pos_system.ui.promos_readonly_view import PromosReadOnlyView
    from pos_system.ui.promotions_view import PromotionsView
    from pos_system.ui.sales_history_view import SalesHistoryView
    from pos_system.ui.sales_view import SalesView
    from pos_system.ui.users_view import UsersView

    u = d['admin']
    return {
        'Ventas':        lambda: SalesView(None, current_user=u),
        'Caja':          lambda: CashView(None, current_user=u),
        'Historial':     lambda: SalesHistoryView(None),
        'Observaciones': lambda: ObservationsView(None, current_user=u),
        'Presupuestos':  lambda: PresupuestosView(None, current_user=u),
        'Fiados':        lambda: FiadosView(None, current_user=u),
        'Pedidos web':   lambda: PedidosWebView(None, current_user=u),
        'Promociones':   lambda: PromosReadOnlyView(None),
        'Productos':     lambda: ProductsView(None),
        'Fiscal AFIP':   lambda: FiscalView(None),
        'Cajeros':       lambda: UsersView(None, current_user=u),
        'Dashboard':     lambda: DashboardView(None),
        'Promos (alta)': lambda: PromotionsView(None),
    }


@pytest.mark.parametrize('nombre', list(pestanas({'admin': {}}).keys()))
def test_la_pestana_abre(app, local, nombre):
    abrir(app, pestanas(local)[nombre])


# ── Los diálogos ──────────────────────────────────────────────────────────

def dialogos(d):
    from pos_system.ui.arca_perfil_dialog import ArcoPerfilDialog
    from pos_system.ui.cliente_perfil_dialog import ClientePerfilDialog
    from pos_system.ui.conjunto_dialog import ConjuntoDialog
    from pos_system.ui.descuento_dialog import DescuentoDialog
    from pos_system.ui.editar_colores_dialog import EditarColoresDialog
    from pos_system.ui.factura_dialog import FacturaDialog
    from pos_system.ui.fiado_dialogs import FiadoClienteDialog, FiadoClientePicker
    from pos_system.ui.fiados_view import MontoDialog
    from pos_system.ui.login_dialog import LoginDialog
    from pos_system.ui.mp_variant_dialog import MPVariantDialog
    from pos_system.ui.nota_credito_dialog import NotaCreditoDialog
    from pos_system.ui.presupuesto_dialog import PresupuestoDialog
    from pos_system.ui.promotions_view import PromoDialog
    from pos_system.ui.sales_history_view import EditSaleDialog
    from pos_system.ui.sales_view import PaymentDialog
    from pos_system.ui.sync_progress_dialog import SyncProgressDialog
    from pos_system.ui.turno_dialog import TurnoDialog

    return {
        'Login':            lambda: LoginDialog(d['db']),
        'Turno':            lambda: TurnoDialog(None, current_user=d['admin']),
        'Cobro':            lambda: PaymentDialog(None, total=6000.0, cart=d['carrito']),
        'Descuento (F6)':   lambda: DescuentoDialog(None, cart=d['carrito']),
        'Editar venta':     lambda: EditSaleDialog(None, sale=d['venta']),
        'Conjunto':         lambda: ConjuntoDialog(d['conjunto']),
        'Editar colores':   lambda: EditarColoresDialog(d['conjunto'], d['db']),
        'Factura':          lambda: FacturaDialog(None, sale=d['venta']),
        'Nota de crédito':  lambda: NotaCreditoDialog({
                                'total': 3000.0, 'tipo': 'C', 'punto_venta': 1,
                                'numero': 1, 'cae': '123', 'sale_id': d['sale_id']}),
        'Perfil ARCA':      lambda: ArcoPerfilDialog(None),
        'Perfil cliente':   lambda: ClientePerfilDialog(None),
        'Presupuesto':      lambda: PresupuestoDialog(None),
        'Variante madre':   lambda: MPVariantDialog({'id': 'p', 'nombre': 'X'}, [], []),
        'Sincronización':   lambda: SyncProgressDialog(None),
        'Promo (alta)':     lambda: PromoDialog(None),
        'Cliente fiado':    lambda: FiadoClienteDialog(None),
        'Buscar cliente':   lambda: FiadoClientePicker(None, db=d['db']),
        'Pago a cuenta':    lambda: MontoDialog(None, titulo='Pago a cuenta'),
    }


@pytest.mark.parametrize('nombre', list(dialogos({
    'db': None, 'admin': {}, 'carrito': [], 'venta': {}, 'conjunto': {}, 'sale_id': 0,
}).keys()))
def test_el_dialogo_abre(app, local, nombre):
    abrir(app, dialogos(local)[nombre])


def test_la_ventana_principal_abre_con_todas_sus_pestanas(app, local, monkeypatch):
    """El POS entero, como lo ve el cajero al entrar.

    Arma la ventana con las diez pestañas adentro de una: es lo que agarra un
    error que sólo aparece cuando conviven, aunque por separado abran bien.

    Se le neutralizan tres cosas que no hacen a lo que se prueba y que sin
    alguien delante dejan el proceso colgado:

      · los listeners de Firebase, el heartbeat de la PC y el escucha de
        comandos remotos;
      · el diálogo de turno, que se abre solo 300 ms después y espera respuesta;
      · el `closeEvent`, que con la caja abierta pregunta "¿seguro que querés
        salir?" en un modal — cerrar la ventana sin nadie que conteste se
        llevaba puesto el proceso entero.
    """
    from pos_system.ui.main_window import MainWindow

    monkeypatch.setattr(MainWindow, '_start_realtime_sync_listeners',
                        lambda self: None, raising=True)
    monkeypatch.setattr(MainWindow, '_iniciar_pedidos_web', lambda self: None, raising=True)
    monkeypatch.setattr(MainWindow, '_prompt_turno', lambda self: None, raising=True)
    monkeypatch.setattr(MainWindow, 'closeEvent',
                        lambda self, ev: ev.accept(), raising=True)

    w = MainWindow(current_user=local['admin'])
    try:
        w.show()
        app.processEvents()
        titulos = [w.tabs.tabText(i) for i in range(w.tabs.count())]
        assert 'Ventas' in titulos
        assert 'Fiados' in titulos
        assert 'Historial' in titulos
        assert 'Presupuestos' in titulos
        assert 'Pedidos web' in titulos
        # Con un admin se ven también las pestañas restringidas.
        assert 'Productos' in titulos
        assert 'Cajeros' in titulos
        assert 'Fiscal AFIP' in titulos
    finally:
        destruir(app, w)


def test_el_cartel_de_caja_sale_y_se_lee(app, local, monkeypatch):
    """El cartel rojo de "no hay caja abierta", dibujado de verdad.

    Nace oculto —si apareciera siempre no lo miraría nadie— y cuando sale tiene
    que decir qué pasa y qué hacer, con el botón para abrir la caja a mano.
    """
    import pos_system.ui.main_window as mw
    from pos_system.ui.main_window import MainWindow
    from pos_system.utils.caja_guard import estado_de_caja

    monkeypatch.setattr(MainWindow, '_start_realtime_sync_listeners',
                        lambda self: None, raising=True)
    monkeypatch.setattr(MainWindow, '_iniciar_pedidos_web', lambda self: None, raising=True)
    monkeypatch.setattr(MainWindow, '_prompt_turno', lambda self: None, raising=True)
    monkeypatch.setattr(MainWindow, 'closeEvent',
                        lambda self, ev: ev.accept(), raising=True)
    # El aviso flotante se anota en una lista global de Qt que sobrevive a la
    # prueba y después revienta la del archivo siguiente: acá sólo interesa que
    # se dispare, no el widget.
    sonaron = []
    monkeypatch.setattr(mw, 'Toast',
                        lambda *a, **k: sonaron.append(a[1] if len(a) > 1 else ''),
                        raising=True)

    w = MainWindow(current_user=local['admin'])
    try:
        w.show()
        app.processEvents()
        assert not w._caja_banner.isVisible(), 'el cartel no puede estar puesto siempre'

        # El sábado: la PC tiene abierta la 123 y en Firebase no hay ninguna.
        aviso = estado_de_caja({'id': 123, 'status': 'open'},
                               {'id': 126, 'status': 'closed',
                                'updated_at': '2026-09-04T20:29:00-03:00'})
        w._on_caja_guard_slot(aviso)
        app.processEvents()

        assert w._caja_banner.isVisible()
        texto = w._caja_banner_label.text()
        assert 'No hay ninguna caja abierta' in texto
        assert '123' in texto
        assert w._caja_banner_btn.isVisible(), 'el admin tiene que poder ir a abrirla'
        assert sonaron == ['No hay ninguna caja abierta'], 'el aviso nuevo también suena'

        # El mismo problema en el siguiente tic no vuelve a sonar: el cartel ya está.
        w._on_caja_guard_slot(aviso)
        app.processEvents()
        assert len(sonaron) == 1

        # Abren la caja: el cartel se baja solo.
        w._on_caja_guard_slot(None)
        app.processEvents()
        assert not w._caja_banner.isVisible()
    finally:
        destruir(app, w)


@pytest.fixture(scope='module')
def ventana_cajero(app, local):
    """Una sola ventana del POS con un cajero para las pruebas que la necesitan.

    Con cuatro ventanas enteras en el mismo proceso sin pantalla, Qt se cae al
    mostrar la cuarta (sin mensaje): las pruebas del cajero comparten esta.
    """
    import pos_system.ui.main_window as mw
    import pos_system.utils.firebase_sync as fs
    from pos_system.ui.main_window import MainWindow

    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(MainWindow, '_start_realtime_sync_listeners', lambda self: None, raising=True)
        mp.setattr(MainWindow, '_iniciar_pedidos_web', lambda self: None, raising=True)
        mp.setattr(MainWindow, '_prompt_turno', lambda self: None, raising=True)
        mp.setattr(MainWindow, 'closeEvent', lambda self, ev: ev.accept(), raising=True)
        mp.setattr(mw, 'Toast', lambda *a, **k: None, raising=True)
        mp.setattr(fs, 'init_firebase_sync', lambda: None)
        mp.setattr(fs, 'get_firebase_sync', lambda: None)
        w = MainWindow(current_user=dict(local['admin'], role='cajero'))
        w.show()
        app.processEvents()
        yield w
        destruir(app, w)


def test_ninguna_tecla_queda_definida_dos_veces(app, ventana_cajero):
    """F1 y F5 estaban en la ventana y en Ventas: con el mismo atajo activo dos
    veces Qt no ejecuta ninguno, y buscar con F1 no hacía nada."""
    from PyQt5.QtWidgets import QShortcut
    w = ventana_cajero
    for i in range(w.tabs.count()):
        w.tabs.setCurrentIndex(i)
        app.processEvents()
        teclas = [s.key().toString() for s in w.findChildren(QShortcut)
                  if s.isEnabled() and s.parentWidget().isVisible()]
        repetidas = {x for x in teclas if teclas.count(x) > 1}
        assert not repetidas, (w.tabs.tabText(i), repetidas)
        assert {'F1', 'F5', 'F9'} <= set(teclas)
    w.tabs.setCurrentIndex(0)


def test_al_cajero_el_cartel_avisa_pero_no_le_ofrece_abrir_la_caja(app, ventana_cajero):
    """El cajero no tiene pestaña Caja: el botón sería un callejón sin salida.

    Se le avisa igual —es el que está vendiendo— pero el cartel le dice que
    avise al encargado en vez de mandarlo a abrir algo que no puede.
    """
    from pos_system.utils.caja_guard import estado_de_caja

    w = ventana_cajero
    assert 'Caja' not in [w.tabs.tabText(i) for i in range(w.tabs.count())]
    assert w._puede_abrir_caja is False

    aviso = estado_de_caja({'id': 123, 'status': 'open'},
                           {'id': 126, 'status': 'closed',
                            'updated_at': '2026-09-04T20:29:00-03:00'},
                           puede_abrir=w._puede_abrir_caja)
    w._on_caja_guard_slot(aviso)
    app.processEvents()

    assert w._caja_banner.isVisible(), 'el que vende tiene que enterarse igual'
    assert not w._caja_banner_btn.isVisible()
    assert 'Avisale al encargado' in w._caja_banner_label.text()

    # Y si igual se dispara la acción, no lo lleva a ninguna pestaña ajena.
    antes = w.tabs.currentIndex()
    w._ir_a_caja()
    assert w.tabs.currentIndex() == antes


def test_pedido_web_la_franja_avisa_en_cualquier_pestana_y_se_va_si_otra_caja_lo_acepta(app, ventana_cajero):
    """Lo que ve el cajero parado en Ventas cuando entra un pedido de la tienda.

    Antes era un cartel de 9 segundos encima del botón Cobrar. Ahora es una
    franja debajo del encabezado que no tapa nada, suena al llegar y se va en
    cuanto cualquier caja acepta el pedido.
    """
    from PyQt5.QtCore import QObject, pyqtSignal
    from PyQt5.QtGui import QFont

    # Dobles propios, sin el cliente de Firestore: importar gRPC con ventanas
    # del POS abiertas en un proceso sin pantalla lo tira abajo.
    class VigiaFalso(QObject):
        cambiaron = pyqtSignal(object)
        estado_conexion = pyqtSignal(bool)

        def iniciar(self):
            pass

        def detener(self):
            pass

    class _Doc:
        exists = False

        def collection(self, _n):
            return self

        def document(self, _i):
            return self

        def get(self):
            return self

        def to_dict(self):
            return {}

    class NubeFalsa:
        db = _Doc()

        def __init__(self, pedidos):
            self.pedidos = pedidos

        def marcar_visto(self, ids):
            pass

    def pedido(pid, **extra):
        return {'id': pid, 'estado': 'nuevo', 'visto': False, 'total': 1000, 'entrega': {'modo': 'retiro'},
                'cliente': {'nombre': 'Ana'}, 'items': [], **extra}

    w = ventana_cajero
    w.tabs.setCurrentWidget(w.sales_view)
    app.processEvents()
    # El cajero no tiene pestaña Caja: su pantalla no puede quedar suelta
    # encima del logo y del título.
    assert not w.cash_view.isVisible()
    # Las pestañas se miden con la letra que dibuja el QSS (600 → Bold en Qt 5).
    assert w.tabs.font().weight() == QFont.Bold

    sonidos = []
    w._franja_pedidos._sonar = lambda: sonidos.append(1)
    vista = w.pedidos_web_view
    vista.quien = lambda: {'pc_id': 'CAJA1-aaaa', 'pc_nombre': 'CAJA1', 'cajero': 'Mari'}
    nube, vigia = NubeFalsa({}), VigiaFalso()
    vista.conectar(vigia, nube)
    vista._reloj_cobros.stop()
    vigia.cambiaron.emit({})
    app.processEvents()
    assert not w._franja_pedidos.isVisible()

    nube.pedidos['n1'] = pedido('n1', codigo='K7M2')
    vigia.cambiaron.emit({'n1': dict(nube.pedidos['n1'])})
    app.processEvents()
    assert w.tabs.currentWidget() is w.sales_view
    assert w._franja_pedidos.isVisible()
    assert 'K7M2' in w._franja_pedidos._detalle.text()
    assert sonidos == [1]

    # Otra caja lo acepta: la franja se va sola y no vuelve a sonar.
    nube.pedidos['n1']['estado'] = 'preparando'
    vigia.cambiaron.emit({'n1': dict(nube.pedidos['n1'])})
    app.processEvents()
    assert not w._franja_pedidos.isVisible()
    w._franja_pedidos._ultimo_sonido = -10_000
    w._franja_pedidos.revisar_recordatorio()
    assert sonidos == [1]
    assert w.tabs.tabText(w.tabs.indexOf(vista)) == 'Pedidos web'

    # "Ver pedido" lleva a la pestaña con el pedido abierto.
    nube.pedidos['n2'] = pedido('n2', codigo='P5HE')
    vigia.cambiaron.emit({pid: dict(p) for pid, p in nube.pedidos.items()})
    app.processEvents()
    w._franja_pedidos._boton.click()
    app.processEvents()
    assert w.tabs.currentWidget() is vista and vista._seleccion == 'n2'
    assert not w._franja_pedidos.isVisible(), 'con la pestaña a la vista la franja sobra'


# ── El caso que motivó todo esto ──────────────────────────────────────────

def test_editar_una_venta_mixta_no_le_cambia_el_medio_de_pago(app, local):
    """El diálogo sólo ofrecía Efectivo y Transferencia: abrir una venta mixta
    y aceptar la convertía en transferencia sin que nadie lo eligiera."""
    from pos_system.ui.sales_history_view import EditSaleDialog

    mixta = dict(local['venta'], payment_type='mixed', total_amount=10000.0,
                 cash_received=4000.0, change_given=0.0, transfer_amount=6000.0)
    dlg = EditSaleDialog(None, sale=mixta)
    try:
        dlg.show()
        app.processEvents()
        assert [dlg.pay_combo.itemText(i) for i in range(dlg.pay_combo.count())] \
            == ['Efectivo', 'Transferencia', 'Mixto']
        assert dlg.pay_combo.currentData() == 'mixed'
        dlg._on_accept()
        assert dlg.new_payment_type == 'mixed'
    finally:
        destruir(app, dlg)
