from PyQt5.QtWidgets import (QWidget, QVBoxLayout, QHBoxLayout, QTableWidget,
                             QTableWidgetItem, QPushButton, QLineEdit, QLabel,
                             QComboBox, QMessageBox, QSpinBox, QDoubleSpinBox,
                             QDialog, QFormLayout, QSplitter, QFrame, QGridLayout,
                             QSizePolicy, QListWidget, QListWidgetItem, QAbstractItemView,
                             QHeaderView, QApplication, QScrollArea, QInputDialog,
                             QTextEdit, QDialogButtonBox)
from PyQt5.QtCore import Qt, QSize, QTimer, pyqtSignal, QThread
from PyQt5.QtGui import QFont, QColor, QKeySequence, QIntValidator, QValidator
from datetime import datetime
import os
import json
import subprocess
import platform
import logging

logger = logging.getLogger(__name__)

from pos_system.models.product import Product
from pos_system.models.conjunto import total_variedad
from pos_system.models.sale import Sale
from pos_system.models.cash_register import CashRegister
from pos_system.models.promotion import Promotion
from pos_system.utils.promos import (
    promo_match_key as _promo_match_key_pura,
    promo_min_override as _promo_min_override_pura,
    mejor_promo_linea as _mejor_promo_linea,
    descuentos_por_pago as _descuentos_por_pago,
    aplicar_descuentos_por_pago as _aplicar_descuentos_por_pago,
    promo_vale_con_pago as _promo_vale_con_pago,
    promo_es_por_pago as _promo_es_por_pago,
    texto_medios_pago as _texto_medios_pago,
)
from pos_system.utils.pdf_generator import PDFGenerator
from pos_system.utils.stock_links import has_links, effective_stock, build_target_index, shown_stock, es_ilimitado
from pos_system.utils.precio_usd import (
    es_usd as _es_usd, convertir_producto as _convertir_usd,
    tiene_precios_usd as _tiene_precios_usd,
)
from pos_system.utils.cotizacion_usd import get_cotizacion as _get_cotizacion
from pos_system.ui.conjunto_dialog import ConjuntoDialog, UNIDADES as _CONJ_UNIDADES, TIPOS as _CONJ_TIPOS, parse_colores as _conj_parse_colores
from pos_system.models.presupuesto import Presupuesto
from pos_system.models.pending_cart import PendingCart
from pos_system.models.fiado import Fiado, nuevo_entrega_id
from pos_system.ui.presupuesto_dialog import PresupuestoDialog
from pos_system.models.mother_product import MotherProduct, Node, Discount
from pos_system.ui.mp_variant_dialog import MPVariantDialog
from pos_system.models import carrito_vivo as _vivo
from pos_system.ui.otras_cajas import OtrasCajasCard, CarritoAjenoDialog, AvisoVenta
from pos_system.utils.carritos_vivos import CarritoCompartido
from pos_system.utils import nombre_caja as _nombre_caja


def _fmt_qty(q):
    """Formatea una cantidad eliminando ceros finales: 1.0 -> '1', 0.3 -> '0.3', 2.55 -> '2.55'."""
    q = float(q or 0)
    if q == int(q):
        return str(int(q))
    return f"{q:.2f}".rstrip('0').rstrip('.')


def _marca_de_dolar(product):
    """A cuanto estaba el dolar cuando entro este producto al carrito.

    Viaja con el renglon hasta `ventas_por_dia` (ver `_campos_de_dolar` en
    firebase_sync). Solo aparece en productos que se compran en dolares; en el
    resto el renglon queda igual que siempre.

    Es la unica forma de reconstruir despues el margen de lo importado: el
    costo en pesos del catalogo es el de hoy, no el del dia de la venta.
    """
    if not isinstance(product, dict) or not _es_usd(product):
        return {}
    try:
        cot = float(_get_cotizacion().valor() or 0)
    except Exception:
        return {}
    if cot <= 0:
        return {}
    salida = {'usd_cotizacion': cot}
    for origen, destino in (('precio_usd', 'usd_precio'), ('costo_usd', 'usd_costo')):
        try:
            v = float(product.get(origen) or 0)
        except (TypeError, ValueError):
            v = 0
        if v > 0:
            salida[destino] = v
    return salida


def _fmt_money(n):
    """Formatea monto: entero sin decimales, con decimales muestra hasta 2.
    100 -> '100', 100.5 -> '100.50', 100.555 -> '100.56'."""
    n = float(n or 0)
    if round(n, 2) == int(round(n, 2)):
        return f"{int(round(n)):,}"
    return f"{n:,.2f}"


# ── Stock para el buscador ────────────────────────────────────────────────
def stock_resumen(p, db=None, targets_index=None):
    """Disponibilidad de una entrada del catálogo, lista para mostrar.

    Unifica los tres tipos de producto del sistema para que el buscador pueda
    (a) ordenar dejando arriba lo que hay y (b) mostrar el detalle sin abrir el
    producto:

      - Plano       → stock propio (o el de sus fuentes si está vinculado).
      - Conjunto    → conjunto_total, con una fila por variedad/color.
      - Madre (mp_*)→ una fila por variante × presentación.

    Devuelve dict con:
      disponible : float — >0 si hay algo, inf para servicios. Es la clave de orden.
      chip       : str   — texto corto para la píldora de la fila.
      titulo     : str   — encabezado del globo de detalle.
      filas      : list[dict] — desglose. Cada fila:
                     label  : str
                     valor  : str
                     accion : dict|None — con qué preselección abrir el diálogo
                              de venta si el cajero clickea esa fila.
    """
    is_mp   = bool(p.get('is_mp'))
    mp_kind = p.get('mp_kind') or ''

    # ── Producto Madre: variantes × presentaciones ──
    if is_mp and mp_kind == 'madre':
        from pos_system.ui.mp_variant_dialog import _build_stock_text
        filas, con_stock = [], 0
        for hoja in (p.get('mp_hojas') or []):
            nombre_hoja = str(hoja.get('nombre') or '—')
            presentaciones = hoja.get('presentaciones') or []
            if not presentaciones:
                # Hoja sin presentaciones: se vende como unidad simple, sin
                # control de stock. Cuenta como disponible.
                filas.append({
                    'label': nombre_hoja, 'valor': 'unidad simple',
                    'accion': {'tipo': 'mp', 'node_id': hoja.get('id'),
                               'presentation_id': None, 'label': nombre_hoja},
                })
                con_stock += 1
                continue
            for pres in presentaciones:
                etiqueta = str(pres.get('label') or pres.get('tipo') or '—')
                vinculada = (pres.get('stock_modo') == 'vinculado'
                             and pres.get('vinculada_a'))
                try:
                    valor = _build_stock_text(hoja, pres)
                except Exception:
                    valor = ''
                valor = valor.replace('Disponibles: ', '').replace('Stock: ', '')
                # Las vinculadas leen el stock de su fuente: se muestran, pero no
                # se cuentan aparte para no duplicar la misma mercadería.
                if not vinculada:
                    if (float(pres.get('stock') or 0) > 0
                            or float(pres.get('stock_sueltos') or 0) > 0):
                        con_stock += 1
                filas.append({
                    'label':  f'{nombre_hoja} · {etiqueta}',
                    'valor':  valor or 'sin stock',
                    'accion': {'tipo': 'mp', 'node_id': hoja.get('id'),
                               'presentation_id': pres.get('id'),
                               'label': f'{nombre_hoja} · {etiqueta}'},
                })
        if con_stock:
            chip = f'{con_stock} variante' + ('s' if con_stock != 1 else '')
        else:
            chip = 'sin stock'
        return {
            'disponible': float(con_stock),
            'chip':       chip,
            'titulo':     'Variantes disponibles',
            'filas':      filas,
        }

    # ── Producto conjunto (rollos/packs, con o sin variedades) ──
    if int(p.get('es_conjunto') or 0) == 1:
        um = str(p.get('conjunto_unidad_medida') or '').strip()
        total = float(p.get('conjunto_total') or 0)
        contenido = float(p.get('conjunto_contenido') or 0)
        filas = []
        for c in _conj_parse_colores(p.get('conjunto_colores')):
            # `crudo` es la clave con la que ConjuntoDialog matchea la variedad;
            # `nombre` es sólo para mostrar.
            crudo = str(c.get('color') or '')
            nombre = crudo.strip() or '—'
            total_color = total_variedad(c, contenido)
            filas.append({
                'label':  nombre,
                'valor':  f'{_fmt_qty(total_color)} {um}'.strip(),
                'accion': {'tipo': 'conjunto', 'color': crudo, 'label': nombre},
            })
        return {
            'disponible': max(0.0, total),
            'chip':       (f'{_fmt_qty(total)} {um}'.strip() if total > 0 else 'sin stock'),
            'titulo':     'Variedades',
            'filas':      filas,
        }

    # ── Producto plano ──
    txt, num = shown_stock(p, db, targets_index=targets_index)
    if num == float('inf'):
        return {'disponible': float('inf'), 'chip': '∞', 'titulo': 'Servicio',
                'filas': [{'label': 'Sin límite de stock', 'valor': '∞', 'accion': None}]}
    filas = []
    if has_links(p):
        filas.append({'label': 'Stock tomado del producto vinculado',
                      'valor': f'{txt} un', 'accion': None})
    return {
        'disponible': num,
        'chip':       (f'{txt} un' if num > 0 else 'sin stock'),
        'titulo':     'Stock',
        'filas':      filas,
    }


class CartQuantitySpinBox(QDoubleSpinBox):
    """Cantidad del carrito aceptando coma o punto como separador decimal.

    Ambos separadores se interpretan igual (formato AR y EN):
      - '2'    → 2 unidades
      - '1.5'  → 1.5 unidades
      - '1,5'  → 1.5 unidades (equivalente a '1.5')
    """

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setKeyboardTracking(True)
        self.setFocusPolicy(Qt.WheelFocus)
        self.setDecimals(3)
        self.setSingleStep(1.0)

    def wheelEvent(self, event):
        super().wheelEvent(event)

    def _parse(self, text):
        """Parsea texto a float. Devuelve None si es intermedio/inválido."""
        t = (text or '').strip()
        if not t or t in ('.', ','):
            return None
        try:
            return float(t.replace(',', '.'))
        except ValueError:
            return None

    def validate(self, text, pos):
        t = (text or '').strip()
        if not t:
            return (QValidator.Intermediate, text, pos)
        # Sólo dígitos + un único separador ',' o '.'
        allowed = set('0123456789.,')
        if not all(ch in allowed for ch in t):
            return (QValidator.Invalid, text, pos)
        if t.count(',') > 1 or t.count('.') > 1 or (',' in t and '.' in t):
            return (QValidator.Invalid, text, pos)
        if t in ('.', ','):
            return (QValidator.Intermediate, text, pos)
        val = self._parse(t)
        if val is None:
            return (QValidator.Intermediate, text, pos)
        if val < self.minimum() - 1e-9 or val > self.maximum() + 1e-9:
            return (QValidator.Invalid, text, pos)
        return (QValidator.Acceptable, text, pos)

    def valueFromText(self, text):
        val = self._parse(text)
        return val if val is not None else 0.0

    def textFromValue(self, value):
        # Normalizado: enteros sin decimales, fracciones con punto.
        if value == int(value):
            return str(int(value))
        s = f"{value:.{self.decimals()}f}".rstrip('0').rstrip('.')
        return s


class BarcodeScanner(QLineEdit):
    """
    Campo de entrada que detecta escaneos de código de barras sin bloquear el tipeo manual.

    Estrategia: todas las teclas se muestran en el campo normalmente. Se trackean
    los timestamps de cada char tipeado, y recién al recibir Enter se decide si
    el contenido parece un scan (texto >=6 chars, solo dígitos, intervalos
    promedio <30ms entre teclas) y se emite barcode_scanned. Si no, el Enter
    pasa al padre como búsqueda manual.
    """
    barcode_scanned = pyqtSignal(str)

    def __init__(self, parent=None):
        super().__init__(parent)
        self._key_times = []
        self._threshold_avg_ms = 30  # promedio entre teclas debajo de esto = scanner

    def keyPressEvent(self, event):
        import time
        key = event.key()

        if key in (Qt.Key_Return, Qt.Key_Enter):
            text = self.text().strip()
            if self._looks_like_scan(text):
                self._key_times = []
                self.barcode_scanned.emit(text)
                return
            self._key_times = []
            super().keyPressEvent(event)
            return

        # Edición/navegación: resetear tracking — el texto deja de ser candidato a scan
        if key in (Qt.Key_Backspace, Qt.Key_Delete, Qt.Key_Left, Qt.Key_Right,
                   Qt.Key_Home, Qt.Key_End, Qt.Key_Tab):
            self._key_times = []
            super().keyPressEvent(event)
            return

        # Char visible: registrar timestamp y dejar pasar al campo
        char = event.text()
        if char:
            self._key_times.append(int(time.time() * 1000))
            if len(self._key_times) > 40:
                self._key_times = self._key_times[-40:]

        super().keyPressEvent(event)

    def _looks_like_scan(self, text: str) -> bool:
        if len(text) < 6 or not text.isdigit():
            return False
        n = min(len(text), len(self._key_times))
        if n < 6:
            return False
        recent = self._key_times[-n:]
        intervals = [recent[i] - recent[i-1] for i in range(1, len(recent))]
        if not intervals:
            return False
        avg = sum(intervals) / len(intervals)
        return avg < self._threshold_avg_ms


class ProductSearchDialog(QDialog):
    """Diálogo ampliado para buscar y seleccionar productos con fuente grande."""
    product_selected = pyqtSignal(dict)
    cart_total_changed = pyqtSignal(float)

    def __init__(self, parent=None, db=None, initial_text='', rubro=None, subcategory=None, cart=None):
        super().__init__(parent)
        self.db = db
        self._rubro = rubro
        self._subcategory = subcategory
        self._cart = cart or []
        title = 'Buscar Producto'
        if subcategory:
            title += f'  —  {rubro} > {subcategory}'
        elif rubro:
            title += f'  —  {rubro}'
        self.setWindowTitle(title)
        self.setWindowFlags(Qt.Window | Qt.WindowCloseButtonHint | Qt.WindowMaximizeButtonHint)
        from PyQt5.QtWidgets import QDesktopWidget
        screen = QDesktopWidget().availableGeometry()
        w = int(screen.width() * 0.90)
        h = int(screen.height() * 0.88)
        self.setMinimumSize(min(860, w), min(520, h))
        self.resize(w, h)
        self.move(screen.x() + (screen.width() - w) // 2, screen.y() + (screen.height() - h) // 2)
        # Pre-cargar el catálogo en memoria al construir el diálogo, así el primer
        # keystroke no dispara la carga de 12K productos (que se siente como lag).
        self._catalog_cache = None
        self._catalog_haystack = None
        self._ensure_catalog_cache()
        self._init_ui(initial_text)

    def _init_ui(self, initial_text=''):
        self._search_timer = QTimer(self)
        self._search_timer.setSingleShot(True)
        self._search_timer.setInterval(180)
        self._search_timer.timeout.connect(self._do_search)
        self._pending_text = ''

        # Timer para auto-limpiar filtro si no hay resultados con rubro activo
        self._auto_clear_filter_timer = QTimer(self)
        self._auto_clear_filter_timer.setSingleShot(True)
        self._auto_clear_filter_timer.setInterval(2000)  # 2 segundos
        self._auto_clear_filter_timer.timeout.connect(self._auto_clear_filter)

        root = QVBoxLayout(self)
        root.setContentsMargins(12, 12, 12, 12)
        root.setSpacing(8)

        # ── Barra superior: búsqueda + filtro ──
        search_row = QHBoxLayout()
        search_row.setSpacing(8)

        self.search_input = QLineEdit()
        self.search_input.setPlaceholderText('Buscar por nombre o código...')
        self.search_input.setFont(QFont('Segoe UI', 13))
        self.search_input.setMinimumHeight(42)
        self.search_input.setStyleSheet('''
            QLineEdit {
                border: 2px solid #c1521f;
                border-radius: 8px;
                padding: 6px 14px;
                background: white;
                font-size: 13px;
            }
        ''')
        self.search_input.textChanged.connect(self._on_search)
        self.search_input.returnPressed.connect(self._select_first)
        search_row.addWidget(self.search_input, 1)

        clear_btn = QPushButton('Limpiar')
        clear_btn.setMinimumHeight(42)
        clear_btn.setFont(QFont('Segoe UI', 10))
        clear_btn.setStyleSheet('QPushButton { background:#fafaf7; color:#1c1c1e; border:1.5px solid #dcd6c8; border-radius:8px; padding:0 12px; } QPushButton:hover { background:#dcd6c8; }')
        clear_btn.clicked.connect(lambda: self.search_input.clear())
        search_row.addWidget(clear_btn)
        root.addLayout(search_row)

        # Filtro activo
        from PyQt5.QtWidgets import QWidget as _W
        self._filter_bar = _W()
        fb = QHBoxLayout(self._filter_bar)
        fb.setContentsMargins(0, 0, 0, 0)
        filtro_txt = 'Filtrando: '
        if self._subcategory:
            filtro_txt += f'{self._rubro} > {self._subcategory}'
        elif self._rubro:
            filtro_txt += self._rubro
        self._filter_lbl = QLabel(filtro_txt)
        self._filter_lbl.setFont(QFont('Segoe UI', 10, QFont.Bold))
        self._filter_lbl.setStyleSheet('color:#c1521f; background:#fbeee5; border:1px solid #c1521f; border-radius:5px; padding:3px 8px;')
        fb.addWidget(self._filter_lbl)
        cf_btn = QPushButton('x  Todos los productos')
        cf_btn.setFont(QFont('Segoe UI', 10))
        cf_btn.setStyleSheet('QPushButton { background:#fafaf7; color:#1c1c1e; border:1.5px solid #dcd6c8; border-radius:5px; padding:3px 10px; } QPushButton:hover { background:#dcd6c8; }')
        cf_btn.clicked.connect(self._clear_filter)
        fb.addWidget(cf_btn)
        fb.addStretch()
        root.addWidget(self._filter_bar)
        self._filter_bar.setVisible(bool(self._subcategory or self._rubro))

        # Contador
        self.result_count_lbl = QLabel('')
        self.result_count_lbl.setFont(QFont('Segoe UI', 9))
        self.result_count_lbl.setStyleSheet('color:#6f6a5d;')
        root.addWidget(self.result_count_lbl)

        # ── Splitter: tabla búsqueda | panel carrito ──
        from PyQt5.QtWidgets import QSplitter
        splitter = QSplitter(Qt.Horizontal)
        splitter.setHandleWidth(6)
        splitter.setStyleSheet('QSplitter::handle { background: #dcd6c8; border-radius: 3px; }')

        # Tabla de resultados
        self.table = QTableWidget()
        self.table.setColumnCount(4)
        self.table.setHorizontalHeaderLabels(['Producto', 'Código', 'Precio', 'Stock'])
        self.table.verticalHeader().setVisible(False)
        self.table.setSelectionBehavior(QTableWidget.SelectRows)
        self.table.setEditTriggers(QTableWidget.NoEditTriggers)
        self.table.setAlternatingRowColors(True)
        self.table.setFont(QFont('Segoe UI', 12))
        self.table.horizontalHeader().setFont(QFont('Segoe UI', 11, QFont.Bold))
        self.table.horizontalHeader().setSectionResizeMode(0, QHeaderView.Stretch)
        self.table.horizontalHeader().setSectionResizeMode(1, QHeaderView.ResizeToContents)
        self.table.horizontalHeader().setSectionResizeMode(2, QHeaderView.ResizeToContents)
        self.table.horizontalHeader().setSectionResizeMode(3, QHeaderView.ResizeToContents)
        self.table.setStyleSheet('''
            QTableWidget { border: 1.5px solid #dcd6c8; border-radius: 8px; gridline-color: #fafaf7; }
            QTableWidget::item { padding: 6px; }
            QTableWidget::item:selected { background: #c1521f; color: white; }
            QHeaderView::section { background: #fafaf7; padding: 6px; border: none; border-bottom: 2px solid #dcd6c8; font-weight: bold; }
        ''')
        self.table.verticalHeader().setDefaultSectionSize(38)
        self.table.doubleClicked.connect(self._on_double_click)
        self.table.keyPressEvent = self._table_key_press
        splitter.addWidget(self.table)

        # Panel derecho: carrito
        cart_panel = QWidget()
        cart_panel.setMinimumWidth(230)
        cart_panel.setMaximumWidth(380)
        cart_panel.setStyleSheet('QWidget { background: #fafaf7; border-radius: 10px; }')
        cp = QVBoxLayout(cart_panel)
        cp.setContentsMargins(10, 10, 10, 10)
        cp.setSpacing(6)

        cart_title = QLabel('Carrito actual')
        cart_title.setFont(QFont('Segoe UI', 11, QFont.Bold))
        cart_title.setStyleSheet('color: #1c1c1e; background: transparent; border: none;')
        cp.addWidget(cart_title)

        self.cart_list = QTableWidget()
        self.cart_list.setColumnCount(2)
        self.cart_list.setHorizontalHeaderLabels(['Producto', 'Cant. / Total'])
        self.cart_list.verticalHeader().setVisible(False)
        self.cart_list.setEditTriggers(QTableWidget.NoEditTriggers)
        self.cart_list.setSelectionMode(QTableWidget.NoSelection)
        self.cart_list.setFocusPolicy(Qt.NoFocus)
        self.cart_list.setFont(QFont('Segoe UI', 10))
        self.cart_list.horizontalHeader().setFont(QFont('Segoe UI', 10, QFont.Bold))
        self.cart_list.horizontalHeader().setSectionResizeMode(0, QHeaderView.Stretch)
        self.cart_list.horizontalHeader().setSectionResizeMode(1, QHeaderView.Fixed)
        self.cart_list.setColumnWidth(1, 88)
        self.cart_list.setAlternatingRowColors(True)
        self.cart_list.verticalHeader().setDefaultSectionSize(30)
        self.cart_list.setStyleSheet('''
            QTableWidget { border: 1px solid #dcd6c8; border-radius: 6px; gridline-color: #fafaf7; background: white; }
            QTableWidget::item { padding: 3px 5px; }
            QHeaderView::section { background: #fafaf7; padding: 4px; border: none; border-bottom: 1.5px solid #dcd6c8; font-size: 10px; }
        ''')
        cp.addWidget(self.cart_list, 1)

        # Total en el panel derecho
        total_frame = QFrame()
        total_frame.setStyleSheet('QFrame { background: #1c1c1e; border-radius: 8px; border: none; }')
        tl = QHBoxLayout(total_frame)
        tl.setContentsMargins(12, 10, 12, 10)
        tl.setSpacing(8)
        total_lbl = QLabel('TOTAL')
        total_lbl.setFont(QFont('Segoe UI', 10, QFont.Bold))
        total_lbl.setStyleSheet('color:#9b958a; background:transparent; border:none;')
        tl.addWidget(total_lbl)
        self.dialog_total_amount = QLabel('$0.00')
        self.dialog_total_amount.setFont(QFont('Segoe UI', 18, QFont.Bold))
        self.dialog_total_amount.setStyleSheet('color:#3d7a3a; background:transparent; border:none;')
        self.dialog_total_amount.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
        self.dialog_total_amount.setSizePolicy(QSizePolicy.Expanding, QSizePolicy.Preferred)
        tl.addWidget(self.dialog_total_amount)
        cp.addWidget(total_frame)

        hint = QLabel('Enter o doble click para agregar')
        hint.setFont(QFont('Segoe UI', 9))
        hint.setStyleSheet('color:#9b958a; background:transparent; border:none;')
        hint.setAlignment(Qt.AlignCenter)
        cp.addWidget(hint)

        splitter.addWidget(cart_panel)

        # Proporciones: 68% búsqueda, 32% carrito
        splitter.setStretchFactor(0, 68)
        splitter.setStretchFactor(1, 32)
        root.addWidget(splitter, 1)

        # Poblar carrito inicial
        self.update_cart_display(self._cart)

        # Cargar resultados
        if initial_text:
            self.search_input.setText(initial_text)
        elif self._rubro or self._subcategory:
            self._do_search()
        else:
            self._show_hint()

        self.search_input.setFocus()
        # Diferir deselección al siguiente ciclo del event loop (setFocus selecciona después)
        QTimer.singleShot(0, lambda: (
            self.search_input.deselect(),
            self.search_input.setCursorPosition(len(self.search_input.text()))
        ))

    def update_cart_display(self, cart_items):
        """Actualiza la tabla del carrito en el panel derecho."""
        self._cart = cart_items
        self.cart_list.setRowCount(len(cart_items))
        total = 0.0
        for row, item in enumerate(cart_items):
            name = str(item.get('product_name') or item.get('name', ''))
            qty = item.get('quantity', 1)
            subtotal = float(item.get('subtotal', 0))
            total += subtotal

            name_item = QTableWidgetItem(name)
            name_item.setToolTip(name)
            self.cart_list.setItem(row, 0, name_item)

            # Columna combinada: "x2  $500"
            detail_item = QTableWidgetItem(f'x{_fmt_qty(qty)}  ${_fmt_money(subtotal)}')
            detail_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
            detail_item.setForeground(QColor('#c1521f'))
            self.cart_list.setItem(row, 1, detail_item)

        if cart_items:
            self.cart_list.scrollToBottom()

        total_str = f'${total:,.2f}'
        font_size = 18 if len(total_str) <= 10 else (15 if len(total_str) <= 13 else 12)
        self.dialog_total_amount.setFont(QFont('Segoe UI', font_size, QFont.Bold))
        self.dialog_total_amount.setText(total_str)

    def _clear_filter(self):
        """Quita el filtro de rubro/subcategoría y busca en todos los productos."""
        self._auto_clear_filter_timer.stop()
        self._rubro = None
        self._subcategory = None
        self._filter_bar.setVisible(False)
        self.setWindowTitle('Buscar Producto')
        text = self.search_input.text().strip()
        if text:
            self._pending_text = text
            self._do_search()
        else:
            self._show_hint()

    def _auto_clear_filter(self):
        """Limpia el filtro automáticamente cuando no hay resultados en el rubro actual."""
        self._clear_filter()

    def _show_hint(self):
        self.table.setRowCount(1)
        self.table.setSpan(0, 0, 1, 4)
        item = QTableWidgetItem('Escribí para buscar productos...')
        item.setTextAlignment(Qt.AlignCenter)
        item.setForeground(QColor('#9b958a'))
        item.setFont(QFont('Segoe UI', 13))
        self.table.setItem(0, 0, item)
        self.result_count_lbl.setText('')

    def _on_search(self, text):
        """Dispara el debounce — la búsqueda real ocurre 300ms después de dejar de escribir."""
        self._pending_text = text.strip()
        if not self._pending_text:
            self._search_timer.stop()
            self._show_hint()
            return
        self._search_timer.start()  # reinicia el timer en cada tecla

    def _ensure_catalog_cache(self):
        """Carga el catálogo completo en memoria (lazy). Catálogo plano + mp_*."""
        if getattr(self, '_catalog_cache', None) is not None:
            return
        import unicodedata as _ud
        def _norm(s):
            s = _ud.normalize('NFD', str(s or ''))
            return s.encode('ascii', 'ignore').decode('ascii').lower()

        # 1) Catálogo plano clásico
        try:
            products = self.db.execute_query(
                "SELECT * FROM products ORDER BY is_favorite DESC, name ASC"
            )
        except Exception:
            products = []
        cache = list(products)
        haystacks = [
            _norm(' '.join(filter(None, [
                p.get('name'), p.get('barcode'), p.get('firebase_id'),
                p.get('description'), p.get('category'), p.get('rubro'),
            ])))
            for p in products
        ]

        # 2) Productos Madre + sus hojas vendibles (mp_*).
        # Cada entrada se marca con is_mp=True y mp_kind ('madre'|'hoja') para
        # que la UI las pinte distinto y el handler de selección las rutee al
        # diálogo de variantes en vez de add_to_cart directo.
        try:
            from pos_system.models.mother_product import MotherProduct, Node
            mp_madres = MotherProduct(self.db).get_all() or []
            mp_node_model = Node(self.db)
        except Exception:
            mp_madres = []
            mp_node_model = None

        for madre in mp_madres:
            entry = {
                'name':          madre.get('nombre') or '—',
                'barcode':       madre.get('codigo_barras') or '',
                'firebase_id':   '',
                'description':   madre.get('descripcion') or '',
                'category':      madre.get('categoria') or '',
                'rubro':         madre.get('marca') or '',
                'price':         None,
                'stock':         None,
                'is_mp':         True,
                'mp_kind':       'madre',
                'mp_doc':        madre,
            }
            cache.append(entry)
            haystacks.append(_norm(' '.join(filter(None, [
                entry['name'], entry['barcode'], entry['description'], entry['category'], entry['rubro'],
            ]))))
            # Hojas vendibles del madre
            if mp_node_model is None:
                continue
            try:
                hojas = mp_node_model.get_hojas_by_product(madre.get('id'))
            except Exception:
                hojas = []
            for h in hojas or []:
                pres_list = h.get('presentaciones') or []
                # Sumar stock virtual: stock + sueltos (en unidad medida); aproximación visual
                stock_total = 0.0
                for p in pres_list:
                    if p.get('stock_modo') == 'vinculado':
                        continue  # no sumar (la fuente ya cuenta)
                    stock_total += float(p.get('stock') or 0)
                # Atributos legibles para haystack y nombre
                attr_txt_parts = []
                for k, v in (h.get('atributos') or {}).items():
                    if isinstance(v, dict):
                        lab = v.get('label') or v.get('value') or ''
                    else:
                        lab = str(v)
                    if lab:
                        attr_txt_parts.append(str(lab))
                attr_txt = ' '.join(attr_txt_parts)
                # Código de barras: el de la primera presentación (si hay)
                primer_codigo = ''
                for p in pres_list:
                    if p.get('codigo_barras'):
                        primer_codigo = p['codigo_barras']
                        break
                # Precio venta: del nodo. Si no, primero de las presentaciones
                precio = h.get('precio_venta')
                if precio in (None, 0):
                    for p in pres_list:
                        if p.get('precio_venta') not in (None, 0):
                            precio = p['precio_venta']
                            break
                entry_h = {
                    'name':          f"{madre.get('nombre','')} · {h.get('nombre','')}".strip(' ·'),
                    'barcode':       primer_codigo or (h.get('sku_sufijo') or ''),
                    'firebase_id':   '',
                    'description':   attr_txt,
                    'category':      madre.get('categoria') or '',
                    'rubro':         madre.get('marca') or '',
                    'price':         precio or 0,
                    'stock':         stock_total,
                    'is_mp':         True,
                    'mp_kind':       'hoja',
                    'mp_doc':        h,
                    'mp_madre':      madre,
                }
                cache.append(entry_h)
                haystacks.append(_norm(' '.join(filter(None, [
                    entry_h['name'], entry_h['barcode'], h.get('sku_sufijo') or '',
                    attr_txt, madre.get('nombre') or '',
                ]))))

        self._catalog_cache = cache
        self._catalog_haystack = haystacks

    def _do_search(self):
        """Búsqueda en memoria, igual que la webapp (catálogo): AND de substrings sobre
        haystack normalizado de todos los campos. Sin LIMIT, búsqueda siempre global
        (ignora rubro/subcategoría cuando hay texto).
        """
        import unicodedata as _ud
        def _norm(s):
            s = _ud.normalize('NFD', str(s or ''))
            return s.encode('ascii', 'ignore').decode('ascii').lower()

        text = self._pending_text
        fallback_used = False
        results = []
        try:
            self._ensure_catalog_cache()
            cache = self._catalog_cache or []
            haystacks = self._catalog_haystack or []
            words = [w for w in _norm(text).split() if w] if text else []

            if words:
                # AND de substrings — idéntico a fuzzyMatch() de webapp/catalogo.js
                results = [cache[i] for i, hs in enumerate(haystacks) if all(w in hs for w in words)]
            elif self._subcategory:
                key = self._subcategory.upper()
                results = [p for p in cache if (p.get('category') or '').upper() == key]
            elif self._rubro:
                key = self._rubro.upper()
                results = [p for p in cache if (p.get('rubro') or '').upper() == key]
            else:
                self._show_hint()
                return
        except Exception:
            results = []

        # Lo que se compra en dolares se lista al precio de hoy, igual que en
        # la grilla de atras: dos precios distintos para el mismo producto en
        # dos pantallas es lo que hace que nadie confie en ninguno.
        _dolar_busqueda = _get_cotizacion().valor()
        if _dolar_busqueda:
            results = [
                _convertir_usd(p, _dolar_busqueda) if _es_usd(p) else p
                for p in results
            ]

        self.table.clearSpans()
        self.table.setRowCount(0)
        self.table.setRowCount(len(results))
        # Pre-cargar stock de fuentes vinculadas en una query (evita N+1).
        _tidx = build_target_index(results, self.db) if self.db else {}
        # Tonos para destacar resultados de Productos Madre (mp_*) — fácil de
        # diferenciar del catálogo plano. Madres en violeta saturado, hojas en violeta claro.
        MP_BG_MADRE = QColor('#ede9fe')   # violeta más fuerte
        MP_BG_HOJA  = QColor('#f5f3ff')   # violeta más suave
        MP_FG       = QColor('#5b21b6')   # texto violeta para nombre
        for row, p in enumerate(results):
            is_mp     = bool(p.get('is_mp'))
            mp_kind   = p.get('mp_kind') or ''
            row_bg    = (MP_BG_MADRE if mp_kind == 'madre' else MP_BG_HOJA) if is_mp else None
            # Columna 0: nombre con prefijo identificador para mp_*
            display_name = str(p.get('name', ''))
            if is_mp:
                badge = '◆ MADRE  ' if mp_kind == 'madre' else '◇ '
                display_name = badge + display_name
            name_item = QTableWidgetItem(display_name)
            name_item.setData(Qt.UserRole, p)
            if is_mp:
                f = name_item.font(); f.setBold(True); name_item.setFont(f)
                name_item.setForeground(MP_FG)
                name_item.setBackground(row_bg)
            self.table.setItem(row, 0, name_item)

            barcode_item = QTableWidgetItem(str(p.get('barcode', '') or ''))
            if is_mp:
                barcode_item.setBackground(row_bg)
            self.table.setItem(row, 1, barcode_item)

            # Precio: madre puede no tener precio agregable (depende de variante) → mostramos '—'
            if is_mp and mp_kind == 'madre':
                price_item = QTableWidgetItem('—')
            else:
                price_item = QTableWidgetItem(f"${float(p.get('price', 0)):,.2f}")
            price_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
            if is_mp:
                price_item.setBackground(row_bg)
            self.table.setItem(row, 2, price_item)

            # Stock: sumamos para hojas. Madre: '—' para no engañar. Catálogo plano:
            # shown_stock clampea negativos y resuelve vínculos (muestra el fuente).
            stock_txt = None
            stock = p.get('stock', 0)
            if not is_mp:
                stock_txt, stock = shown_stock(p, self.db, targets_index=_tidx)
            if is_mp and mp_kind == 'madre':
                stock_item = QTableWidgetItem('—')
            elif stock_txt is not None:
                stock_item = QTableWidgetItem(stock_txt)
            else:
                stock_item = QTableWidgetItem(str(int(stock) if isinstance(stock, (int, float)) and stock == int(stock or 0) else stock if stock is not None else 0))
            stock_item.setTextAlignment(Qt.AlignCenter)
            if (not (is_mp and mp_kind == 'madre')) and stock is not None and float(stock or 0) <= 0:
                stock_item.setForeground(QColor('#a01616'))
            if is_mp:
                stock_item.setBackground(row_bg)
            self.table.setItem(row, 3, stock_item)

        n = len(results)
        if fallback_used:
            self.result_count_lbl.setText(
                f'{n} resultado{"s" if n != 1 else ""} (búsqueda ampliada)')
        else:
            self.result_count_lbl.setText(
                f'{n} resultado{"s" if n != 1 else ""} encontrado{"s" if n != 1 else ""}')
        if n > 0:
            self.table.selectRow(0)

        self._auto_clear_filter_timer.stop()

    def _select_first(self):
        if self.table.rowCount() > 0 and self.table.item(0, 0):
            p = self.table.item(0, 0).data(Qt.UserRole)
            if p:
                self.product_selected.emit(p)

    def _on_double_click(self, index):
        row = index.row()
        item = self.table.item(row, 0)
        if item:
            p = item.data(Qt.UserRole)
            if p:
                self.product_selected.emit(p)

    def _on_select(self):
        row = self.table.currentRow()
        if row >= 0:
            item = self.table.item(row, 0)
            if item:
                p = item.data(Qt.UserRole)
                if p:
                    self.product_selected.emit(p)

    def _table_key_press(self, event):
        if event.key() in (Qt.Key_Return, Qt.Key_Enter):
            self._on_select()
        else:
            QTableWidget.keyPressEvent(self.table, event)


class PendingPreviewDialog(QDialog):
    """Vista previa chica de una venta pendiente.

    Muestra quién la dejó, los items y el total. Dos acciones:
      - "Volver al carrito" → action = 'restore'
      - "Descartar"         → action = 'delete' (con confirmación)
    """
    def __init__(self, parent=None, pending: dict = None):
        super().__init__(parent)
        from pos_system.ui.theme import COLORS as _T
        self.action = None
        p = pending or {}
        items = p.get('items') or []
        cajero = (p.get('cajero_nombre') or 'Cajero').strip() or 'Cajero'
        total = float(p.get('total') or 0)
        created = str(p.get('created_at') or '')

        self.setWindowTitle('Venta pendiente')
        self.setModal(True)
        self.setMinimumWidth(440)
        self.setStyleSheet(f"QDialog {{ background:{_T['bg']}; }}")

        v = QVBoxLayout(self)
        v.setContentsMargins(18, 16, 18, 16); v.setSpacing(10)

        # Encabezado: cajero + fecha/hora
        head = QLabel(f"Dejada por <b>{cajero}</b>")
        head.setStyleSheet(f"color:{_T['text']}; font-size:14px; background:transparent; border:none;")
        v.addWidget(head)
        if created:
            sub = QLabel(created[:16])
            sub.setStyleSheet(f"color:{_T['text_muted']}; font-size:11px; background:transparent; border:none;")
            v.addWidget(sub)

        # Tabla de items (read-only)
        tbl = QTableWidget()
        tbl.setColumnCount(4)
        tbl.setHorizontalHeaderLabels(['Producto', 'Cant.', 'P. Unit.', 'Subtotal'])
        tbl.verticalHeader().setVisible(False)
        tbl.setEditTriggers(QTableWidget.NoEditTriggers)
        tbl.setSelectionMode(QAbstractItemView.NoSelection)
        tbl.setFocusPolicy(Qt.NoFocus)
        tbl.horizontalHeader().setSectionResizeMode(0, QHeaderView.Stretch)
        tbl.horizontalHeader().setSectionResizeMode(1, QHeaderView.Fixed)
        tbl.horizontalHeader().setSectionResizeMode(2, QHeaderView.Fixed)
        tbl.horizontalHeader().setSectionResizeMode(3, QHeaderView.Fixed)
        tbl.setColumnWidth(1, 56); tbl.setColumnWidth(2, 92); tbl.setColumnWidth(3, 104)
        tbl.setMaximumHeight(280)
        tbl.setStyleSheet(
            f"QTableWidget {{ border:1px solid {_T['border']}; border-radius:6px;"
            f" background:{_T['surface']}; }}"
            f"QHeaderView::section {{ background:{_T['surface_alt']}; color:{_T['text_muted']};"
            f" padding:6px 8px; border:none; border-bottom:1px solid {_T['border']};"
            f" font-size:10px; font-weight:700; text-transform:uppercase; }}"
        )
        tbl.setRowCount(len(items))
        for r, it in enumerate(items):
            name = QTableWidgetItem(str(it.get('product_name', '')))
            name.setToolTip(str(it.get('product_name', '')))
            tbl.setItem(r, 0, name)
            qi = QTableWidgetItem(_fmt_qty(it.get('quantity', 0)))
            qi.setTextAlignment(Qt.AlignCenter)
            tbl.setItem(r, 1, qi)
            pu = QTableWidgetItem(f"${_fmt_money(it.get('unit_price', 0))}")
            pu.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
            tbl.setItem(r, 2, pu)
            st = QTableWidgetItem(f"${_fmt_money(it.get('subtotal', 0))}")
            st.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
            tbl.setItem(r, 3, st)
        v.addWidget(tbl)

        # Total
        trow = QHBoxLayout(); trow.setContentsMargins(2, 0, 2, 0)
        trow.addStretch(1)
        tl = QLabel('TOTAL')
        tl.setStyleSheet(
            f"color:{_T['text_muted']}; font-size:10px; font-weight:700;"
            f" letter-spacing:0.6px; background:transparent; border:none;"
        )
        trow.addWidget(tl)
        tv = QLabel(f"${total:,.2f}")
        tv.setStyleSheet(
            f"color:{_T['text']}; font-size:22px; font-weight:700; margin-left:10px;"
            f" background:transparent; border:none;"
            f" font-family:'JetBrains Mono', Consolas, monospace;"
        )
        trow.addWidget(tv)
        v.addLayout(trow)

        # Botones de acción
        btns = QHBoxLayout(); btns.setSpacing(8)
        discard = QPushButton('Descartar')
        discard.setMinimumHeight(44); discard.setMinimumWidth(120)
        discard.setCursor(Qt.PointingHandCursor)
        discard.setStyleSheet(
            f"QPushButton {{ background:{_T['surface']}; color:{_T['danger']};"
            f" border:1px solid {_T['danger']}; border-radius:8px; font-weight:600; padding:0 14px; }}"
            f"QPushButton:hover {{ background:{_T['danger']}; color:white; }}"
        )
        discard.clicked.connect(self._on_discard)
        btns.addWidget(discard)
        btns.addStretch(1)

        back = QPushButton('Volver al carrito')
        back.setMinimumHeight(44); back.setMinimumWidth(170)
        back.setCursor(Qt.PointingHandCursor)
        back.setDefault(True)
        back.setStyleSheet(
            f"QPushButton {{ background:{_T['warning']}; color:white;"
            f" border:none; border-radius:8px; font-weight:700; padding:0 18px; }}"
            f"QPushButton:hover {{ background:#946018; }}"
        )
        back.clicked.connect(self._on_restore)
        btns.addWidget(back)
        v.addLayout(btns)

    def _on_restore(self):
        self.action = 'restore'
        self.accept()

    def _on_discard(self):
        reply = QMessageBox.question(
            self, 'Descartar pendiente',
            'Eliminar esta venta pendiente?\nNo se puede deshacer.',
            QMessageBox.Yes | QMessageBox.No, QMessageBox.No
        )
        if reply == QMessageBox.Yes:
            self.action = 'delete'
            self.accept()


class SalesView(QWidget):
    # Señal emitida desde hilo de Firebase para refrescar UI en el hilo principal
    inventory_updated = pyqtSignal()
    # Cambió algo del fiado (otra PC, la webapp o la pestaña Fiados): revalidar
    # el cliente del Modo Fiado. Va por señal porque el listener de Firebase
    # corre en un hilo de red y no puede tocar widgets.
    fiado_cliente_changed = pyqtSignal()
    # Llegó una cotización nueva del dólar (de internet o de otra caja). Viaja
    # por señal por lo mismo: la trae un hilo de red.
    cotizacion_usd_lista = pyqtSignal(float)

    def __init__(self, parent=None, current_user: dict = None, pc_id: str = None):
        super().__init__(parent)
        from pos_system.database.db_manager import DatabaseManager
        self.db = DatabaseManager()
        self.product_model = Product(self.db)
        self.sale_model = Sale(self.db)
        self.cash_register_model = CashRegister(self.db)
        self.promo_model = Promotion(self.db)
        self.pending_model = PendingCart(self.db)
        self.fiado_model = Fiado(self.db)
        self.pdf_generator = PDFGenerator()
        self.pdf_generator.set_company_info(
            name    = 'Librería Liceo',
            address = 'Av. Alfonsina Storni 168',
            phone   = 'Tel: 351 704-6684',
            email   = '',
            website = ''
        )
        self.current_user = current_user or {}
        self.cart = []
        # Descuento con nombre sobre el carrito (F6). Vive como una capa aparte
        # de los precios de cada línea: las promos y los precios editados a mano
        # siguen su camino, y el descuento se aplica encima al cobrar. Formato:
        #   {'nombre': str, 'tipo': 'porcentaje'|'monto', 'valor': float,
        #    'filas': [i, ...] | None}   ── None = todo el carrito
        self.descuento_manual = None
        # ── Modo Fiado ──
        # Con el modo activo, "Cobrar" pasa a ser "Cargar al fiado": el carrito
        # se anota a nombre de un cliente y descuenta stock (la mercadería se la
        # lleva), pero no toca la caja. La plata entra cuando el cliente paga
        # desde la pestaña Fiados.
        self._fiado_mode = False
        self._fiado_cliente = None       # dict del cliente elegido
        self._all_products = []          # cache local de productos
        # ── Productos Madre con variantes (mp_*): modelos contra SQLite local ──
        # La data viene del listener de Firebase montado en main_window. Acá solo
        # consultamos. reload_mp_cache() es un hook por compatibilidad con
        # _on_mp_refresh_slot del MainWindow (no necesita cache propio porque
        # los modelos consultan SQLite a demanda).
        self._mp_products  = MotherProduct(self.db)
        self._mp_nodes     = Node(self.db)
        self._mp_discounts = Discount(self.db)
        # Catálogo completo en memoria para búsqueda fuzzy (igual que la webapp).
        # Se carga lazy y se invalida con inventory_updated/refresh_data.
        self._catalog_cache = None       # list[dict] o None si hay que recargar
        self._catalog_haystack = None    # list[str] paralelo al cache, ya normalizado
        # Cache de promociones de Firebase (actualizadas en tiempo real)
        self._firebase_promos = []
        # Historial de búsquedas (expira 4 min): lista de (termino, timestamp)
        self._search_history = []
        self._history_popup = None
        # ── Venta compartida entre cajas (carritos vivos) ──
        # El carrito se publica para que otra caja pueda traerlo. `_venta_epoch`
        # identifica la venta en curso y viaja con ella; `_cart_cajero_fijo` es
        # el cajero que la empezó cuando llegó de otra caja: se cobra a su nombre.
        if pc_id is None:
            from pos_system.utils.firebase_sync import _get_pc_id
            pc_id = _get_pc_id()
        self.pc_id = pc_id
        self._venta_epoch = None
        self._venta_epoch_cerrada = None
        self._cart_cajero_fijo = None
        self._venta_traida_de = None
        self._cobrando_vivo = False
        # Mientras se trae o se entrega una venta, lo que se carga espera en fila.
        self._congelado = 0
        self._cola_carga = []
        # El nombre que ven las otras cajas (Compu 1...). Función y no valor:
        # el admin lo puede cambiar con el POS abierto.
        self._nombre_caja = _nombre_caja.para_mostrar
        self.carrito_compartido = CarritoCompartido(
            self.pc_id, self._estado_carrito_vivo, lambda: self._nombre_caja(), parent=self)
        self.init_ui()
        self.carrito_compartido.otras_cajas.connect(self._pintar_otras_cajas)
        self.carrito_compartido.piden_la_venta.connect(self._al_pedir_la_venta)
        self.carrito_compartido.venta_llego.connect(self._adoptar_venta)
        self._start_firebase_listener()
        self.inventory_updated.connect(self.refresh_data)
        self.fiado_cliente_changed.connect(self._refrescar_fiado_cliente)
    
    def get_main_window(self):
        """Obtiene la ventana principal"""
        widget = self
        while widget:
            if hasattr(widget, 'refresh_all_views'):
                return widget
            widget = widget.parent()
        return None

    def _start_firebase_listener(self):
        """Carga inicial desde Firebase (lectura única) y programa refresh cada 5 minutos.
        NO usa onSnapshot para evitar millones de lecturas facturables."""
        import threading as _th
        import logging as _log
        _th.Thread(target=self._firebase_full_sync, daemon=True).start()

        # Refrescar cada 2 horas en vez de escuchar en tiempo real
        self._firebase_sync_timer = QTimer(self)
        self._firebase_sync_timer.setInterval(2 * 60 * 60 * 1000)  # 2 horas
        self._firebase_sync_timer.timeout.connect(
            lambda: _th.Thread(target=self._firebase_full_sync, daemon=True).start()
        )
        self._firebase_sync_timer.start()

    def _firebase_full_sync(self):
        """Lectura única de Firebase: promos, rubros, inventario y productos remotos."""
        import logging as _log
        try:
            from pos_system.utils.firebase_sync import get_firebase_sync, init_firebase_sync
            fb = get_firebase_sync()
            if not fb or not fb.enabled:
                fb = init_firebase_sync()
            if not fb or not fb.enabled:
                return

            # 1. Promociones
            try:
                promos = fb.download_promociones()
                self._firebase_promos = promos
                _log.getLogger(__name__).info(f"Firebase sync: {len(promos)} promos cargadas")
            except Exception as e:
                _log.getLogger(__name__).warning(f"Error sync promos: {e}")

            # 2. Rubros
            try:
                rubros = fb.download_rubros()
                if rubros:
                    QTimer.singleShot(0, lambda r=rubros: self._on_firebase_rubros_change(r))
            except Exception as e:
                _log.getLogger(__name__).warning(f"Error sync rubros: {e}")

            # 3. Solo precios actualizados (mucho menos lecturas que download_products completo)
            try:
                precios = fb.download_precios_actualizados()
                if precios:
                    QTimer.singleShot(0, lambda p=precios: self._on_firebase_inventory_change(p))
            except Exception as e:
                _log.getLogger(__name__).warning(f"Error sync precios: {e}")

        except Exception as e:
            _log.getLogger(__name__).debug(f"Firebase sync no disponible: {e}")

    def _on_firebase_rubros_change(self, rubros: list):
        """Callback cuando Firebase actualiza los rubros — sincroniza a la BD y recarga botones."""
        try:
            self.db.sync_rubros_from_firebase(rubros)
        except Exception as e:
            import logging
            logging.getLogger(__name__).warning(f"Error sincronizando rubros Firebase: {e}")
        QTimer.singleShot(0, self._load_rubro_buttons)

    def _on_firebase_inventory_change(self, products: list):
        """Callback de Firebase — se llama desde hilo de red; emite señal al hilo principal."""
        import logging
        log = logging.getLogger(__name__)
        try:
            for p in products:
                pid  = p.get('id') or p.get('product_id')
                nombre = str(p.get('nombre') or p.get('name') or '').strip()
                new_stock = p.get('stock')
                new_price = p.get('precio') or p.get('price')

                if new_stock is None and new_price is None:
                    continue  # No hay datos útiles

                local = None
                # 1. Buscar por ID numérico (más confiable)
                if pid:
                    try:
                        local = self.product_model.get_by_id(int(pid))
                    except Exception:
                        pass
                # 2. Fallback: buscar por nombre exacto
                if not local and nombre:
                    results = self.db.execute_query(
                        "SELECT * FROM products WHERE UPPER(name) = UPPER(?) LIMIT 1",
                        (nombre,)
                    )
                    local = results[0] if results else None

                if not local:
                    continue

                update_kwargs = {}
                if new_stock is not None and int(new_stock) != local.get('stock', 0):
                    update_kwargs['stock'] = int(new_stock)
                if new_price is not None and abs(float(new_price) - local.get('price', 0)) > 0.001:
                    update_kwargs['price'] = float(new_price)

                # También actualizar barcode si lo trae Firebase y el local no lo tiene
                fb_barcode = str(p.get('barcode') or p.get('codigo') or p.get('cod_barra') or '').strip()
                if fb_barcode and not local.get('barcode'):
                    update_kwargs['barcode'] = fb_barcode

                if update_kwargs:
                    self.product_model.update(local['id'], **update_kwargs)
                    log.info(f"Firebase: actualizado '{local['name']}' → {update_kwargs}")

        except Exception as e:
            import logging as _l
            _l.getLogger(__name__).warning(f"Error aplicando cambios de inventario Firebase: {e}")
        # Refrescar UI en el hilo principal
        self.inventory_updated.emit()

    def _on_firebase_promos_change(self, promociones: list):
        """Callback cuando Firebase actualiza las promociones — actualiza el cache local."""
        self._firebase_promos = promociones
        import logging
        logging.getLogger(__name__).info(f"Firebase: cache de promociones actualizado ({len(promociones)} promos).")

    def _on_remote_product_change(self, action: str, product_data: dict):
        """Callback cuando la web crea/modifica un producto en 'productos_remotos'."""
        try:
            nombre = product_data.get('nombre') or product_data.get('name', '')
            precio = float(product_data.get('precio') or product_data.get('price') or 0)
            stock = int(product_data.get('stock') or 0)
            categoria = product_data.get('categoria') or product_data.get('category') or ''
            barcode = str(product_data.get('barcode') or product_data.get('codigo') or '')
            if not nombre or precio <= 0:
                return
            if action in ('added', 'modified'):
                existing = self.product_model.get_by_barcode(barcode) if barcode else None
                if existing:
                    self.product_model.update(existing['id'], price=precio, stock=stock, category=categoria)
                else:
                    # Solo crear si no existe por nombre
                    results = self.product_model.get_all(search=nombre)
                    if not results:
                        self.product_model.create({
                            'name': nombre, 'price': precio, 'stock': stock,
                            'category': categoria, 'barcode': barcode,
                        })
        except Exception as e:
            import logging
            logging.getLogger(__name__).warning(f"Error aplicando producto remoto: {e}")
        self.inventory_updated.emit()

    def open_pdf(self, pdf_path):
        """Abre un PDF con el visor predeterminado del sistema"""
        try:
            if platform.system() == 'Windows':
                os.startfile(pdf_path)
            elif platform.system() == 'Darwin':
                subprocess.run(['open', pdf_path])
            else:
                subprocess.run(['xdg-open', pdf_path])
            return True
        except Exception as e:
            print(f"Error abriendo PDF: {e}")
            return False

    def select_payment_type(self, payment_type):
        pass

    def get_payment_type(self):
        return 'cash'

    def _update_change(self):
        pass
        
    def init_ui(self):
        from pos_system.ui.theme import COLORS as _T
        layout = QVBoxLayout(self)
        layout.setContentsMargins(12, 12, 12, 12)
        layout.setSpacing(10)

        # ────────────────────────────────────────────────────────────────
        # ── Header: search bar + botón Agregar (estilo mockup) ─────────
        # ────────────────────────────────────────────────────────────────
        top = QFrame()
        top.setStyleSheet(
            f"QFrame {{ background:{_T['surface']}; border:1px solid {_T['border']};"
            f" border-radius:8px; }}"
        )
        h_top = QHBoxLayout(top)
        h_top.setContentsMargins(12, 10, 12, 10)
        h_top.setSpacing(8)

        self.barcode_field = BarcodeScanner()
        self.barcode_field.setPlaceholderText('Código de barras o nombre…')
        self.barcode_field.setFont(QFont('Segoe UI', 11))
        self.barcode_field.setMinimumHeight(38)
        self.barcode_field.setStyleSheet(
            f"QLineEdit {{ border:1px solid {_T['border']}; background:{_T['surface_alt']};"
            f" border-radius:6px; padding:6px 12px; font-size:14px; color:{_T['text']}; }}"
            f"QLineEdit:focus {{ border-color:{_T['accent']}; background:{_T['surface']}; }}"
        )
        self.barcode_field.barcode_scanned.connect(self._on_barcode_scanned)
        self.barcode_field.textChanged.connect(self._on_search_text_changed)
        self.barcode_field.returnPressed.connect(self.search_product)
        self.barcode_field.installEventFilter(self)
        h_top.addWidget(self.barcode_field, 1)

        # Indicador inline (escáner, errores)
        self.sync_indicator = QLabel('')
        self.sync_indicator.setStyleSheet(
            f"color:{_T['success']}; background:{_T['success_bg']};"
            f" border:1px solid {_T['success']}; border-radius:4px;"
            f" padding:2px 8px; font-weight:600; font-size:11px;"
        )
        self.sync_indicator.setVisible(False)
        h_top.addWidget(self.sync_indicator)

        agregar_btn = QPushButton('Agregar')
        agregar_btn.setMinimumHeight(38); agregar_btn.setMinimumWidth(96)
        agregar_btn.setCursor(Qt.PointingHandCursor)
        agregar_btn.setFont(QFont('Segoe UI', 11, QFont.Bold))
        agregar_btn.setStyleSheet(
            f"QPushButton {{ background:{_T['accent']}; color:white;"
            f" border:none; border-radius:6px; padding:0 16px; font-weight:700; }}"
            f"QPushButton:hover {{ background:{_T['accent_hover']}; }}"
        )
        agregar_btn.clicked.connect(self.search_product)
        h_top.addWidget(agregar_btn)

        # Botón Varios (item libre)
        varios_btn = QPushButton('Varios')
        varios_btn.setMinimumHeight(38); varios_btn.setMinimumWidth(80)
        varios_btn.setFont(QFont('Segoe UI', 10, QFont.Bold))
        varios_btn.setCursor(Qt.PointingHandCursor)
        varios_btn.setStyleSheet(
            f"QPushButton {{ background:{_T['surface_alt']}; color:{_T['text']};"
            f" border:1px solid {_T['border']}; border-radius:6px; padding:0 14px; font-weight:600; }}"
            f"QPushButton:hover {{ background:{_T['border_soft']}; }}"
        )
        varios_btn.setToolTip('Agregar producto genérico (sin código)')
        varios_btn.clicked.connect(self._add_varios_item)
        h_top.addWidget(varios_btn)

        # Modo Fiado: el carrito se anota a nombre de un cliente en vez de cobrarse.
        self._fiado_btn = QPushButton('Fiado')
        self._fiado_btn.setMinimumHeight(38); self._fiado_btn.setMinimumWidth(88)
        self._fiado_btn.setFont(QFont('Segoe UI', 10, QFont.Bold))
        self._fiado_btn.setCursor(Qt.PointingHandCursor)
        self._fiado_btn.setCheckable(True)
        self._fiado_btn.setToolTip(
            'Modo Fiado: lo que cargues se anota a nombre de un cliente.\n'
            'Descuenta stock (se lleva la mercadería), pero no entra plata\n'
            'a la caja hasta que el cliente pague.'
        )
        self._fiado_btn.clicked.connect(self._toggle_fiado_mode)
        h_top.addWidget(self._fiado_btn)

        if (self.current_user or {}).get('role') == 'admin':
            varios2_btn = QPushButton('Varios 2')
            varios2_btn.setMinimumHeight(38); varios2_btn.setMinimumWidth(80)
            varios2_btn.setFont(QFont('Segoe UI', 10, QFont.Bold))
            varios2_btn.setCursor(Qt.PointingHandCursor)
            varios2_btn.setStyleSheet(
                f"QPushButton {{ background:{_T['surface']}; color:{_T['accent']};"
                f" border:1px dashed {_T['accent']}; border-radius:6px; padding:0 14px; font-weight:700; }}"
                f"QPushButton:hover {{ background:{_T['accent_soft']}; }}"
            )
            varios2_btn.setToolTip('Item solo para facturar a AFIP')
            varios2_btn.clicked.connect(self._add_varios_2_item)
            h_top.addWidget(varios2_btn)

        layout.addWidget(top)

        # ────────────────────────────────────────────────────────────────
        # ── Body: izquierda carrito | derecha panel ────────────────────
        # ────────────────────────────────────────────────────────────────
        body = QHBoxLayout()
        body.setSpacing(10)

        # ── Carrito (panel principal) ──
        cart_panel = QFrame()
        cart_panel.setObjectName('cartPanel')
        cart_panel.setStyleSheet(
            f"QFrame#cartPanel {{ background:{_T['surface']}; border:1px solid {_T['border']};"
            f" border-radius:8px; }}"
        )
        self._cart_panel = cart_panel
        cart_v = QVBoxLayout(cart_panel)
        cart_v.setContentsMargins(0, 0, 0, 0)
        cart_v.setSpacing(0)

        # Header carrito
        cart_hdr = QFrame()
        cart_hdr.setStyleSheet(f"QFrame {{ border-bottom:1px solid {_T['border_soft']}; background:transparent; }}")
        cart_hdr_l = QHBoxLayout(cart_hdr)
        cart_hdr_l.setContentsMargins(14, 10, 14, 10)
        cart_title = QLabel('Carrito')
        cart_title.setFont(QFont('Segoe UI', 12, QFont.Bold))
        cart_title.setStyleSheet(f"color:{_T['text']}; background:transparent; border:none;")
        cart_hdr_l.addWidget(cart_title)
        # De qué caja vino la venta y a nombre de quién se cobra (solo si vino
        # de otra caja).
        self._venta_origen_lbl = QLabel('')
        self._venta_origen_lbl.setStyleSheet(
            f"color:{_T['accent']}; background:{_T['accent_soft']}; border:none;"
            f" border-radius:4px; padding:2px 8px; font-size:11px; font-weight:700;"
        )
        self._venta_origen_lbl.setVisible(False)
        cart_hdr_l.addWidget(self._venta_origen_lbl)
        cart_hdr_l.addStretch(1)
        self.items_count_lbl = QLabel('0 items')
        self.items_count_lbl.setStyleSheet(
            f"color:{_T['text_muted']}; font-size:11px;"
            f" font-family:'JetBrains Mono', Consolas, monospace; background:transparent; border:none;"
        )
        cart_hdr_l.addWidget(self.items_count_lbl)
        cart_v.addWidget(cart_hdr)

        # Banda de Modo Fiado: sólo visible con el modo activo. Es la señal
        # principal de que el carrito NO se va a cobrar ahora.
        cart_v.addWidget(self._build_fiado_banner())

        # Aviso de una línea: "La venta pasó a la Compu 3". Va dentro del
        # carrito, arriba de la tabla: no tapa el botón Cobrar ni se apila.
        aviso_box = QWidget()
        aviso_box.setStyleSheet('background:transparent;')
        aviso_l = QVBoxLayout(aviso_box)
        aviso_l.setContentsMargins(10, 8, 10, 0)
        self.aviso_venta = AvisoVenta()
        aviso_l.addWidget(self.aviso_venta)
        aviso_box.setVisible(False)
        self._aviso_box = aviso_box
        self.aviso_venta.installEventFilter(self)
        cart_v.addWidget(aviso_box)

        # Tabla del carrito (4 columnas estilo mockup)
        self.cart_table = QTableWidget()
        self.cart_table.setColumnCount(5)
        self.cart_table.setHorizontalHeaderLabels(['Producto', 'Cantidad', 'Precio Unit.', 'Subtotal', ''])
        self.cart_table.verticalHeader().setVisible(False)
        self.cart_table.horizontalHeader().setSectionResizeMode(0, QHeaderView.Stretch)
        self.cart_table.horizontalHeader().setSectionResizeMode(1, QHeaderView.Fixed)
        self.cart_table.horizontalHeader().setSectionResizeMode(2, QHeaderView.Fixed)
        self.cart_table.horizontalHeader().setSectionResizeMode(3, QHeaderView.Fixed)
        self.cart_table.horizontalHeader().setSectionResizeMode(4, QHeaderView.Fixed)
        self.cart_table.setColumnWidth(1, 115)
        self.cart_table.setColumnWidth(2, 105)
        self.cart_table.setColumnWidth(3, 115)
        self.cart_table.setColumnWidth(4, 96)
        self.cart_table.setEditTriggers(QTableWidget.NoEditTriggers)
        self.cart_table.setSelectionBehavior(QTableWidget.SelectRows)
        self.cart_table.setStyleSheet(
            f"QTableWidget {{ border:none; background:{_T['surface']}; }}"
            f"QHeaderView::section {{ background:{_T['surface_alt']}; color:{_T['text_muted']};"
            f" padding:8px 12px; border:none; border-bottom:1px solid {_T['border']};"
            f" font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.4px; }}"
        )
        self.cart_table.cellClicked.connect(self._on_cart_cell_clicked)
        cart_v.addWidget(self.cart_table, 1)

        # Hint promo cercana
        self._promo_hint_lbl = QLabel('')
        self._promo_hint_lbl.setWordWrap(True)
        self._promo_hint_lbl.setVisible(False)
        self._promo_hint_lbl.setStyleSheet(
            f"QLabel {{ background:{_T['warning_bg']}; border:1px solid {_T['warning']};"
            f" border-radius:6px; padding:6px 10px; color:{_T['warning']}; font-size:11px; }}"
        )
        cart_v.addWidget(self._promo_hint_lbl)

        # Cartel del dólar: sale al agregar un producto que se compra en
        # dólares. Primero "Calculando precio en pesos…" y después la cuenta
        # hecha, para que el cajero vea de dónde salió el número y pueda
        # explicárselo al cliente.
        self._usd_hint_lbl = QLabel('')
        self._usd_hint_lbl.setWordWrap(True)
        self._usd_hint_lbl.setVisible(False)
        self._usd_hint_lbl.setTextFormat(Qt.RichText)
        cart_v.addWidget(self._usd_hint_lbl)
        self._usd_hint_timer = QTimer(self)
        self._usd_hint_timer.setSingleShot(True)
        self._usd_hint_timer.timeout.connect(self._ocultar_aviso_usd)
        self._esperando_dolar = False

        # Footer carrito: TOTAL + Cobrar
        cart_ft = QFrame()
        cart_ft.setStyleSheet(
            f"QFrame {{ background:{_T['surface_alt']}; border-top:1px solid {_T['border']};"
            f" border-bottom-left-radius:8px; border-bottom-right-radius:8px; }}"
        )
        ft_l = QHBoxLayout(cart_ft)
        ft_l.setContentsMargins(16, 14, 14, 14); ft_l.setSpacing(14)
        col = QVBoxLayout(); col.setSpacing(0); col.setContentsMargins(0, 0, 0, 0)
        total_lbl = QLabel('TOTAL')
        total_lbl.setStyleSheet(
            f"color:{_T['text_muted']}; background:transparent; border:none;"
            f" font-size:10px; font-weight:700; letter-spacing:0.6px;"
        )
        col.addWidget(total_lbl)
        self.total_amount_label = QLabel('$0.00')
        self.total_amount_label.setStyleSheet(
            f"color:{_T['text']}; background:transparent; border:none;"
            f" font-size:30px; font-weight:700;"
            f" font-family:'JetBrains Mono', Consolas, monospace;"
        )
        col.addWidget(self.total_amount_label)
        ft_l.addLayout(col, 1)
        ft_l.addStretch(1)

        clear_btn = QPushButton('Limpiar')
        clear_btn.setMinimumHeight(48); clear_btn.setMinimumWidth(100)
        clear_btn.setFont(QFont('Segoe UI', 11))
        clear_btn.setCursor(Qt.PointingHandCursor)
        clear_btn.setStyleSheet(
            f"QPushButton {{ background:{_T['surface']}; color:{_T['text_muted']};"
            f" border:1px solid {_T['border']}; border-radius:6px; font-weight:600; }}"
            f"QPushButton:hover {{ background:{_T['border_soft']}; color:{_T['text']}; }}"
        )
        clear_btn.clicked.connect(self.clear_cart)
        ft_l.addWidget(clear_btn)

        pending_btn = QPushButton('Dejar\npendiente')
        pending_btn.setMinimumHeight(48); pending_btn.setMinimumWidth(104)
        pending_btn.setFont(QFont('Segoe UI', 10, QFont.Bold))
        pending_btn.setCursor(Qt.PointingHandCursor)
        pending_btn.setToolTip('Guardar el carrito como venta pendiente y vaciarlo. '
                               'Queda en la lista PENDIENTES para retomarlo después.')
        pending_btn.setStyleSheet(
            f"QPushButton {{ background:{_T['warning_bg']}; color:{_T['warning']};"
            f" border:1px solid {_T['warning']}; border-radius:8px; padding:4px 12px;"
            f" font-weight:700; }}"
            f"QPushButton:hover {{ background:{_T['warning']}; color:white; }}"
        )
        pending_btn.clicked.connect(self._add_to_pending)
        self._pending_btn = pending_btn
        ft_l.addWidget(pending_btn)

        presup_btn = QPushButton('Presupuesto')
        presup_btn.setMinimumHeight(48); presup_btn.setMinimumWidth(120)
        presup_btn.setFont(QFont('Segoe UI', 11, QFont.Bold))
        presup_btn.setCursor(Qt.PointingHandCursor)
        presup_btn.setToolTip('Generar PDF de presupuesto sin descontar stock')
        presup_btn.setStyleSheet(
            "QPushButton { background:#7b3fa6; color:white; border:none;"
            " border-radius:8px; padding:6px 16px; font-weight:700; }"
            "QPushButton:hover { background:#6a1b9a; }"
            "QPushButton:disabled { background:#c9b6d6; color:white; }"
        )
        presup_btn.clicked.connect(self.generate_presupuesto)
        ft_l.addWidget(presup_btn)

        cobrar_btn = QPushButton('Cobrar\nF2')
        cobrar_btn.setMinimumHeight(56); cobrar_btn.setMinimumWidth(180)
        cobrar_btn.setFont(QFont('Segoe UI', 14, QFont.Bold))
        cobrar_btn.setCursor(Qt.PointingHandCursor)
        cobrar_btn.setStyleSheet(
            f"QPushButton {{ background:{_T['accent']}; color:white;"
            f" border:none; border-radius:8px; padding:6px 24px; font-weight:700; }}"
            f"QPushButton:hover {{ background:{_T['accent_hover']}; }}"
            f"QPushButton:disabled {{ background:#c9c2b3; color:white; }}"
        )
        cobrar_btn.clicked.connect(self.complete_sale)
        self._cobrar_btn = cobrar_btn
        self._cobrar_btn_css_normal = cobrar_btn.styleSheet()
        ft_l.addWidget(cobrar_btn)
        cart_v.addWidget(cart_ft)

        body.addWidget(cart_panel, 1)

        # ── Panel lateral derecho ──
        # Más angosto que antes (252 → 208): ACCIONES y CAJA ocupan menos y el
        # carrito gana ancho. El espacio que sobra abajo lo usa PENDIENTES.
        side = QWidget()
        side.setFixedWidth(208)
        side_v = QVBoxLayout(side)
        side_v.setContentsMargins(0, 0, 0, 0)
        side_v.setSpacing(8)

        # ACCIONES
        side_v.addWidget(self._build_acciones_card())
        # ESTADO
        side_v.addWidget(self._build_estado_card())
        # PENDIENTES (ventas en espera)
        side_v.addWidget(self._build_pending_card())
        # EN OTRAS CAJAS (ventas abiertas en otras PCs, para traerlas)
        self._otras_cajas_card = OtrasCajasCard()
        self._otras_cajas_card.elegida.connect(self._abrir_carrito_ajeno)
        side_v.addWidget(self._otras_cajas_card)

        side_v.addStretch(1)
        body.addWidget(side)

        layout.addLayout(body, 1)

        # ────────────────────────────────────────────────────────────────
        # ── Widgets ocultos: products_table + categorías ──
        # Se mantienen en memoria para no romper la lógica existente
        # (refresh_data, on_search_text_changed, _filter_by_category, etc).
        # No se agregan al layout visible.
        # ────────────────────────────────────────────────────────────────
        self.products_table = QTableWidget()
        self.products_table.setColumnCount(5)
        self.products_table.setHorizontalHeaderLabels(['FAV', 'Producto', 'Codigo', 'Precio', 'Stock'])
        self.products_table.setVisible(False)
        self.products_table.doubleClicked.connect(self.add_to_cart_from_table)
        # Menú contextual: ajustar stock por color en productos conjunto
        self.products_table.setContextMenuPolicy(Qt.CustomContextMenu)
        self.products_table.customContextMenuRequested.connect(self._show_product_context_menu)

        self._btn_off = (
            f"background:{_T['surface']};color:{_T['text_muted']};"
            f"border:1px solid {_T['border']};border-radius:6px;padding:4px 12px;"
            f"font-size:11px;font-weight:600;"
        )
        self._btn_on = (
            f"background:{_T['text']};color:white;border:1px solid {_T['text']};"
            f"border-radius:6px;padding:4px 12px;font-size:11px;font-weight:600;"
        )
        self._fav_style_off = f'QPushButton{{{self._btn_off}}} QPushButton:hover{{background:{_T["surface_alt"]};color:{_T["text"]};}}'
        self._fav_style_on  = f'QPushButton{{{self._btn_on}}} QPushButton:hover{{background:#000;}}'
        self._selected_category = None
        self._category_buttons = {}
        self._all_products = []
        # Layouts ocultos requeridos por métodos de la clase que asumen su existencia
        self._rubros_layout = QHBoxLayout()
        self._subcats_layout = QHBoxLayout()
        # Stub _filter_lbl (se referencia en algunos paths viejos)
        self._filter_lbl = QLabel(''); self._filter_lbl.setVisible(False)
        # Stub _result_count_lbl
        self.result_count_lbl = QLabel(''); self.result_count_lbl.setVisible(False)
        # Stub favorites_btn (eliminado del layout pero referenciado por métodos viejos)
        self.favorites_btn = QPushButton('Favoritos')
        self.favorites_btn.setCheckable(True)
        self.favorites_btn.setVisible(False)

        # Atajos F1-F7
        from PyQt5.QtWidgets import QShortcut
        from PyQt5.QtGui import QKeySequence
        QShortcut(QKeySequence("F1"), self, self._open_search_dialog)
        QShortcut(QKeySequence("F2"), self, self.complete_sale)
        QShortcut(QKeySequence("F3"), self, self._open_cliente_dialog)
        QShortcut(QKeySequence("F4"), self, self._open_promos_dialog)
        QShortcut(QKeySequence("F5"), self, self._cambiar_cajero)
        QShortcut(QKeySequence("F6"), self, self._open_descuento_dialog)
        QShortcut(QKeySequence("F7"), self, self._goto_caja)
        QShortcut(QKeySequence("F8"), self, self._trigger_sync)

        # Cargar datos iniciales
        self.refresh_data()
        # Aplicar filtro de favoritos por defecto
        QTimer.singleShot(50, self._apply_initial_filter)

    def _apply_initial_filter(self):
        try:
            if hasattr(self, 'show_favorites_only'):
                self.show_favorites_only = False
        except Exception:
            pass

    def _build_acciones_card(self):
        from pos_system.ui.theme import COLORS as _T
        card = QFrame()
        card.setStyleSheet(
            f"QFrame {{ background:{_T['surface']}; border:1px solid {_T['border']};"
            f" border-radius:8px; }}"
        )
        v = QVBoxLayout(card)
        v.setContentsMargins(12, 10, 12, 12); v.setSpacing(8)

        l = QLabel('ACCIONES')
        l.setStyleSheet(
            f"color:{_T['text_muted']}; font-size:10px; font-weight:700;"
            f" letter-spacing:0.5px; background:transparent; border:none;"
        )
        v.addWidget(l)

        grid = QGridLayout(); grid.setSpacing(6)
        actions = [
            ('F1', 'Buscar',      self._open_search_dialog),
            ('F3', 'Cliente',     self._open_cliente_dialog),
            ('F4', 'Promo',       self._open_promos_dialog),
            ('F5', 'Cajero',      self._cambiar_cajero),
            ('F7', 'Caja',        self._goto_caja),
            ('F8', 'Sincronizar', self._trigger_sync),
        ]
        for i, (key, lbl, fn) in enumerate(actions):
            b = self._make_action_button(key, lbl, fn)
            grid.addWidget(b, i // 2, i % 2)
        v.addLayout(grid)

        # Descuento aparte y a lo ancho: toca la plata que se cobra, no es una
        # navegación más. Perdido entre los otros seis nadie lo encontraba.
        sep = QFrame()
        sep.setFrameShape(QFrame.HLine)
        sep.setStyleSheet(f"background:{_T['border']}; max-height:1px; border:none;")
        v.addSpacing(2)
        v.addWidget(sep)
        v.addSpacing(2)

        self._desc_btn = QPushButton('F6   Descuento')
        self._desc_btn.setMinimumHeight(46)
        self._desc_btn.setCursor(Qt.PointingHandCursor)
        self._desc_btn.setStyleSheet(
            f"QPushButton {{ text-align:left; padding:4px 10px;"
            f" background:{_T['accent_soft']}; color:{_T['accent']};"
            f" border:1.5px solid {_T['accent']}; border-radius:6px;"
            f" font-size:12px; font-weight:800; }}"
            f"QPushButton:hover {{ background:{_T['accent']}; color:#ffffff; }}"
        )
        self._desc_btn.clicked.connect(self._open_descuento_dialog)
        v.addWidget(self._desc_btn)
        return card

    def _make_action_button(self, key, label, fn):
        from pos_system.ui.theme import COLORS as _T
        b = QPushButton(f"{key}\n{label}")
        b.setMinimumHeight(44)
        b.setCursor(Qt.PointingHandCursor)
        b.setStyleSheet(
            f"QPushButton {{ text-align:left; padding:4px 8px;"
            f" background:{_T['surface']}; color:{_T['text']};"
            f" border:1px solid {_T['border']}; border-radius:6px;"
            f" font-size:11px; font-weight:700; }}"
            f"QPushButton:hover {{ background:{_T['surface_alt']}; }}"
        )
        b.clicked.connect(fn)
        return b

    def _build_estado_card(self):
        from pos_system.ui.theme import COLORS as _T
        card = QFrame()
        card.setStyleSheet(
            f"QFrame {{ background:{_T['surface']}; border:1px solid {_T['border']};"
            f" border-radius:8px; }}"
        )
        v = QVBoxLayout(card)
        v.setContentsMargins(12, 10, 12, 12); v.setSpacing(6)
        l = QLabel('ESTADO')
        l.setStyleSheet(
            f"color:{_T['text_muted']}; font-size:10px; font-weight:700;"
            f" letter-spacing:0.5px; background:transparent; border:none;"
        )
        v.addWidget(l)

        self._estado_sync_lbl  = self._estado_row(_T['success'], 'Sincronizado')
        self._estado_stock_lbl = self._estado_row(_T['warning'], 'Stock OK')
        v.addWidget(self._estado_sync_lbl)
        v.addWidget(self._estado_stock_lbl)
        # Refresh inmediato + cada 10s (Firebase puede tardar varios segundos en
        # inicializarse en el thread de fondo, por eso reintentamos)
        QTimer.singleShot(800,  self._refresh_estado_card)
        QTimer.singleShot(3000, self._refresh_estado_card)
        QTimer.singleShot(8000, self._refresh_estado_card)
        self._estado_timer = QTimer(self)
        self._estado_timer.timeout.connect(self._refresh_estado_card)
        self._estado_timer.start(10_000)
        return card

    def _estado_row(self, color, txt):
        from pos_system.ui.theme import COLORS as _T
        w = QWidget()
        h = QHBoxLayout(w); h.setContentsMargins(0, 0, 0, 0); h.setSpacing(6)
        d = QLabel('●')
        d.setStyleSheet(f"color:{color}; font-size:12px; background:transparent; border:none;")
        t = QLabel(txt)
        t.setStyleSheet(f"color:{_T['text_muted']}; font-size:11px; background:transparent; border:none;")
        h.addWidget(d); h.addWidget(t); h.addStretch(1)
        w._dot = d; w._txt = t
        return w

    def _refresh_estado_card(self):
        from pos_system.ui.theme import COLORS as _T
        try:
            from pos_system.utils.firebase_sync import get_firebase_sync
            fb = get_firebase_sync()
            if fb and fb.enabled:
                self._estado_sync_lbl._dot.setStyleSheet(
                    f"color:{_T['success']}; font-size:12px; background:transparent; border:none;")
                self._estado_sync_lbl._txt.setText('Conectado')
                self._estado_sync_lbl._txt.setStyleSheet(
                    f"color:{_T['success']}; font-size:11px; font-weight:600;"
                    f" background:transparent; border:none;")
            else:
                self._estado_sync_lbl._dot.setStyleSheet(
                    f"color:{_T['warning']}; font-size:12px; background:transparent; border:none;")
                self._estado_sync_lbl._txt.setText('Sin conexión')
                self._estado_sync_lbl._txt.setStyleSheet(
                    f"color:{_T['warning']}; font-size:11px; font-weight:600;"
                    f" background:transparent; border:none;")
        except Exception:
            pass
        try:
            low = self.product_model.get_low_stock(threshold=3) or []
            # Excluir vinculados: su stock no es propio (se repone el producto
            # fuente, que ya aparece acá por su cuenta si está bajo).
            real_low = [p for p in low if (p.get('stock') or 0) > 0 and not has_links(p)]
            if real_low:
                self._estado_stock_lbl._dot.setStyleSheet(f"color:{_T['warning']}; font-size:12px; background:transparent; border:none;")
                self._estado_stock_lbl._txt.setText(f'{len(real_low)} con stock bajo')
            else:
                self._estado_stock_lbl._dot.setStyleSheet(f"color:{_T['success']}; font-size:12px; background:transparent; border:none;")
                self._estado_stock_lbl._txt.setText('Stock OK')
        except Exception:
            pass

    # ════════════════════════════════════════════════════════════════════
    # ── VENTAS PENDIENTES / EN ESPERA (hold del carrito) ────────────────
    # ════════════════════════════════════════════════════════════════════
    def _build_pending_card(self):
        """Card lateral de ventas pendientes: header desplegable + lista.
        El título titila cuando hay al menos un pendiente."""
        from pos_system.ui.theme import COLORS as _T
        card = QFrame()
        card.setObjectName('pendCard')
        card.setStyleSheet(
            f"QFrame#pendCard {{ background:{_T['surface']}; border:1px solid {_T['border']};"
            f" border-radius:8px; }}"
        )
        self._pending_card = card
        self._pending_expanded = False

        v = QVBoxLayout(card)
        v.setContentsMargins(12, 10, 12, 10); v.setSpacing(6)

        # ── Header clickable (desplegar / colapsar) ──
        header = QWidget()
        header.setObjectName('pendHeader')
        header.setStyleSheet("QWidget#pendHeader { background:transparent; }")
        header.setCursor(Qt.PointingHandCursor)
        hl = QHBoxLayout(header); hl.setContentsMargins(0, 0, 0, 0); hl.setSpacing(6)

        self._pending_header_lbl = QLabel('PENDIENTES')
        self._pending_header_lbl.setStyleSheet(
            f"color:{_T['text_muted']}; font-size:10px; font-weight:700;"
            f" letter-spacing:0.5px; background:transparent; border:none;"
        )
        hl.addWidget(self._pending_header_lbl)

        self._pending_count_lbl = QLabel('0')
        self._pending_count_lbl.setAlignment(Qt.AlignCenter)
        self._pending_count_lbl.setFixedHeight(16)
        self._pending_count_lbl.setMinimumWidth(16)
        self._pending_count_lbl.setStyleSheet(
            f"background:{_T['warning']}; color:white; border-radius:8px;"
            f" font-size:10px; font-weight:700; padding:0 5px;"
        )
        self._pending_count_lbl.setVisible(False)
        hl.addWidget(self._pending_count_lbl)
        hl.addStretch(1)

        self._pending_chevron = QLabel('▸')
        self._pending_chevron.setStyleSheet(
            f"color:{_T['text_muted']}; font-size:11px; background:transparent; border:none;"
        )
        hl.addWidget(self._pending_chevron)
        header.mousePressEvent = lambda e: self._toggle_pending_expand()
        v.addWidget(header)

        # ── Body colapsable: scroll con la lista ──
        self._pending_body = QWidget()
        self._pending_body.setStyleSheet("background:transparent;")
        bv = QVBoxLayout(self._pending_body)
        bv.setContentsMargins(0, 4, 0, 0); bv.setSpacing(0)

        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setFrameShape(QFrame.NoFrame)
        scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        scroll.setMaximumHeight(300)
        scroll.setStyleSheet("QScrollArea { background:transparent; border:none; }")
        inner = QWidget()
        inner.setStyleSheet("background:transparent;")
        self._pending_list_v = QVBoxLayout(inner)
        self._pending_list_v.setContentsMargins(0, 0, 0, 0); self._pending_list_v.setSpacing(6)
        self._pending_list_v.addStretch(1)
        scroll.setWidget(inner)
        bv.addWidget(scroll)
        self._pending_body.setVisible(False)
        v.addWidget(self._pending_body)

        # ── Timer de titilado ──
        self._pending_rows = []          # frames de las filas (para titilar)
        self._pending_blink_on = False
        self._pending_blink_timer = QTimer(self)
        self._pending_blink_timer.timeout.connect(self._tick_pending_blink)

        # Carga inicial (puede haber pendientes de una sesión previa)
        QTimer.singleShot(300, self._refresh_pending_panel)
        return card

    def _toggle_pending_expand(self):
        self._pending_expanded = not getattr(self, '_pending_expanded', False)
        self._pending_body.setVisible(self._pending_expanded)
        self._pending_chevron.setText('▾' if self._pending_expanded else '▸')

    def _pending_row_css(self, on: bool) -> str:
        """Estilo del frame de una fila pendiente. on=True → resaltado (titilando)."""
        from pos_system.ui.theme import COLORS as _T
        if on:
            return (
                f"QFrame#pendRow {{ background:{_T['warning_bg']}; border:1px solid {_T['warning']};"
                f" border-radius:6px; }}"
            )
        return (
            f"QFrame#pendRow {{ background:{_T['surface_alt']}; border:1px solid {_T['border']};"
            f" border-radius:6px; }}"
            f"QFrame#pendRow:hover {{ border-color:{_T['warning']}; background:{_T['warning_bg']}; }}"
        )

    def _tick_pending_blink(self):
        """Titila las FILAS pendientes (fondo + borde + nombre del cajero), que es
        lo que se ve. El título queda fijo en color de alerta."""
        from pos_system.ui.theme import COLORS as _T
        self._pending_blink_on = not getattr(self, '_pending_blink_on', False)
        on = self._pending_blink_on
        frame_css = self._pending_row_css(on)
        name_color = _T['warning'] if on else _T['text']
        for w in list(getattr(self, '_pending_rows', [])):
            try:
                w.setStyleSheet(frame_css)
                lbl = getattr(w, '_name_lbl', None)
                if lbl is not None:
                    lbl.setStyleSheet(
                        f"color:{name_color}; font-size:11px; font-weight:700;"
                        f" background:transparent; border:none;"
                    )
            except RuntimeError:
                # La fila fue destruida (refresh concurrente); se ignora.
                continue

    def _refresh_pending_panel(self):
        """Reconstruye la lista de pendientes, el badge y el titilado."""
        from pos_system.ui.theme import COLORS as _T
        if not hasattr(self, '_pending_list_v'):
            return
        try:
            pendings = self.pending_model.get_all()
        except Exception as e:
            logger.warning(f"No se pudieron leer pendientes: {e}")
            pendings = []

        lay = self._pending_list_v
        # Vaciar la lista (widgets + spacers) y soltar las refs de filas viejas
        self._pending_rows = []
        while lay.count():
            item = lay.takeAt(0)
            w = item.widget()
            if w:
                w.deleteLater()

        n = len(pendings)
        self._pending_count_lbl.setText(str(n))
        self._pending_count_lbl.setVisible(n > 0)

        if n == 0:
            hint = QLabel('Sin ventas pendientes')
            hint.setStyleSheet(
                f"color:{_T['text_dim']}; font-size:11px; font-style:italic;"
                f" background:transparent; border:none; padding:4px 2px;"
            )
            lay.addWidget(hint)
        else:
            for p in pendings:
                lay.addWidget(self._build_pending_row(p))
        lay.addStretch(1)

        # Header fijo en color de alerta cuando hay pendientes (el titilado real
        # pasa en las filas). Cuando no hay, vuelve a muted.
        header_color = _T['warning'] if n > 0 else _T['text_muted']
        self._pending_header_lbl.setStyleSheet(
            f"color:{header_color}; font-size:10px; font-weight:700;"
            f" letter-spacing:0.5px; background:transparent; border:none;"
        )

        # Titilado de filas: activo solo si hay pendientes
        if n > 0:
            self._pending_blink_on = False
            if not self._pending_blink_timer.isActive():
                self._pending_blink_timer.start(650)
        else:
            self._pending_blink_timer.stop()

    def _build_pending_row(self, p):
        """Fila chica de un pendiente: cajero + total + items/hora. Click → preview."""
        from pos_system.ui.theme import COLORS as _T
        pid = int(p.get('id'))
        cajero = (p.get('cajero_nombre') or 'Cajero').strip() or 'Cajero'
        total = float(p.get('total') or 0)
        cnt = float(p.get('items_count') or 0)
        created = str(p.get('created_at') or '')
        hhmm = created[11:16] if len(created) >= 16 else created

        w = QFrame()
        w.setObjectName('pendRow')
        w.setCursor(Qt.PointingHandCursor)
        w.setStyleSheet(self._pending_row_css(False))
        wl = QVBoxLayout(w); wl.setContentsMargins(8, 6, 8, 6); wl.setSpacing(2)

        top = QHBoxLayout(); top.setContentsMargins(0, 0, 0, 0); top.setSpacing(4)
        name = QLabel(cajero[:18])
        name.setStyleSheet(
            f"color:{_T['text']}; font-size:11px; font-weight:700;"
            f" background:transparent; border:none;"
        )
        w._name_lbl = name   # referencia para el titilado
        top.addWidget(name); top.addStretch(1)
        tot = QLabel(f"${_fmt_money(total)}")
        tot.setStyleSheet(
            f"color:{_T['warning']}; font-size:11px; font-weight:700;"
            f" background:transparent; border:none;"
            f" font-family:'JetBrains Mono', Consolas, monospace;"
        )
        top.addWidget(tot)
        wl.addLayout(top)

        sub = QLabel(f"{_fmt_qty(cnt)} item{'s' if cnt != 1 else ''}"
                     + (f"  ·  {hhmm}" if hhmm else ''))
        sub.setStyleSheet(
            f"color:{_T['text_muted']}; font-size:10px;"
            f" background:transparent; border:none;"
        )
        wl.addWidget(sub)

        w.mousePressEvent = lambda e, _id=pid: self._open_pending_preview(_id)
        if not hasattr(self, '_pending_rows'):
            self._pending_rows = []
        self._pending_rows.append(w)
        return w

    def _current_turno_nombre(self):
        """Nombre del cajero/turno activo (fallbacks consistentes con complete_sale)."""
        return (
            self.current_user.get('turno_nombre')
            or self.current_user.get('full_name')
            or self.current_user.get('username', '')
            or 'Cajero'
        )

    def _add_to_pending(self):
        """Guarda el carrito actual como pendiente y lo vacía."""
        if self._congelado:
            return
        if not self.cart:
            QMessageBox.warning(self, 'Carrito vacío',
                'No hay nada para dejar pendiente. Agregá productos primero.')
            return

        # Quién dejó la venta = quien INICIÓ el carrito (sellado en
        # update_cart_display), no quien la archiva. Fallback al turno actual.
        cajero_nombre = (self._cart_cajero_fijo or getattr(self, '_cart_cajero', None)
                         or self._current_turno_nombre())

        try:
            self.pending_model.create(
                items=self.cart,
                cajero_nombre=cajero_nombre,
                user_id=self.current_user.get('id'),
                pc_id=self.pc_id,
                # Al restaurarla se cobra a nombre de quien la empezó.
                cajero_original=cajero_nombre,
            )
        except Exception as e:
            logger.exception('Error dejando venta pendiente')
            QMessageBox.critical(self, 'Error',
                f'No se pudo dejar la venta pendiente:\n{e}')
            return

        # Vaciar carrito (sin pedir confirmación: la venta quedó guardada).
        # update_cart_display limpia self._cart_cajero al quedar vacío.
        self.cart = []
        self.descuento_manual = None
        self.update_cart_display()
        try:
            self.reset_category_filter()
        except Exception:
            pass

        # Anti doble-tap (pantalla táctil): el botón se desactiva un instante
        # para que un segundo toque no dispare el aviso de "Carrito vacío".
        try:
            self._pending_btn.setEnabled(False)
            QTimer.singleShot(500, lambda: self._pending_btn.setEnabled(True))
        except Exception:
            pass

        self._refresh_pending_panel()
        # Desplegar para que el cajero vea que se movió a la lista
        if not getattr(self, '_pending_expanded', False):
            self._toggle_pending_expand()

    def _open_pending_preview(self, pending_id):
        """Abre la vista previa chica de un pendiente y aplica la acción elegida."""
        try:
            p = self.pending_model.get_by_id(int(pending_id))
        except Exception:
            p = None
        if not p:
            self._refresh_pending_panel()
            return
        dlg = PendingPreviewDialog(self, pending=p)
        # WA_DeleteOnClose: el dialogo se destruye al cerrarse en vez de quedar
        # colgado como hijo de SalesView (que vive toda la sesión).
        dlg.setAttribute(Qt.WA_DeleteOnClose)
        dlg.exec_()
        act = dlg.action  # capturar antes de que deleteLater lo libere
        if act == 'restore':
            self._restore_pending(int(pending_id))
        elif act == 'delete':
            try:
                self.pending_model.delete(int(pending_id))
            except Exception:
                logger.exception('No se pudo descartar el pendiente')
            self._refresh_pending_panel()

    def _restore_pending(self, pending_id):
        """Devuelve un pendiente al carrito y lo borra de la lista."""
        try:
            p = self.pending_model.get_by_id(int(pending_id))
        except Exception:
            p = None
        if not p:
            self._refresh_pending_panel()
            return
        items = p.get('items') or []

        if self.cart:
            reply = QMessageBox.question(
                self, 'Carrito con productos',
                'El carrito actual tiene productos.\n'
                'Volver a esta venta pendiente lo reemplazará.\n\n¿Continuar?',
                QMessageBox.Yes | QMessageBox.No, QMessageBox.No
            )
            if reply != QMessageBox.Yes:
                return

        # ── Revalidar stock de items conjunto contra el stock VIVO ──
        # El pendiente pudo quedar guardado un buen rato: se avisa si el stock
        # de algún conjunto ya no alcanza. (La venta igual recalcula todo contra
        # la base al cobrar.)
        stock_warnings = [
            (pr['nombre'] or 'Item', pr['texto'])
            for pr in self._recalcular_conjuntos_del_carrito(items)
        ]

        # ── Borrar la fila ANTES de poblar el carrito ──
        # Si el DELETE no afecta ninguna fila (o falla), abortamos sin tocar el
        # carrito: evita que un pendiente "fantasma" se restaure/cobre dos veces.
        try:
            removed = self.pending_model.delete(int(pending_id))
        except Exception:
            logger.exception('No se pudo borrar el pendiente al restaurar')
            QMessageBox.warning(self, 'Pendiente',
                'No se pudo quitar la venta de la lista de pendientes.\n'
                'Probá de nuevo en un momento.')
            self._refresh_pending_panel()
            return
        if not removed:
            # Otra acción ya lo quitó; refrescamos y salimos sin duplicar.
            self._refresh_pending_panel()
            return

        self.cart = items
        # Conservar al cajero original del pendiente: figura y se cobra a su
        # nombre aunque la retome otro. Los pendientes de antes de la columna
        # (cajero_original NULL) se siguen cobrando a nombre del turno.
        self._cart_cajero = (p.get('cajero_nombre') or '').strip() or None
        self._venta_epoch = None
        self._cart_cajero_fijo = (p.get('cajero_original') or '').strip() or None
        self._venta_traida_de = None
        self.update_cart_display()
        self._refresh_pending_panel()

        if stock_warnings:
            detalle = '\n'.join(f'•  {n}: {e}' for n, e in stock_warnings)
            QMessageBox.warning(
                self, 'Stock cambiado',
                'El stock de estos productos por fracción cambió desde que se '
                'dejó pendiente y ya no alcanza:\n\n' + detalle +
                '\n\nRevisá o recargá esas líneas antes de cobrar.'
            )

    def _leer_conjunto(self, product_id):
        """Fila de stock de un conjunto en la base local, o None."""
        try:
            rows = self.db.execute_query(
                "SELECT id, name, es_conjunto, conjunto_unidades, conjunto_restante, "
                "conjunto_contenido, conjunto_colores, conjunto_unidad_medida "
                "FROM products WHERE id = ? LIMIT 1", (int(product_id),)
            ) or []
        except Exception:
            logger.exception('No se pudo leer el stock de un conjunto')
            return None
        return rows[0] if rows else None

    def _recalcular_conjuntos_del_carrito(self, items=None):
        """Recalcula lo que queda de cada conjunto del carrito contra el stock
        VIVO de la base, encadenando las líneas del mismo producto y variedad.

        Es la misma cuenta que hace la venta al cobrar (`venta_conjunto`), así
        que lo que ve el carrito y lo que se descuenta no pueden separarse.
        Devuelve los problemas con un texto para el cajero.
        """
        from pos_system.models.venta_conjunto import simular_carrito
        problemas = simular_carrito(self.cart if items is None else items,
                                    self._leer_conjunto)
        for pr in problemas:
            if pr['motivo'] == 'sin_stock':
                pr['texto'] = f"faltan {_fmt_qty(pr['falta'])} para cubrir la venta"
            elif pr['motivo'] == 'sin_variedad':
                pr['texto'] = 'no tiene elegida la variedad (color o modelo)'
            else:
                pr['texto'] = 'esa variedad ya no existe en el catálogo'
        return problemas

    def _lineas_de_conjunto_incompletas(self, items):
        """Líneas de un producto conjunto que no traen cómo se vende (un
        presupuesto viejo convertido): cobradas así no descuentan nada."""
        malas = []
        for it in items or []:
            if it.get('is_conjunto') or it.get('is_mp') or it.get('stock_descontado'):
                continue
            pid = it.get('product_id')
            if not pid:
                continue
            fila = self._leer_conjunto(pid)
            if fila and int(fila.get('es_conjunto') or 0) == 1:
                malas.append(it.get('product_name') or fila.get('name') or 'Item')
        return malas

    def _conjuntos_listos_para_cobrar(self):
        """Revisa los conjuntos del carrito antes de abrir el cobro.

        Bloquea lo que no se puede descontar sin inventar (línea sin variedad,
        variedad borrada, conjunto cargado sin presentación). Si el stock ya no
        alcanza, avisa cuánto falta y deja cobrar igual: la mercadería está en
        la mano del cliente; se descuenta lo que hay y el faltante queda en el
        historial. Devuelve True si se puede seguir.
        """
        incompletas = self._lineas_de_conjunto_incompletas(self.cart)
        problemas = self._recalcular_conjuntos_del_carrito()
        bloqueantes = [p for p in problemas if p['motivo'] != 'sin_stock']
        if incompletas or bloqueantes:
            renglones = [f'•  {n}: falta elegir presentación y variedad'
                         for n in incompletas]
            renglones += [f"•  {p['nombre']}: {p['texto']}" for p in bloqueantes]
            QMessageBox.warning(
                self, 'Revisá el carrito',
                'Estos productos no se pueden cobrar así porque no se sabe de '
                'dónde descontar el stock:\n\n' + '\n'.join(renglones) +
                '\n\nQuitalos y volvé a cargarlos desde el buscador.'
            )
            return False
        faltan = [p for p in problemas if p['motivo'] == 'sin_stock']
        if faltan:
            detalle = '\n'.join(f"•  {p['nombre']}: {p['texto']}" for p in faltan)
            resp = QMessageBox.question(
                self, 'Stock insuficiente',
                'Según el sistema no alcanza el stock de:\n\n' + detalle +
                '\n\nSi la mercadería está en la mano, cobrá igual: se descuenta '
                'lo que hay y la diferencia queda anotada en el historial para '
                'revisar el conteo.\n\n¿Cobrar igual?',
                QMessageBox.Yes | QMessageBox.No, QMessageBox.No
            )
            return resp == QMessageBox.Yes
        return True

    # ════════════════════════════════════════════════════════════════════
    # ── VENTA COMPARTIDA ENTRE CAJAS (carritos vivos) ───────────────────
    # ════════════════════════════════════════════════════════════════════
    def _estado_carrito_vivo(self):
        """(epoch, estado) para publicar. Con el carrito vacío, estado None y el
        epoch de la última venta, para que su documento quede vacío."""
        if not self.cart:
            return self._venta_epoch_cerrada, None
        if not self._venta_epoch:
            self._venta_epoch = _vivo.nuevo_epoch()
        try:
            items_json = _vivo.serializar_items(self.cart, self._ref_producto)
            descuento_monto = self._descuento_total()
        except Exception:
            logger.exception('Carritos vivos: no se pudo armar el carrito para publicar')
            return None, None
        return self._venta_epoch, _vivo.armar_estado(
            pc_id=self.pc_id,
            pc_nombre=self._nombre_caja(),
            epoch=self._venta_epoch,
            items_json=items_json,
            items=self.cart,
            cajero=self._cart_cajero_fijo or self._cart_cajero or self._current_turno_nombre(),
            descuento=self.descuento_manual,
            descuento_monto=descuento_monto,
            presupuesto=self._ref_presupuesto(),
            fiado=self._ref_fiado(),
            cobrando=self._cobrando_vivo,
            traida_de=self._venta_traida_de,
        )

    def _ref_producto(self, product_id):
        rows = self.db.execute_query(
            "SELECT firebase_id, barcode FROM products WHERE id = ? LIMIT 1", (int(product_id),)
        ) or []
        return dict(rows[0]) if rows else None

    def _buscar_producto_local(self, ref):
        """Id local del producto que en otra caja tenía este firebase_id o
        código de barras."""
        for campo in ('firebase_id', 'barcode'):
            valor = str((ref or {}).get(campo) or '').strip()
            if not valor:
                continue
            rows = self.db.execute_query(
                f"SELECT id FROM products WHERE {campo} = ? LIMIT 1", (valor,)
            ) or []
            if rows:
                return int(rows[0]['id'])
        return None

    def _ref_presupuesto(self):
        pres_id = getattr(self, '_pending_presupuesto_id', None)
        if not pres_id:
            return None
        rows = self.db.execute_query(
            "SELECT firebase_id, numero FROM presupuestos WHERE id = ? LIMIT 1", (int(pres_id),)
        ) or []
        if not rows:
            return None
        return {'firebase_id': str(rows[0].get('firebase_id') or ''), 'numero': rows[0].get('numero')}

    def _presupuesto_local(self, ref):
        fid = str((ref or {}).get('firebase_id') or '').strip()
        if not fid:
            return None
        rows = self.db.execute_query(
            "SELECT id FROM presupuestos WHERE firebase_id = ? LIMIT 1", (fid,)
        ) or []
        return int(rows[0]['id']) if rows else None

    def _ref_fiado(self):
        if not self._fiado_mode or not self._fiado_cliente:
            return None
        cli = self._fiado_cliente
        return {'firebase_id': str(cli.get('firebase_id') or ''), 'nombre': str(cli.get('nombre') or '')}

    def _cliente_fiado_local(self, ref):
        fid = str((ref or {}).get('firebase_id') or '').strip()
        if not fid:
            return None
        try:
            return next((c for c in self.fiado_model.get_clientes()
                         if str(c.get('firebase_id') or '') == fid), None)
        except Exception:
            logger.exception('Carritos vivos: no se pudo leer el cliente de fiado')
            return None

    def _carrito_cambio(self):
        """Lo llaman los repintados del carrito: lleva el id de la venta y
        avisa que hay que publicar."""
        if self.cart:
            if not self._venta_epoch:
                self._venta_epoch = _vivo.nuevo_epoch()
        else:
            if self._venta_epoch:
                self._venta_epoch_cerrada = self._venta_epoch
                self._venta_epoch = None
                # Venta cobrada o vaciada: el aviso de esa venta ya no aplica.
                aviso = getattr(self, 'aviso_venta', None)
                if aviso is not None:
                    aviso.ocultar()
            self._cart_cajero_fijo = None
            self._venta_traida_de = None
            self._cobrando_vivo = False
        self._actualizar_origen_lbl()
        cc = getattr(self, 'carrito_compartido', None)
        if cc is not None:
            cc.cambio()

    def _cajero_de_la_venta(self):
        """A nombre de quién se cobra: el cajero que empezó la venta si vino de
        otra caja; si no, el de turno (como siempre)."""
        return self._cart_cajero_fijo or self._current_turno_nombre()

    def _actualizar_origen_lbl(self):
        lbl = getattr(self, '_venta_origen_lbl', None)
        if lbl is None:
            return
        origen = self._venta_traida_de or {}
        cajero = self._cart_cajero_fijo or ''
        if self.cart and origen:
            lbl.setText(f"Vino de la {origen.get('pc_nombre') or 'otra caja'}"
                        + (f" · se cobra a nombre de {cajero}" if cajero else ''))
            lbl.setVisible(True)
        elif self.cart and cajero and cajero != self._current_turno_nombre():
            # Pendiente retomado por otro cajero: se cobra a nombre de quien la empezó.
            lbl.setText(f"Se cobra a nombre de {cajero}")
            lbl.setVisible(True)
        else:
            lbl.setVisible(False)

    def _mostrar_aviso(self, texto, tono='aviso', ms=None):
        self._aviso_box.setVisible(True)
        self.aviso_venta.mostrar(texto, tono, ms)

    # ── Congelar el carrito un instante (traer / entregar) ──
    # Mientras la nube contesta, lo que se escanea o se busca no entra al
    # carrito: queda en fila y entra apenas termina. Así no se pierde nada ni
    # se mezcla con la venta que llega o que se va.
    def _congelar(self):
        self._congelado += 1
        self.cart_table.setEnabled(False)
        for b in (self._cobrar_btn, self._pending_btn):
            b.setEnabled(False)

    def _descongelar(self):
        self._congelado = max(0, self._congelado - 1)
        if self._congelado:
            return
        self.cart_table.setEnabled(True)
        for b in (self._cobrar_btn, self._pending_btn):
            b.setEnabled(True)
        cola, self._cola_carga = self._cola_carga, []
        for tipo, dato in cola:
            if tipo == 'producto':
                self.add_to_cart(dato)
            elif tipo == 'mp':
                self._add_mp_lineas_to_cart(dato)
            elif tipo == 'linea':
                self.cart.append(dato)
                self.update_cart_display()

    def _encolar_si_congelado(self, tipo, dato):
        """True si el carrito está congelado y `dato` quedó en la fila."""
        if not self._congelado:
            return False
        self._cola_carga.append((tipo, dato))
        return True

    def _pintar_otras_cajas(self, carritos=None):
        cc = self.carrito_compartido
        if carritos is None:
            carritos = cc.carritos()
        self._otras_cajas_card.mostrar(carritos, cc.en_linea, conectado=cc.conectado)
        dlg = getattr(self, '_dialogo_ajeno', None)
        if dlg is not None:
            try:
                dlg.actualizar(cc.doc_de(dlg.pc_id))
            except RuntimeError:
                self._dialogo_ajeno = None

    def _bloqueo_para_traer(self, doc):
        """Por qué no se puede traer esa venta ahora ('' si se puede)."""
        nombre = _vivo.nombre_de_caja(doc)
        if self.cart:
            return ('Tu carrito tiene productos. Cobralo o dejalo pendiente '
                    'antes de traer esta venta.')
        cc = self.carrito_compartido
        if not cc.conectado or cc.en_linea is False:
            return 'Sin conexión: ahora no se puede traer. Probá en un rato.'
        if doc.get('cobrando'):
            return f'La están cobrando en la {nombre}.'
        if not _vivo.vigente(doc, cc.ahora()):
            return (f'La {nombre} no da señales hace rato (apagada o sin internet). '
                    f'Terminá la venta allá.')
        _items, faltan = _vivo.adaptar_items(_vivo.leer_items(doc.get('items_json')),
                                             self._buscar_producto_local)
        if faltan:
            lista = ', '.join(faltan[:3]) + ('…' if len(faltan) > 3 else '')
            return (f'Esta caja todavía no tiene en su catálogo: {lista}. '
                    f'Sincronizá (F8) y probá de nuevo.')
        return ''

    def _abrir_carrito_ajeno(self, pc_id):
        cc = self.carrito_compartido
        doc = cc.doc_de(pc_id)
        if not _vivo.tiene_venta(doc):
            self._pintar_otras_cajas()
            return
        dlg = CarritoAjenoDialog(self, pc_id, doc, self._bloqueo_para_traer, ahora=cc.ahora)
        dlg.setAttribute(Qt.WA_DeleteOnClose)
        self._dialogo_ajeno = dlg
        try:
            dlg.exec_()
            accion, visto = dlg.action, dict(dlg.doc or {})
        finally:
            self._dialogo_ajeno = None
        if accion == 'traer':
            self._traer_venta(pc_id, visto)

    def _traer_venta(self, pc_id, doc):
        """Pide la venta a la otra caja y la carga cuando la entrega."""
        motivo = self._bloqueo_para_traer(doc)
        if motivo:
            QMessageBox.information(self, 'Traer venta', motivo)
            return
        nombre = _vivo.nombre_de_caja(doc, pc_id)
        quien = {'pc_id': self.pc_id, 'pc_nombre': self._nombre_caja(),
                 'cajero': self._current_turno_nombre()}
        self._mostrar_aviso(f'Pidiendo la venta a la {nombre}…', 'espera', ms=60_000)
        QApplication.setOverrideCursor(Qt.WaitCursor)
        self._congelar()
        try:
            r = self.carrito_compartido.traer(pc_id, str(doc.get('epoch') or ''), quien)
            if r.get('ok'):
                self._cargar_venta_traida(r.get('entrega') or {})
            else:
                self.aviso_venta.ocultar()
        finally:
            QApplication.restoreOverrideCursor()
            # Lo escaneado durante la espera entra ahora, después de lo traído.
            self._descongelar()
        if not r.get('ok'):
            self._mostrar_aviso(r.get('rechazo') or f'La {nombre} no entregó la venta.', 'aviso', ms=6000)
            self._pintar_otras_cajas()

    def _cargar_venta_traida(self, origen, texto=None):
        """Pone en este carrito la venta que llegó, con su cajero, su descuento,
        su presupuesto y su fiado. Si algo entró al carrito mientras se
        esperaba, queda después de lo traído."""
        origen_caja = origen.get('traida_de') or {}
        nombre = origen_caja.get('pc_nombre') or _vivo.nombre_de_caja(origen)
        items, faltan = _vivo.adaptar_items(_vivo.leer_items(origen.get('items_json')),
                                            self._buscar_producto_local, convertir=True)
        cajero = str(origen.get('cajero') or '').strip() or None
        notas = []

        self.cart = items + list(self.cart)
        self._venta_epoch = str(origen.get('epoch') or '') or _vivo.nuevo_epoch()
        self._venta_epoch_cerrada = None
        self._cart_cajero = cajero
        self._cart_cajero_fijo = cajero
        self._venta_traida_de = {'pc_id': str(origen_caja.get('pc_id') or ''), 'pc_nombre': nombre}
        desc = origen.get('descuento')
        self.descuento_manual = dict(desc) if isinstance(desc, dict) and desc.get('nombre') else None
        self._pending_presupuesto_id = self._presupuesto_local(origen.get('presupuesto'))

        fiado = origen.get('fiado') or {}
        if fiado:
            cliente = self._cliente_fiado_local(fiado)
            if cliente:
                self._fiado_cliente = cliente
                self._set_fiado_mode(True)
            else:
                if self._fiado_mode:
                    self._set_fiado_mode(False)
                notas.append(f"{fiado.get('nombre') or 'El cliente del fiado'} no está en esta caja: "
                             f"elegilo de nuevo con el botón Fiado.")
        elif self._fiado_mode:
            # Esta caja estaba en Modo Fiado y la venta que llega no: se cargaría
            # a la cuenta equivocada.
            self._set_fiado_mode(False)

        self.update_cart_display()
        if faltan:
            notas.append('Esta caja no tiene en su catálogo estos productos; van como Varios '
                         '(sin descontar stock): ' + ', '.join(faltan))
        if texto is None:
            texto = f'Trajiste la venta de la {nombre}.'
            if cajero:
                texto += f' Se cobra a nombre de {cajero}.'
        self._mostrar_aviso(texto, 'ok')

        problemas = [(p['nombre'] or 'Item', p['texto']) for p in self._recalcular_conjuntos_del_carrito()
                     if p['motivo'] == 'sin_stock']
        if problemas:
            notas.append('El stock de estos productos por fracción ya no alcanza: '
                         + '; '.join(f'{n} ({e})' for n, e in problemas))
        if notas:
            QMessageBox.warning(self, 'Venta traída', '\n\n'.join(notas))

    def _al_pedir_la_venta(self, sol):
        """Otra caja pide la venta de esta. Se entrega en una transacción con el
        carrito de este momento (lo último escaneado incluido). Lo que se
        escanee después arranca un carrito nuevo: no se pierde."""
        cc = self.carrito_compartido
        destino = str((sol.get('de') or {}).get('pc_nombre') or '').strip() or 'otra caja'
        mi_nombre = self._nombre_caja()
        if not self.cart or sol.get('epoch') != self._venta_epoch:
            cc.rechazar(sol, f'Esa venta ya no está abierta en la {mi_nombre}.')
            return
        if self._cobrando_vivo or getattr(self, '_reservando_cobro', False) or self._congelado:
            cc.rechazar(sol, f'La están cobrando en la {mi_nombre}.')
            return
        self._congelar()
        try:
            epoch, estado = self._estado_carrito_vivo()
            entregados = len(self.cart)
            r = cc.entregar(sol, epoch, estado)
            if r.get('ok'):
                # Lo que se agregó mientras la nube contestaba (un diálogo que
                # se cerró en ese momento) queda: arranca una venta nueva.
                resto = list(self.cart[entregados:])
                self._venta_epoch = None
                self._venta_epoch_cerrada = None
                self.cart = []
                self.descuento_manual = None
                self._pending_presupuesto_id = None
                if self._fiado_mode:
                    self._set_fiado_mode(False)
                self.update_cart_display()
                self._mostrar_aviso(f'La venta pasó a la {destino}.')
                if resto:
                    self.cart = resto
                    self.update_cart_display()
            else:
                logger.info(f"Carritos vivos: no se entregó la venta ({r.get('motivo')})")
                if r.get('motivo') == 'destino_ocupado':
                    cc.rechazar(sol, f'La {destino} tiene otra venta abierta: cobrala o dejala '
                                     f'pendiente y pedila de nuevo.')
                elif r.get('motivo') == 'no_esta':
                    cc.rechazar(sol, f'Esa venta ya no está abierta en la {mi_nombre}.')
        finally:
            self._descongelar()

    def _adoptar_venta(self, doc):
        """Una venta que otra caja entregó a esta y no se cargó (llegó después
        de dejar de esperar, o con el POS cerrado). Con el carrito vacío entra
        al carrito; si no, queda en PENDIENTES con su cajero. Nunca se pierde."""
        if not _vivo.tiene_venta(doc) or doc.get('epoch') == self._venta_epoch:
            return
        nombre = (doc.get('traida_de') or {}).get('pc_nombre') or 'otra caja'
        if not self.cart and not self._congelado:
            self._cargar_venta_traida(doc, texto=f'Llegó la venta de la {nombre}.')
            return
        items, faltan = _vivo.adaptar_items(_vivo.leer_items(doc.get('items_json')),
                                            self._buscar_producto_local, convertir=True)
        cajero = str(doc.get('cajero') or '').strip() or self._current_turno_nombre()
        try:
            self.pending_model.create(items=items, cajero_nombre=cajero,
                                      user_id=self.current_user.get('id'), pc_id=self.pc_id,
                                      cajero_original=cajero)
        except Exception:
            logger.exception('Carritos vivos: no se pudo dejar en pendientes la venta que llegó')
            return
        # Se vacía la llegada y se publica el carrito propio, en ese orden.
        self.carrito_compartido.soltar(doc.get('epoch'))
        self.carrito_compartido.publicar_ya()
        self._refresh_pending_panel()
        self._mostrar_aviso(f'Llegó la venta de la {nombre}: quedó en Pendientes.', 'ok', ms=6000)

    def _reservar_cobro_vivo(self):
        """Antes de cobrar: marca la venta como "cobrando". Mientras tanto esta
        caja no la entrega (la otra recibe "la están cobrando"). No espera a
        la nube: nadie más puede mover la venta, así que sin internet se cobra
        igual y sin demora."""
        if self._congelado:
            return False
        if self.carrito_compartido.conectado and self.cart:
            self._cobrando_vivo = True
            self.carrito_compartido.publicar_ya()
        return True

    def _soltar_cobro_vivo(self):
        if self._cobrando_vivo:
            self._cobrando_vivo = False
            self.carrito_compartido.cambio()

    # ════════════════════════════════════════════════════════════════════
    # ── MODO FIADO (cuenta corriente) ───────────────────────────────────
    # ════════════════════════════════════════════════════════════════════
    def _build_fiado_banner(self):
        """Banda violeta arriba del carrito que avisa que está en Modo Fiado."""
        from pos_system.ui.theme import COLORS as _T
        from pos_system.ui.fiado_dialogs import FIADO, FIADO_SOFT, FIADO_BORDER

        banner = QFrame()
        banner.setObjectName('fiadoBanner')
        banner.setStyleSheet(
            f"QFrame#fiadoBanner {{ background:{FIADO_SOFT};"
            f" border-bottom:2px solid {FIADO}; }}"
        )
        h = QHBoxLayout(banner)
        h.setContentsMargins(14, 9, 12, 9)
        h.setSpacing(10)

        chip = QLabel('MODO FIADO')
        chip.setStyleSheet(
            f"background:{FIADO}; color:white; border-radius:4px; padding:3px 9px;"
            f" font-size:10px; font-weight:800; letter-spacing:0.8px;"
        )
        h.addWidget(chip)

        col = QVBoxLayout(); col.setSpacing(0); col.setContentsMargins(0, 0, 0, 0)
        self._fiado_cliente_lbl = QLabel('Sin cliente')
        self._fiado_cliente_lbl.setStyleSheet(
            f"color:{FIADO}; font-size:14px; font-weight:800;"
            f" background:transparent; border:none;"
        )
        col.addWidget(self._fiado_cliente_lbl)
        self._fiado_deuda_lbl = QLabel('')
        self._fiado_deuda_lbl.setStyleSheet(
            f"color:{_T['text_muted']}; font-size:11px;"
            f" background:transparent; border:none;"
        )
        col.addWidget(self._fiado_deuda_lbl)
        h.addLayout(col, 1)

        cambiar = QPushButton('Cambiar cliente')
        cambiar.setMinimumHeight(32)
        cambiar.setCursor(Qt.PointingHandCursor)
        cambiar.setStyleSheet(
            f"QPushButton {{ background:white; color:{FIADO};"
            f" border:1px solid {FIADO_BORDER}; border-radius:6px; padding:0 14px;"
            f" font-size:11px; font-weight:700; }}"
            f"QPushButton:hover {{ background:{FIADO_SOFT}; border-color:{FIADO}; }}"
        )
        cambiar.clicked.connect(self._pick_fiado_cliente)
        h.addWidget(cambiar)

        salir = QPushButton('Salir del modo')
        salir.setMinimumHeight(32)
        salir.setCursor(Qt.PointingHandCursor)
        salir.setStyleSheet(
            f"QPushButton {{ background:transparent; color:{FIADO};"
            f" border:none; padding:0 8px; font-size:11px; font-weight:700;"
            f" text-decoration:underline; }}"
        )
        salir.clicked.connect(lambda: self._set_fiado_mode(False))
        h.addWidget(salir)

        banner.setVisible(False)
        self._fiado_banner = banner
        # Estilo inicial del botón del header (apagado)
        QTimer.singleShot(0, self._apply_fiado_styles)
        return banner

    def _toggle_fiado_mode(self):
        """Handler del botón del header. Al encender, pide el cliente primero."""
        quiere_activar = not self._fiado_mode
        if quiere_activar:
            if not self._pick_fiado_cliente():
                self._fiado_btn.setChecked(False)
                return
            self._set_fiado_mode(True)
        else:
            self._set_fiado_mode(False)

    def _set_fiado_mode(self, activo: bool):
        self._fiado_mode = bool(activo)
        if not self._fiado_mode:
            self._fiado_cliente = None
        self._fiado_btn.setChecked(self._fiado_mode)
        self._fiado_banner.setVisible(self._fiado_mode)
        self._apply_fiado_styles()

    def _apply_fiado_styles(self):
        """Repinta carrito, botón de cobro y chip del header según el modo."""
        from pos_system.ui.theme import COLORS as _T
        from pos_system.ui.fiado_dialogs import (FIADO, FIADO_HOVER, FIADO_SOFT,
                                                 FIADO_BORDER, fmt_money)

        if self._fiado_mode:
            self._fiado_btn.setText('Fiado ON')
            self._fiado_btn.setStyleSheet(
                f"QPushButton {{ background:{FIADO}; color:white; border:none;"
                f" border-radius:6px; padding:0 14px; font-weight:800; }}"
                f"QPushButton:hover {{ background:{FIADO_HOVER}; }}"
            )
            self._cart_panel.setStyleSheet(
                f"QFrame#cartPanel {{ background:{_T['surface']}; border:2px solid {FIADO};"
                f" border-radius:8px; }}"
            )
            cli = self._fiado_cliente or {}
            self._fiado_cliente_lbl.setText(str(cli.get('nombre') or 'Sin cliente'))
            deuda = float(cli.get('deuda') or 0)
            favor = float(cli.get('saldo_favor') or 0)
            if deuda > 0:
                detalle = f"Ya debe ${fmt_money(deuda)} · lo del carrito se suma a su cuenta"
            elif favor > 0:
                detalle = f"Tiene ${fmt_money(favor)} a favor · lo del carrito se suma a su cuenta"
            else:
                detalle = 'Sin deuda previa · lo del carrito se suma a su cuenta'
            self._fiado_deuda_lbl.setText(detalle)

            self._cobrar_btn.setText('Cargar\nal fiado')
            self._cobrar_btn.setStyleSheet(
                f"QPushButton {{ background:{FIADO}; color:white; border:none;"
                f" border-radius:8px; padding:6px 24px; font-weight:700; }}"
                f"QPushButton:hover {{ background:{FIADO_HOVER}; }}"
                f"QPushButton:disabled {{ background:#c9c2b3; color:white; }}"
            )
        else:
            self._fiado_btn.setText('Fiado')
            self._fiado_btn.setStyleSheet(
                f"QPushButton {{ background:{FIADO_SOFT}; color:{FIADO};"
                f" border:1px solid {FIADO_BORDER}; border-radius:6px; padding:0 14px;"
                f" font-weight:700; }}"
                f"QPushButton:hover {{ background:#e9dcf7; border-color:{FIADO}; }}"
            )
            self._cart_panel.setStyleSheet(
                f"QFrame#cartPanel {{ background:{_T['surface']}; border:1px solid {_T['border']};"
                f" border-radius:8px; }}"
            )
            self._cobrar_btn.setText('Cobrar\nF2')
            self._cobrar_btn.setStyleSheet(self._cobrar_btn_css_normal)

    def _leer_fiado_cliente(self, cliente_id):
        """Relee un cliente de fiado con sus totales al día. None si ya no está.

        `get_clientes()` filtra los dados de baja, así que un cliente borrado
        (acá, en otra PC o desde la web) devuelve None.
        """
        try:
            return next(
                (c for c in self.fiado_model.get_clientes()
                 if int(c.get('id') or 0) == int(cliente_id)),
                None
            )
        except Exception as e:
            logger.warning(f'Fiado: no se pudo releer el cliente {cliente_id}: {e}')
            return False   # False = no se pudo verificar (≠ borrado)

    def _refrescar_fiado_cliente(self):
        """Revalida el cliente del Modo Fiado contra la base.

        El carrito puede quedar abierto un buen rato: en el medio esa ficha
        pudo borrarse o cobrarse desde la pestaña Fiados, otra PC o la web.
        Sin esto el banner sigue mostrando un nombre y una deuda que ya no
        existen, y "Cargar al fiado" escribiría contra un cliente fantasma.
        """
        if not self._fiado_mode or not self._fiado_cliente:
            return
        cid = self._fiado_cliente.get('id')
        if not cid:
            return
        vigente = self._leer_fiado_cliente(cid)
        if vigente is False:
            return          # error de lectura: se deja lo que había
        if vigente is None:
            nombre = self._fiado_cliente.get('nombre') or 'El cliente'
            self._set_fiado_mode(False)
            try:
                from pos_system.ui.components import Toast
                Toast.warning(self, f'{nombre} ya no está en la lista de fiado — '
                                    f'se salió del Modo Fiado')
            except Exception:
                pass
            return
        self._fiado_cliente = vigente
        self._apply_fiado_styles()

    def _pick_fiado_cliente(self) -> bool:
        """Abre el buscador de clientes. True si quedó uno elegido."""
        from pos_system.ui.fiado_dialogs import FiadoClientePicker
        pc_id = ''
        try:
            mw = self.get_main_window()
            pc_id = getattr(mw, 'pc_id', '') if mw else ''
        except Exception:
            pass
        dlg = FiadoClientePicker(self, db=self.db, pc_id=pc_id)
        dlg.setAttribute(Qt.WA_DeleteOnClose)
        acepto = dlg.exec_() == QDialog.Accepted
        cliente = dlg.cliente if acepto else None
        if not cliente:
            return False
        # Releer con los totales frescos (deuda / saldo a favor) para el banner.
        try:
            completo = next(
                (c for c in self.fiado_model.get_clientes()
                 if int(c.get('id') or 0) == int(cliente.get('id') or 0)),
                None
            )
            cliente = completo or cliente
        except Exception:
            pass
        self._fiado_cliente = cliente
        if self._fiado_mode:
            self._apply_fiado_styles()
        return True

    def _cargar_al_fiado(self):
        """Anota el carrito en la cuenta del cliente.

        Descuenta stock (la mercadería sale del local hoy) pero no toca la caja:
        la plata entra recién cuando el cliente viene a pagar.
        """
        from pos_system.ui.fiado_dialogs import (fmt_money, sincronizar_cliente,
                                                 sincronizar_items)
        if not self.cart:
            QMessageBox.warning(self, 'Carrito vacío',
                                'Agregá productos antes de cargarlos al fiado.')
            return
        if any(it.get('is_varios_2') for it in self.cart):
            QMessageBox.warning(
                self, 'Items Varios 2',
                'Los items "Varios 2" son sólo para facturar a AFIP.\n'
                'No se pueden cargar a una cuenta de fiado.'
            )
            return
        if not self._fiado_cliente:
            if not self._pick_fiado_cliente():
                return

        # Última verificación antes de escribir: si la ficha se borró mientras
        # se armaba el carrito, los productos quedarían colgados de un cliente
        # que ya no aparece en ninguna lista.
        vigente = self._leer_fiado_cliente(self._fiado_cliente.get('id'))
        if vigente is None:
            nombre = self._fiado_cliente.get('nombre') or 'Ese cliente'
            self._set_fiado_mode(False)
            QMessageBox.warning(
                self, 'Cliente eliminado',
                f'{nombre} ya no está en la lista de fiado.\n\n'
                f'El carrito quedó intacto: volvé a activar el Modo Fiado y '
                f'elegí a quién cargárselo.'
            )
            return
        if vigente:
            self._fiado_cliente = vigente

        cliente = self._fiado_cliente
        total = sum(float(it.get('subtotal') or 0) for it in self.cart)
        resp = QMessageBox.question(
            self, 'Cargar al fiado',
            f"¿Anotar {len(self.cart)} producto(s) por ${fmt_money(total)} "
            f"a nombre de {cliente.get('nombre')}?\n\n"
            f"Se descuenta el stock (la mercadería se la lleva ahora), pero no "
            f"entra plata a la caja: eso pasa cuando venga a pagar.",
            QMessageBox.Yes | QMessageBox.No, QMessageBox.Yes
        )
        if resp != QMessageBox.Yes:
            return

        pc_id = ''
        try:
            mw = self.get_main_window()
            pc_id = getattr(mw, 'pc_id', '') if mw else ''
        except Exception:
            pass

        # ── Stock primero ──
        # La mercadería sale del local hoy, así que el stock tiene que bajar
        # ahora. Cada línea queda marcada para que el cobro posterior no la
        # descuente de nuevo.
        try:
            self.sale_model.descontar_stock_items(
                self.cart, usuario=self._cajero_de_la_venta()
            )
        except Exception as e:
            logger.exception('Fiado: error descontando stock al cargar el carrito')
            QMessageBox.critical(self, 'Error',
                                 f'No se pudo descontar el stock:\n{e}\n\n'
                                 f'El carrito quedó intacto.')
            return
        for it in self.cart:
            it['stock_descontado'] = True

        try:
            # El cliente puede haberse creado offline: si todavía no tiene
            # firebase_id, intentamos subirlo ahora para que los items queden
            # colgados de su doc y no de un id local.
            if not str(cliente.get('firebase_id') or '').strip():
                sincronizar_cliente(self.fiado_model, cliente)
            ids = self.fiado_model.cargar_items(
                cliente=cliente,
                items=self.cart,
                entrega_id=nuevo_entrega_id(),
                cajero=self._cajero_de_la_venta(),
                pc_id=pc_id,
                origen='pos',
            )
        except Exception as e:
            logger.exception('Error cargando el carrito al fiado')
            # El stock ya bajó pero la deuda no quedó anotada: sin esto la
            # mercadería desaparecería del inventario sin dejar rastro.
            try:
                self.sale_model.reponer_stock_items(
                    self.cart, usuario=self._cajero_de_la_venta()
                )
                for it in self.cart:
                    it.pop('stock_descontado', None)
            except Exception:
                logger.exception('Fiado: no se pudo devolver el stock tras el error')
            QMessageBox.critical(self, 'Error',
                                 f'No se pudo cargar al fiado:\n{e}')
            return

        # Sync a Firebase en background: la carga local ya quedó firme.
        import threading as _th
        _th.Thread(
            target=sincronizar_items, args=(self.fiado_model, ids), daemon=True
        ).start()

        self.cart = []
        self.descuento_manual = None
        self.update_cart_display()
        try:
            self.reset_category_filter()
        except Exception:
            pass
        self._set_fiado_mode(False)

        try:
            from pos_system.ui.components import Toast
            Toast.success(self, f"Cargado al fiado de {cliente.get('nombre')} "
                                f"— ${fmt_money(total)}")
        except Exception:
            QMessageBox.information(
                self, 'Fiado',
                f"Se anotaron ${fmt_money(total)} a la cuenta de {cliente.get('nombre')}."
            )

        # Refrescar la pestaña Fiados + el resto de las vistas: el stock que
        # acaba de bajar tiene que verse en el catálogo y en el inventario.
        self._invalidate_catalog_cache()
        try:
            mw = self.get_main_window()
            if mw and getattr(mw, 'fiados_view', None) is not None:
                mw.fiados_view.refresh_requested.emit()
            if mw:
                mw.refresh_all_views()
        except Exception:
            pass

    # ── Atajos del panel lateral ──
    def _open_promos_dialog(self):
        """Abre PromosQuickDialog: lista de promos activas. Click → carga el producto al carrito."""
        try:
            dlg = PromosQuickDialog(self, firebase_promos=self._firebase_promos)
            dlg.product_chosen.connect(self._on_promo_product_chosen)
            dlg.exec_()
        except Exception as e:
            QMessageBox.information(self, 'Promociones', f'No disponible: {e}')

    def _on_promo_product_chosen(self, product_id, qty):
        """Recibe el producto elegido del PromosQuickDialog y lo agrega N veces
        (la cantidad mínima requerida para que aplique la promo).

        Productos Conjunto / mp_* abren un diálogo modal con su propia cantidad
        adentro: si llamamos `add_to_cart` N veces el diálogo se reabre cada vez
        que el cajero lo cierra. Para esos casos abrimos UNA sola vez."""
        try:
            prod = self.product_model.get_by_id(int(product_id))
            if not prod:
                return
            qty = max(1, int(qty))
            if int(prod.get('es_conjunto') or 0) == 1 or prod.get('is_mp'):
                self.add_to_cart(prod)
                return
            for _ in range(qty):
                self.add_to_cart(prod)
        except Exception:
            pass

    def _open_cliente_dialog(self):
        try:
            from pos_system.ui.cliente_perfil_dialog import ClientePerfilDialog
            ClientePerfilDialog(self).exec_()
        except Exception as e:
            QMessageBox.information(self, 'Cliente', f'No disponible: {e}')

    def _cambiar_cajero(self):
        try:
            mw = self.get_main_window()
            if mw and hasattr(mw, '_prompt_turno'):
                mw._prompt_turno()
        except Exception:
            pass

    def _trigger_sync(self):
        """Dispara sync con Firebase abriendo el dialog de progreso (estilo mockup)."""
        try:
            from pos_system.utils.firebase_sync import get_firebase_sync
            fb = get_firebase_sync()
            if not fb or not fb.enabled:
                QMessageBox.information(self, 'Sincronizar',
                    'Firebase no está activo. Verificá firebase_key.json.')
                return
            mw = self.get_main_window()
            if mw and hasattr(mw, 'cloud_btn'):
                # Usa el flujo nativo del MainWindow (descarga catálogo + ventas)
                mw._open_cloud_menu()
            else:
                QMessageBox.information(self, 'Sincronizar',
                    'Sincronización iniciada en background.')
        except Exception as e:
            QMessageBox.warning(self, 'Sincronizar', f'Error: {e}')

    def _goto_caja(self):
        try:
            mw = self.get_main_window()
            if mw and hasattr(mw, 'tabs') and hasattr(mw, 'cash_view') and mw.cash_view:
                idx = mw.tabs.indexOf(mw.cash_view)
                if idx >= 0:
                    mw.tabs.setCurrentIndex(idx)
        except Exception:
            pass


    def _open_search_dialog(self):
        """Abre el diálogo de búsqueda ampliada de productos."""
        initial_text = self.barcode_field.text().strip()
        if initial_text:
            self._add_to_search_history(initial_text)
        self._open_search_dialog_with_text(initial_text)

    def _open_search_dialog_with_text(self, text: str):
        """Abre Spotlight de búsqueda con texto inicial."""
        if hasattr(self, '_search_dialog') and self._search_dialog:
            try:
                self._search_dialog.search_input.setText(text or '')
                self._search_dialog.activateWindow()
                self._search_dialog.raise_()
                return
            except Exception:
                self._search_dialog = None
        dlg = SpotlightDialog(parent=self, db=self.db, initial_text=text or '')
        dlg.product_selected.connect(self._on_product_selected_from_dialog)
        dlg.variant_selected.connect(self._on_variant_selected_from_dialog)
        self._search_dialog = dlg
        dlg.exec_()
        self._search_dialog = None

    # ── Historial de búsquedas (expira en 4 min) ──
    def eventFilter(self, obj, event):
        from PyQt5.QtCore import QEvent
        if obj is getattr(self, 'barcode_field', None):
            # Mostrar SOLO al clickear sobre el campo de búsqueda
            if event.type() == QEvent.MouseButtonPress:
                self._show_history_popup()
            elif event.type() == QEvent.FocusOut:
                # Cerrar el popup al perder foco; delay corto para permitir click en un ítem
                QTimer.singleShot(120, self._hide_history_popup)
            elif event.type() == QEvent.KeyPress:
                if event.key() == Qt.Key_Escape:
                    self._hide_history_popup()
        elif obj is getattr(self, 'aviso_venta', None):
            # El aviso se cerró (toque o tiempo): se va también su margen.
            if event.type() == QEvent.Hide and obj.isHidden():
                self._aviso_box.setVisible(False)
        return super().eventFilter(obj, event)

    def _prune_search_history(self):
        import time
        cutoff = time.time() - 240  # 4 minutos
        self._search_history = [(t, ts) for (t, ts) in self._search_history if ts >= cutoff]

    def _add_to_search_history(self, text: str):
        import time
        text = (text or '').strip()
        if len(text) < 2:
            return
        self._prune_search_history()
        lower = text.lower()
        self._search_history = [(t, ts) for (t, ts) in self._search_history if t.lower() != lower]
        self._search_history.insert(0, (text, time.time()))
        self._search_history = self._search_history[:6]

    def _show_history_popup(self):
        self._prune_search_history()
        if not self._search_history or self.barcode_field.text().strip():
            return
        if self._history_popup is None:
            self._history_popup = QListWidget(self)
            self._history_popup.setFocusPolicy(Qt.NoFocus)
            self._history_popup.setFrameShape(QFrame.NoFrame)
            self._history_popup.setStyleSheet('''
                QListWidget {
                    background: white;
                    border: 1.5px solid #dcd6c8;
                    border-radius: 6px;
                    padding: 4px;
                    font-size: 12px;
                    outline: none;
                }
                QListWidget::item { padding: 6px 10px; border-radius: 4px; color: #5a5448; }
                QListWidget::item:hover { background: #fbeee5; color: #a3441a; }
                QListWidget::item:selected { background: #e0e7ff; color: #3730a3; }
            ''')
            self._history_popup.itemClicked.connect(self._on_history_item_clicked)
        self._history_popup.clear()
        for term, _ts in self._search_history:
            item = QListWidgetItem(f'Recientes:  {term}')
            item.setData(Qt.UserRole, term)
            self._history_popup.addItem(item)
        top_left = self.barcode_field.mapTo(self, self.barcode_field.rect().bottomLeft())
        w = max(220, self.barcode_field.width())
        h = min(30 * len(self._search_history) + 16, 220)
        self._history_popup.setGeometry(top_left.x(), top_left.y() + 2, w, h)
        self._history_popup.raise_()
        self._history_popup.show()

    def _hide_history_popup(self):
        if self._history_popup and self._history_popup.isVisible():
            self._history_popup.hide()

    def _on_history_item_clicked(self, item):
        term = item.data(Qt.UserRole)
        self._hide_history_popup()
        if not term:
            return
        self._add_to_search_history(term)
        self._open_search_dialog_with_text(term)

    def _on_variant_selected_from_dialog(self, product: dict, accion: dict):
        """Atajo del globo de stock del buscador: el cajero clickeó una variante
        concreta, así que se abre el diálogo de siempre pero ya parado en ella —
        sólo queda poner la cantidad. El camino largo (elegir el producto y
        después la variante) sigue funcionando igual.
        """
        if hasattr(self, '_search_dialog') and self._search_dialog:
            try:
                self._search_dialog.close()
            except Exception:
                pass

        tipo = (accion or {}).get('tipo')
        if tipo == 'conjunto':
            self._add_conjunto_to_cart(product, preselect_color=accion.get('color'))
            return
        if tipo == 'mp':
            mp_doc = product.get('mp_doc') or {}
            if mp_doc:
                self._open_mp_variant_dialog(mp_doc, preseleccion=accion)
            return
        # Acción desconocida: no dejar al cajero sin nada, abrir el flujo normal.
        self._on_product_selected_from_dialog(product)

    def _on_product_selected_from_dialog(self, product: dict):
        """Agrega al carrito el producto seleccionado desde el diálogo ampliado.

        Productos Madre (mp_*) van por el flujo del diálogo táctil de variantes:
          - Si es 'madre' (producto madre): abre el diálogo con todas sus hojas.
          - Si es 'hoja' (variante específica): abre el diálogo del madre — el
            cajero puede confirmar esa hoja directo o navegar a otras.
        Si no es mp_*, flujo clásico add_to_cart.
        """
        # Capturar el texto que el cajero tipeó (lo usamos para preseleccionar
        # variedad si matchea el código de una variante de un producto conjunto).
        spotlight_text = ''
        if hasattr(self, '_search_dialog') and self._search_dialog:
            try:
                spotlight_text = (self._search_dialog.search_input.text() or '').strip()
            except Exception:
                spotlight_text = ''
        # Cerrar el diálogo de búsqueda primero para que no quede tapando el modal
        if hasattr(self, '_search_dialog') and self._search_dialog:
            try:
                if hasattr(self._search_dialog, 'update_cart_display'):
                    self._search_dialog.update_cart_display(list(self.cart))
            except Exception:
                pass
            self._search_dialog.close()

        if product.get('is_mp'):
            mp_kind = product.get('mp_kind')
            mp_doc  = product.get('mp_doc') or {}
            if mp_kind == 'madre':
                self._open_mp_variant_dialog(mp_doc)
            elif mp_kind == 'hoja':
                madre = product.get('mp_madre') or self._mp_products.get_by_id(mp_doc.get('product_id'))
                if madre:
                    self._open_mp_variant_dialog(madre)
            return

        # Producto conjunto cuyo texto de búsqueda matchea un código de variedad:
        # abrir directo el ConjuntoDialog con esa variante preseleccionada.
        if int(product.get('es_conjunto') or 0) == 1 and spotlight_text:
            preselect = None
            try:
                for c in _conj_parse_colores(product.get('conjunto_colores')):
                    if str(c.get('codigo') or '').strip() == spotlight_text:
                        preselect = c.get('color') or ''
                        break
            except Exception:
                preselect = None
            if preselect:
                self._add_conjunto_to_cart(product, preselect_color=preselect)
                return

        self.add_to_cart(product)

    def _products_table_key_press(self, event):
        """Enter agrega al carrito; chars imprimibles se redirigen al campo de búsqueda."""
        if event.key() in (Qt.Key_Return, Qt.Key_Enter):
            self.add_to_cart_from_table()
        elif event.text() and not event.modifiers():
            # Cualquier char imprimible (incluyendo dígitos del escáner) va al barcode_field
            self.barcode_field.setFocus()
            self.barcode_field.setText(self.barcode_field.text() + event.text())
            self.barcode_field.setCursorPosition(len(self.barcode_field.text()))
        else:
            QTableWidget.keyPressEvent(self.products_table, event)

    def _on_barcode_scanned(self, code: str):
        """Escáner automático: SOLO agrega si hay match EXACTO por barcode/firebase_id.

        Orden de búsqueda:
          1) Productos Madre (mp_*) — primero por código de presentación, después
             por código del producto madre. Si hay match, agregamos directo o
             abrimos el diálogo de variantes.
          2) Catálogo plano clásico (products.barcode / firebase_id).
          3) Si no, abrimos el Spotlight con el texto.
        """
        self.barcode_field.clear()
        self._hide_suggestions()

        # 1) Productos Madre (mp_*)
        if self._handle_mp_barcode(code):
            return

        # 2) Catálogo plano: barcode o código interno (exacto)
        product = self.product_model.get_by_barcode(code)
        if not product:
            rows = self.db.execute_query(
                "SELECT * FROM products WHERE UPPER(firebase_id) = UPPER(?) LIMIT 1",
                (code,)
            )
            product = rows[0] if rows else None

        if product:
            # Match exacto por código → agregar de una
            self.add_to_cart(product)
            self.sync_indicator.setText(f'Agregado: {product["name"]}')
            self.sync_indicator.setVisible(True)
            QTimer.singleShot(2000, lambda: self.sync_indicator.setVisible(False))
            return

        # 3) Código de variedad dentro de un producto conjunto
        match = self._find_conjunto_color_by_codigo(code)
        if match:
            prod_conj, color_name = match
            self._add_conjunto_to_cart(prod_conj, preselect_color=color_name)
            return

        # 4) No hay match exacto: abrir Spotlight con el texto, sin agregar
        self._add_to_search_history(code)
        self._open_search_dialog_with_text(code)

    def _find_conjunto_color_by_codigo(self, code: str):
        """Busca un producto conjunto cuya `conjunto_colores` tenga una variedad
        con `codigo` == `code`. Devuelve (product_dict, color_name) o None.

        Filtra primero por LIKE en SQL para no parsear todo el catálogo, y
        después confirma parseando el JSON (evita falsos positivos del LIKE).
        """
        if not code:
            return None
        code = code.strip()
        if not code:
            return None
        try:
            rows = self.db.execute_query(
                "SELECT * FROM products "
                "WHERE es_conjunto = 1 AND conjunto_colores IS NOT NULL "
                "AND conjunto_colores LIKE ?",
                (f'%{code}%',)
            ) or []
        except Exception as e:
            logger.warning(f'find_conjunto_color_by_codigo: {e}')
            return None
        for row in rows:
            try:
                colores = _conj_parse_colores(row.get('conjunto_colores'))
            except Exception:
                continue
            for c in colores:
                if str(c.get('codigo') or '').strip() == code:
                    return dict(row), c.get('color') or ''
        return None

    # ── Productos Madre (mp_*) ──────────────────────────────────────────────
    def _handle_mp_barcode(self, code: str) -> bool:
        """Si el código matchea con una presentación o un producto madre, dispara
        el flujo correspondiente y devuelve True. Si no, devuelve False para que
        siga el flujo del catálogo plano.
        """
        if not code:
            return False
        # 1.a) Match en una presentación específica → agrega directo al ticket
        match = self._mp_nodes.find_by_codigo(code)
        if match:
            nodo, pres = match
            producto = self._mp_products.get_by_id(nodo.get('product_id'))
            if producto:
                self._add_mp_lineas_to_cart(self._linea_directa(producto, nodo, pres))
                lbl = nodo.get('nombre') or '—'
                if pres and (pres.get('label') or pres.get('tipo')):
                    lbl += f" · {pres.get('label') or pres.get('tipo')}"
                self.sync_indicator.setText(f'Agregado: {lbl}')
                self.sync_indicator.setVisible(True)
                QTimer.singleShot(2000, lambda: self.sync_indicator.setVisible(False))
                return True
        # 1.b) Match con el código del producto madre → abre el diálogo de variantes
        producto = self._mp_products.get_by_codigo(code)
        if producto:
            self._open_mp_variant_dialog(producto)
            return True
        return False

    def _open_mp_variant_dialog(self, producto: dict, preseleccion: dict = None):
        """Abre el diálogo táctil con las hojas vendibles del producto madre.

        `preseleccion`: {'node_id', 'presentation_id'} para abrirlo ya parado en
        una variante concreta (atajo del globo de stock del buscador).
        """
        product_id = producto.get('id')
        hojas = self._mp_nodes.get_hojas_by_product(product_id)
        if not hojas:
            QMessageBox.information(
                self, 'Sin variantes vendibles',
                f'"{producto.get("nombre")}" no tiene hojas vendibles cargadas.'
            )
            return
        descuentos = self._mp_discounts.get_by_product(product_id)
        try:
            dlg = MPVariantDialog(producto, hojas, descuentos, parent=self,
                                  preseleccion=preseleccion)
        except Exception as e:
            logger.error(f"MPVariantDialog: {e}")
            QMessageBox.critical(self, 'Error', f'No se pudo abrir el diálogo de variantes:\n{e}')
            return
        if dlg.exec_() != QDialog.Accepted or not dlg.result_data:
            return
        lineas = dlg.result_data.get('lineas') or []
        if lineas:
            self._add_mp_lineas_to_cart(lineas)
            self.sync_indicator.setText(f'Agregadas {len(lineas)} línea(s) al ticket')
            self.sync_indicator.setVisible(True)
            QTimer.singleShot(2000, lambda: self.sync_indicator.setVisible(False))

    def _linea_directa(self, producto: dict, nodo: dict, presentacion: dict) -> list:
        """Construye una sola línea como si viniera del MPVariantDialog (qty=1).
        Útil cuando se escanea directamente el código de barras de una presentación.
        """
        from pos_system.models.mother_product import (
            descuento_efectivo, aplicar_descuento, precio_efectivo_presentacion,
            node_precio_venta,
        )
        product_id = producto.get('id')
        descuentos = self._mp_discounts.get_by_product(product_id)
        todos_los_nodos = self._mp_nodes.get_by_product(product_id)
        precio_base = (precio_efectivo_presentacion(nodo, presentacion)
                        if presentacion else node_precio_venta(nodo))
        desc = descuento_efectivo(producto, nodo, presentacion, todos_los_nodos, descuentos, 1)
        precio_final, _, etiqueta = aplicar_descuento(precio_base, desc, 1)
        return [{
            'product_id':         product_id,
            'product_name':       producto.get('nombre'),
            'node_id':            nodo.get('id'),
            'node_name':          nodo.get('nombre'),
            'presentation_id':    (presentacion or {}).get('id'),
            'presentation_label': (presentacion or {}).get('label') if presentacion else None,
            'qty':                1,
            'precio_unit_base':   precio_base,
            'precio_unit_final':  precio_final,
            'descuento_etiqueta': etiqueta,
            'subtotal':           precio_final,
            'descuento_monto':    precio_base - precio_final,
            'codigo_barras':      ((presentacion or {}).get('codigo_barras')
                                    if presentacion else producto.get('codigo_barras')),
        }]

    def _add_mp_lineas_to_cart(self, lineas: list):
        """Agrega cada línea devuelta por el diálogo (o construida ad-hoc) al cart.

        Cada item tiene flag `is_mp=True` y los IDs necesarios para que la Fase 4
        descuente stock de mp_nodes/mp_discounts y registre mp_stock_movements al
        cobrar la venta.
        """
        if self._encolar_si_congelado('mp', lineas):
            return
        if any(it.get('is_varios_2') for it in self.cart):
            QMessageBox.warning(
                self, 'Carrito en modo Varios 2',
                'El carrito tiene items "Varios 2" (solo factura AFIP).\n'
                'No se pueden mezclar con productos normales.\n\n'
                'Cobrá los Varios 2 primero o limpiá el carrito.'
            )
            return
        for r in lineas:
            qty = float(r.get('qty') or 0)
            if qty <= 0:
                continue
            unit = float(r.get('precio_unit_final') or 0)
            base = float(r.get('precio_unit_base') or unit)
            descuento_amt = max(0.0, base - unit) * qty
            etiqueta_pres = r.get('presentation_label') or ''
            # Nombre completo = "Producto Madre + Variante" para que el cajero y
            # el ticket vean "Cartulina Escolar 50x70cm 180gr" en vez de sólo
            # "50x70cm 180gr". Si el nodo se llama igual que el madre (single-leaf),
            # no duplicamos.
            prod_name = (r.get('product_name') or '').strip()
            node_name = (r.get('node_name') or '').strip()
            if prod_name and node_name and prod_name.lower() != node_name.lower():
                nombre = f"{prod_name} {node_name}"
            else:
                nombre = node_name or prod_name or 'Producto'
            if etiqueta_pres:
                nombre = f"{nombre}  ·  {etiqueta_pres}"
            if r.get('descuento_etiqueta'):
                nombre = f"{nombre}  ({r['descuento_etiqueta']})"
            self.cart.append({
                # Campos legacy (sin product_id real porque mp_* no vive en `products`)
                'product_id':       None,
                'product_name':     nombre,
                'quantity':         qty,
                'unit_price':       unit,
                'original_price':   base,
                'discount_type':    'porcentaje' if r.get('descuento_etiqueta', '').endswith('%') else 'monto_fijo' if r.get('descuento_etiqueta', '').startswith('−$') else None,
                'discount_value':   0,
                'discount_amount':  descuento_amt,
                'promo_id':         None,
                'promo_label':      r.get('descuento_etiqueta') or '',
                'subtotal':         float(r.get('subtotal') or unit * qty),
                'max_stock':        9999,
                'category':         None,
                # Payload mp_* (consumido por Fase 4 al confirmar venta)
                'is_mp':              True,
                'mp_product_id':      r.get('product_id'),
                'mp_node_id':         r.get('node_id'),
                'mp_presentation_id': r.get('presentation_id'),
                'mp_codigo_barras':   r.get('codigo_barras'),
            })
        self.update_cart_display()

    def reload_mp_cache(self):
        """Hook llamado por MainWindow._on_mp_refresh_slot cuando hay cambios en mp_*.

        Invalida el catálogo en memoria así la próxima búsqueda incluye los
        cambios (productos madre nuevos, presentaciones modificadas, etc.).
        """
        try:
            self._invalidate_catalog_cache()
        except Exception:
            pass

    @staticmethod
    def _normalize(text: str) -> str:
        """Normaliza texto: mayúsculas y sin acentos para búsqueda tolerante."""
        import unicodedata
        text = text.upper()
        # Reemplazar caracteres acentuados comunes del español
        replacements = {
            'Á': 'A', 'É': 'E', 'Í': 'I', 'Ó': 'O', 'Ú': 'U',
            'Ü': 'U', 'Ñ': 'N',
        }
        for accented, plain in replacements.items():
            text = text.replace(accented, plain)
        return text

    @staticmethod
    def _norm_search(t: str) -> str:
        """Normaliza para búsqueda: sin tildes, minúsculas (igual que norm_text de SQLite)."""
        import unicodedata as _ud
        s = _ud.normalize('NFD', str(t or ''))
        return s.encode('ascii', 'ignore').decode('ascii').lower()

    # Campos sobre los que se busca (usan norm_text() para tolerar tildes/mayúsculas)
    _SEARCH_FIELDS = (
        "norm_text(name)", "norm_text(barcode)", "norm_text(firebase_id)",
        "norm_text(description)", "norm_text(category)", "norm_text(rubro)",
    )

    @classmethod
    def _build_fuzzy_query(cls, text: str, limit: int = 500, mode: str = 'and'):
        """
        Construye query de búsqueda multi‑palabra usando norm_text() en todos los campos.

        - mode='and': cada palabra debe aparecer en algún campo (precisa).
        - mode='or' : alguna palabra aparece en algún campo (fallback amplio).

        Busca en: name, barcode, firebase_id, description, category, rubro.
        Tolera tildes y mayúsculas en cualquier campo (no solo en name).
        """
        words = [w for w in cls._norm_search(text).split() if w]
        if not words:
            return None, ()
        word_clauses, params = [], []
        for w in words:
            pat = f'%{w}%'
            word_clauses.append('(' + ' OR '.join(f'{f} LIKE ?' for f in cls._SEARCH_FIELDS) + ')')
            params.extend([pat] * len(cls._SEARCH_FIELDS))
        joiner = ' OR ' if mode == 'or' else ' AND '
        where = joiner.join(word_clauses)
        query = (f"SELECT * FROM products WHERE {where} "
                 f"ORDER BY is_favorite DESC, name ASC LIMIT {limit}")
        return query, tuple(params)

    def _fuzzy_typo_search(self, text: str, limit: int = 60):
        """
        Fallback con tolerancia a typos: split del nombre/desc/categoría en palabras,
        y match si alguna palabra del producto tiene levenshtein ≤ 2 (≤1 para palabras de 3 chars)
        contra alguna palabra tipeada.

        Solo corre si AND/OR no devolvieron nada — escanea hasta 4000 productos en Python,
        suficiente para un POS de tienda. Se ordena por mejor distancia.
        """
        words = [w for w in self._norm_search(text).split() if len(w) >= 3]
        if not words:
            return []
        # Acotar el universo: traer productos donde algún campo tenga al menos los primeros
        # 3 chars de alguna palabra (tolera typos a partir del 4to char).
        like_clauses, params = [], []
        for w in words:
            prefix = w[:3]
            for f in self._SEARCH_FIELDS:
                like_clauses.append(f"{f} LIKE ?")
                params.append(f'%{prefix}%')
        where = ' OR '.join(like_clauses)
        try:
            candidates = self.db.execute_query(
                f"SELECT * FROM products WHERE {where} "
                f"ORDER BY is_favorite DESC, name ASC LIMIT 4000",
                tuple(params),
            )
        except Exception:
            return []

        # Matchear en Python por palabra usando levenshtein con la función SQLite
        # (la tenemos disponible en la conexión, pero acá usamos una local equivalente
        # para no abrir otra conexión por cada producto).
        def _lev(a: str, b: str) -> int:
            if a == b:
                return 0
            la, lb = len(a), len(b)
            if la == 0:
                return lb
            if lb == 0:
                return la
            if abs(la - lb) > 4:
                return abs(la - lb)
            prev = list(range(lb + 1))
            for i, ca in enumerate(a, 1):
                curr = [i]
                for j, cb in enumerate(b, 1):
                    curr.append(min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + (ca != cb)))
                prev = curr
            return prev[lb]

        scored = []
        for p in candidates:
            haystack = ' '.join(filter(None, [
                p.get('name'), p.get('description'), p.get('category'),
                p.get('rubro'), p.get('barcode'), p.get('firebase_id'),
            ]))
            tokens = self._norm_search(haystack).split()
            best = 999
            for w in words:
                max_dist = 2 if len(w) >= 4 else 1
                for tok in tokens:
                    # Si la palabra está contenida → distancia 0 (ya debería haber matcheado en AND/OR,
                    # pero lo dejamos por si el LIKE de SQLite difiere por edge case).
                    if w in tok:
                        best = 0
                        break
                    # Comparar la palabra completa con cada token, y también con substrings del token
                    # del mismo largo — para que "respueto" matchee "repuesto" dentro de "Repuesto Tinta".
                    if abs(len(tok) - len(w)) <= max_dist:
                        d = _lev(w, tok)
                        if d < best:
                            best = d
                if best == 0:
                    break
            if best <= 2:
                scored.append((best, p))
        scored.sort(key=lambda x: (x[0], 0 if x[1].get('is_favorite') else 1, x[1].get('name', '')))
        return [p for _, p in scored[:limit]]

    def _on_search_text_changed(self, text: str):
        """Tipeo manual — sin búsqueda en vivo.

        Para que tipear rápido no se sienta lento, no filtramos la grilla
        ni abrimos el diálogo en cada tecla. La búsqueda se ejecuta sólo
        al presionar Enter (abre el Spotlight con resultados al toque).
        Acá pre-cargamos el catálogo en memoria mientras el usuario tipea
        para que la apertura del diálogo sea instantánea.
        """
        self._hide_history_popup()
        if hasattr(self, '_search_debounce_timer'):
            self._search_debounce_timer.stop()
        if not hasattr(self, '_auto_open_timer'):
            self._auto_open_timer = QTimer(self)
            self._auto_open_timer.setSingleShot(True)
            self._auto_open_timer.timeout.connect(self._auto_open_search_dialog)
        self._auto_open_timer.stop()
        # Pre-cargar catálogo en background (idempotente)
        try:
            self._ensure_catalog_cache()
        except Exception:
            pass
        # Auto-abrir diálogo de búsqueda 700 ms después de que el usuario para de escribir
        if len(text.strip()) >= 2:
            self._auto_open_timer.start(700)

    def _ensure_catalog_cache(self):
        """Carga el catálogo completo en memoria (lazy). Se invalida con _invalidate_catalog_cache().

        Combina:
          1) Catálogo plano clásico (`products`).
          2) Productos Madre (mp_*) — el madre como entry buscable + cada hoja
             vendible con prefijo y atributos como haystack.
        Las entradas mp_* llevan flags `is_mp`, `mp_kind` ('madre'|'hoja'),
        `mp_doc` y `mp_madre`. Usan un `id` placeholder >0 para pasar el filtro
        del SpotlightDialog (`p.get('id', 0) > 0`).
        """
        if self._catalog_cache is not None:
            return
        try:
            products = self.db.execute_query(
                "SELECT * FROM products ORDER BY is_favorite DESC, name ASC"
            )
        except Exception:
            products = []
        cache = list(products)
        haystacks = []
        for p in products:
            parts = [
                p.get('name'), p.get('barcode'), p.get('firebase_id'),
                p.get('description'), p.get('category'), p.get('rubro'),
            ]
            # Productos conjunto: indexar también los nombres y códigos de las
            # variedades para que tipear el código de una variedad encuentre
            # al producto padre en el spotlight.
            if int(p.get('es_conjunto') or 0) == 1 and p.get('conjunto_colores'):
                try:
                    for c in _conj_parse_colores(p.get('conjunto_colores')):
                        col = (c.get('color') or '').strip()
                        if col:
                            parts.append(col)
                        cod = (c.get('codigo') or '').strip()
                        if cod:
                            parts.append(cod)
                except Exception:
                    pass
            haystacks.append(self._norm_search(' '.join(filter(None, parts))))

        # Entradas Productos Madre: van al final del cache para que aparezcan
        # después del catálogo plano cuando no hay filtro de texto.
        try:
            from pos_system.models.mother_product import MotherProduct, Node
            mp_mod = MotherProduct(self.db)
            node_mod = Node(self.db)
            madres = mp_mod.get_all() or []
        except Exception:
            madres = []
            node_mod = None

        # placeholder de ids: 9_000_000+ para no chocar con products.id reales
        mp_id_seq = 9_000_000
        for madre in madres:
            mp_id_seq += 1
            entry_m = {
                'id':            mp_id_seq,
                'name':          madre.get('nombre') or '—',
                'barcode':       madre.get('codigo_barras') or '',
                'firebase_id':   '',
                'description':   madre.get('descripcion') or '',
                'category':      madre.get('categoria') or '',
                'rubro':         madre.get('marca') or '',
                'price':         0,
                'stock':         None,
                'is_mp':         True,
                'mp_kind':       'madre',
                'mp_doc':        madre,
                'mp_hojas':      [],
            }
            cache.append(entry_m)
            haystacks.append(self._norm_search(' '.join(filter(None, [
                entry_m['name'], entry_m['barcode'], entry_m['description'],
                entry_m['category'], entry_m['rubro'],
            ]))))

            # Las HOJAS (variantes) NO se muestran en el buscador como filas separadas:
            # se ven cuando el cajero hace click en la madre y abre el MPVariantDialog.
            # Pero SÍ las indexamos en el haystack del madre para que la búsqueda
            # por nombre de variante / código de presentación / atributo encuentre
            # al madre correspondiente.
            if node_mod is None:
                continue
            try:
                hojas = node_mod.get_hojas_by_product(madre.get('id'))
            except Exception:
                hojas = []
            # Se guardan en la entrada del madre para que el buscador pueda
            # ordenar por stock y mostrar el detalle de variantes sin volver a
            # pegarle a SQLite en cada tecla.
            entry_m['mp_hojas'] = hojas or []
            extra_hay = []
            for h in hojas or []:
                pres_list = h.get('presentaciones') or []
                # nombre + sku_sufijo
                extra_hay.append(h.get('nombre') or '')
                if h.get('sku_sufijo'):
                    extra_hay.append(h['sku_sufijo'])
                # atributos
                for k, v in (h.get('atributos') or {}).items():
                    if isinstance(v, dict):
                        lab = v.get('label') or v.get('value') or ''
                    else:
                        lab = str(v or '')
                    if lab:
                        extra_hay.append(str(lab))
                # códigos de barras de presentaciones (escanear código de presentación
                # va por _on_barcode_scanned; acá es por si tipean el número en busqueda)
                for pp in pres_list:
                    if pp.get('codigo_barras'):
                        extra_hay.append(pp['codigo_barras'])
            if extra_hay:
                # Re-armar el haystack del madre concatenando lo del madre + lo de hojas
                haystacks[-1] = self._norm_search(' '.join(filter(None, [
                    haystacks[-1], *extra_hay,
                ])))

        self._catalog_cache = cache
        self._catalog_haystack = haystacks

    def _invalidate_catalog_cache(self):
        """Marca el cache como desactualizado para que se recargue en la próxima búsqueda."""
        self._catalog_cache = None
        self._catalog_haystack = None

    def _do_search_debounced(self):
        """Búsqueda en memoria estilo webapp/catálogo: AND de substrings sobre todos
        los campos concatenados, sin LIMIT y siempre global (ignora rubro seleccionado).

        Si AND no devuelve nada, intenta fallback fuzzy con tolerancia a typos.
        """
        text = self.barcode_field.text().strip()
        if len(text) < 1:
            self._hide_suggestions()
            if not self._selected_category and not self.favorites_btn.isChecked():
                self.products_table.clearSpans()
                self.products_table.setRowCount(0)
                self._all_products = []
            return
        self._ensure_catalog_cache()
        cache = self._catalog_cache or []
        haystacks = self._catalog_haystack or []
        words = [w for w in self._norm_search(text).split() if w]
        matches = []
        if words:
            # AND de substrings — idéntico a fuzzyMatch() de webapp/catalogo.js
            for i, hs in enumerate(haystacks):
                if all(w in hs for w in words):
                    matches.append(cache[i])
        # Fallback fuzzy (typos) solo si AND no encontró nada
        if not matches:
            try:
                matches = self._fuzzy_typo_search(text, limit=500)
            except Exception:
                matches = []
        self._all_products = matches
        self._populate_products_table(matches)

    def _auto_open_search_dialog(self):
        """Abre el diálogo de búsqueda ampliada si no está ya abierto."""
        text = self.barcode_field.text().strip()
        if len(text) < 2:
            return
        # Si el texto matchea exactamente el código de una variedad de producto
        # conjunto, abrir directamente el ConjuntoDialog con esa variante.
        match = self._find_conjunto_color_by_codigo(text)
        if match:
            prod_conj, color_name = match
            self._add_to_search_history(text)
            self.barcode_field.clear()
            self._add_conjunto_to_cart(prod_conj, preselect_color=color_name)
            return
        self._add_to_search_history(text)
        self._open_search_dialog_with_text(text)

    def _hide_suggestions(self):
        """Compatibilidad — ya no hay dropdown de sugerencias."""
        pass
        
    def _load_rubro_buttons(self):
        """Carga los rubros desde la BD y crea botones para cada uno."""
        # Limpiar botones anteriores
        while self._rubros_layout.count():
            item = self._rubros_layout.takeAt(0)
            if item.widget():
                item.widget().deleteLater()
        self._category_buttons = {}

        # Botón "Todos"
        btn_todos = QPushButton('Todos')
        btn_todos.setMinimumHeight(34)
        btn_todos.setCheckable(True)
        btn_todos.setChecked(True)
        btn_todos.setProperty('rubro_name', '')
        btn_todos.setProperty('rubro_id', -1)
        btn_todos.setStyleSheet(f'QPushButton{{{self._btn_on}}} QPushButton:hover{{background:#a3441a;}}')
        btn_todos.clicked.connect(lambda checked, b=btn_todos: self._on_rubro_btn_clicked(b))
        self._rubros_layout.addWidget(btn_todos)
        self._category_buttons[''] = btn_todos

        # Cargar rubros de la BD
        categories = self.db.get_all_categories()
        for cat in categories:
            self._add_rubro_button(cat['id'], cat['name'])

    def _add_rubro_button(self, cat_id: int, name: str):
        """Crea y agrega un botón de rubro al layout."""
        btn = QPushButton(name)
        btn.setMinimumHeight(34)
        btn.setCheckable(True)
        btn.setProperty('rubro_name', name)
        btn.setProperty('rubro_id', cat_id)
        btn.setStyleSheet(f'QPushButton{{{self._btn_off}}} QPushButton:hover{{background:#ece8df;}}')
        btn.clicked.connect(lambda checked, b=btn: self._on_rubro_btn_clicked(b))
        # Clic derecho para opciones de edición/borrado
        btn.setContextMenuPolicy(Qt.CustomContextMenu)
        btn.customContextMenuRequested.connect(lambda pos, b=btn: self._show_rubro_context_menu(b, pos))
        self._rubros_layout.addWidget(btn)
        self._category_buttons[name] = btn

    def _on_rubro_btn_clicked(self, clicked_btn: QPushButton):
        """Maneja la selección de un botón de rubro."""
        # Desactivar todos los botones de rubro
        for btn in self._category_buttons.values():
            btn.setChecked(False)
            btn.setStyleSheet(f'QPushButton{{{self._btn_off}}} QPushButton:hover{{background:#ece8df;}}')

        # Activar el clickeado
        clicked_btn.setChecked(True)
        clicked_btn.setStyleSheet(f'QPushButton{{{self._btn_on}}} QPushButton:hover{{background:#a3441a;}}')

        # Desactivar favoritos si estaban activos
        self.favorites_btn.setChecked(False)
        self.favorites_btn.setStyleSheet(self._fav_style_off)

        rubro = clicked_btn.property('rubro_name')
        self._selected_category = rubro if rubro else None
        self._selected_subcategory = None

        if self._selected_category:
            # Cargar subcategorías del rubro
            self._load_subcategory_buttons(self._selected_category)

            # Contar cuántas subcategorías distintas tiene
            subcats = self.db.execute_query(
                """SELECT COUNT(DISTINCT category) as n FROM products
                   WHERE UPPER(rubro) = ? AND category IS NOT NULL AND category != ''""",
                (self._selected_category.upper(),)
            )
            n_subcats = subcats[0]['n'] if subcats else 0

            if n_subcats == 0:
                # Sin subcategorías → cargar todos los productos directamente (pocos items)
                products = self.db.execute_query(
                    "SELECT * FROM products WHERE UPPER(rubro) = ? ORDER BY name LIMIT 300",
                    (self._selected_category.upper(),)
                )
                self._all_products = products
                self._populate_products_table(products)
            else:
                # Con subcategorías → mostrar hint, el cajero elige una
                self.products_table.setRowCount(0)
                self._all_products = []
                self.products_table.setRowCount(1)
                self.products_table.setSpan(0, 0, 1, 5)
                hint_item = QTableWidgetItem(
                    f'{self._selected_category} — Elegí una categoría arriba o escribí para buscar'
                )
                hint_item.setTextAlignment(Qt.AlignCenter)
                hint_item.setForeground(QColor('#6f6a5d'))
                hint_item.setFont(QFont('Segoe UI', 11))
                self.products_table.setItem(0, 0, hint_item)
        else:
            # "Todos" seleccionado — ocultar subcategorías y limpiar tabla
            self._subcat_container.setVisible(False)
            self._selected_subcategory = None
            self.products_table.setRowCount(0)
            self._all_products = []

    # Mapa de categorías por rubro (igual que la web)
    RUBRO_CATS = {
        'LIBRERÍA':   ['LAPICERA','LAPIZ','LAPIZ COLOR','MARCADOR','RESALTADOR','GOMA DE BORRAR','CUADERNO','BLOCK','TIJERA','CINTA','PAPEL','CARPETA','BROCHE','PEGAMENTO','CORRECTOR','GEOMETRÍA','ROLLO TÉRMICO','SELLO','SOBRE','DECORACIÓN','ABROCHADORA','AGENDA','CALCULADORA','FIBRA FACIL','MOCHILA','CARTUCHERA','CANOPLA','REPUESTO','MARCADORES','LIBRITO','PINCELES','GOMA','BLOCK','SET'],
        'MERCERÍA':   ['AGUJA','HILO','BOTÓN','TELA','CINTA MERCERÍA','CIERRE','ELÁSTICO','IMPERDIBLE','TIJERA MERCERÍA','DEDAL','LANA','ALFILER','ALFILERES','AROS','ANILLO','BANDAS','ALHAJERO'],
        'JUGUETERÍA': ['JUGUETERÍA','MUÑECA','AUTO','ROMPECABEZAS','JUEGO DE MESA','PELUCHE','DIDÁCTICO','ARTE Y MANUALIDADES'],
        'IMPRESIONES': ['ROLLO TÉRMICO','PAPEL','IMPRESION','TONER','CARTUCHO'],
    }

    def _load_subcategory_buttons(self, rubro: str):
        """
        Carga las subcategorías del rubro desde la tabla sub_categories,
        filtrando solo las que tienen al menos 1 producto real.
        Fallback a productos si sub_categories está vacía.
        """
        # Intentar desde sub_categories pero validando que existan productos reales
        results = self.db.execute_query(
            """SELECT sc.name, COUNT(p.id) as n
               FROM sub_categories sc
               LEFT JOIN products p
                 ON UPPER(p.category) = UPPER(sc.name) AND p.rubro = sc.rubro
               WHERE UPPER(sc.rubro) = ?
               GROUP BY sc.name
               HAVING COUNT(p.id) > 0
               ORDER BY sc.name ASC""",
            (rubro.upper(),)
        )

        if results:
            subcats = [r['name'] for r in results if r['name']]
        else:
            # Fallback: obtener desde productos directamente
            results = self.db.execute_query(
                """SELECT DISTINCT category, COUNT(*) as n
                   FROM products
                   WHERE UPPER(rubro) = ? AND category IS NOT NULL AND category != ''
                   GROUP BY category
                   ORDER BY n DESC, category ASC""",
                (rubro.upper(),)
            )
            subcats = [r['category'] for r in results if r['category']]

        self._subcat_combo.blockSignals(True)
        self._subcat_combo.clear()
        self._subcat_combo.addItem('-- Todas las categorías --')
        for sc in subcats:
            self._subcat_combo.addItem(sc)
        self._subcat_combo.blockSignals(False)

        self._subcat_container.setVisible(bool(subcats))

    def _on_subcat_combo_changed(self, text: str):
        """Filtra productos al cambiar la categoría en el combo."""
        self._selected_subcategory = None if text.startswith('--') else text
        if self._selected_category:
            self._load_products_by_category(self._selected_category)
            # Abrir vista ampliada al seleccionar una categoría concreta
            if self._selected_subcategory:
                QTimer.singleShot(150, self._open_search_dialog)
        else:
            self.products_table.setRowCount(0)
            self._all_products = []

    def _show_rubro_context_menu(self, btn: QPushButton, pos):
        """Menú contextual para editar o borrar un rubro."""
        from PyQt5.QtWidgets import QMenu
        name = btn.property('rubro_name')
        cat_id = btn.property('rubro_id')
        if not name or cat_id == -1:
            return

        menu = QMenu(self)
        edit_action = menu.addAction('Renombrar rubro')
        del_action = menu.addAction('Eliminar rubro')

        action = menu.exec_(btn.mapToGlobal(pos))

        if action == edit_action:
            self._rename_rubro(cat_id, name, btn)
        elif action == del_action:
            self._delete_rubro(cat_id, name)

    def _add_rubro(self):
        """Diálogo para agregar un nuevo rubro."""
        name, ok = QInputDialog.getText(self, 'Nuevo Rubro', 'Nombre del rubro:')
        if not ok or not name.strip():
            return
        name = name.strip()
        try:
            cat_id = self.db.add_category(name)
            self._add_rubro_button(cat_id, name)
            QMessageBox.information(self, 'Éxito', f'Rubro "{name}" agregado correctamente.')
        except Exception as e:
            if 'UNIQUE' in str(e):
                QMessageBox.warning(self, 'Error', f'El rubro "{name}" ya existe.')
            else:
                QMessageBox.critical(self, 'Error', f'No se pudo agregar el rubro: {e}')

    def _rename_rubro(self, cat_id: int, old_name: str, btn: QPushButton):
        """Renombra un rubro en la BD y actualiza el botón."""
        new_name, ok = QInputDialog.getText(self, 'Renombrar Rubro', 'Nuevo nombre:', text=old_name)
        if not ok or not new_name.strip() or new_name.strip() == old_name:
            return
        new_name = new_name.strip()
        try:
            self.db.rename_category(cat_id, new_name)
            # Actualizar botón
            if old_name in self._category_buttons:
                del self._category_buttons[old_name]
            btn.setText(new_name)
            btn.setProperty('rubro_name', new_name)
            self._category_buttons[new_name] = btn
            # Si estaba seleccionado, actualizar filtro
            if self._selected_category == old_name:
                self._selected_category = new_name
            QMessageBox.information(self, 'Éxito', f'Rubro renombrado a "{new_name}".')
        except Exception as e:
            QMessageBox.critical(self, 'Error', f'No se pudo renombrar: {e}')

    def _delete_rubro(self, cat_id: int, name: str):
        """Elimina un rubro de la BD y actualiza la UI."""
        reply = QMessageBox.question(
            self, 'Eliminar Rubro',
            f'¿Eliminar el rubro "{name}"?\n\nLos productos de este rubro quedarán sin categoría.',
            QMessageBox.Yes | QMessageBox.No, QMessageBox.No
        )
        if reply != QMessageBox.Yes:
            return
        try:
            self.db.delete_category(cat_id)
            # Quitar el botón del layout y del dict
            if name in self._category_buttons:
                btn = self._category_buttons.pop(name)
                self._rubros_layout.removeWidget(btn)
                btn.deleteLater()
            # Si era el seleccionado, limpiar tabla
            if self._selected_category == name:
                self._selected_category = None
                self.products_table.setRowCount(0)
                self._all_products = []
                # Activar "Todos"
                if '' in self._category_buttons:
                    todos_btn = self._category_buttons['']
                    todos_btn.setChecked(True)
                    todos_btn.setStyleSheet(f'QPushButton{{{self._btn_on}}} QPushButton:hover{{background:#a3441a;}}')
            QMessageBox.information(self, 'Éxito', f'Rubro "{name}" eliminado.')
        except Exception as e:
            QMessageBox.critical(self, 'Error', f'No se pudo eliminar: {e}')

    def refresh_data(self):
        """Recarga botones de rubros desde la BD."""
        self._invalidate_catalog_cache()
        self._load_rubro_buttons()
        self._refrescar_fiado_cliente()

    def on_category_changed(self, text):
        """Compatibilidad — ya no se usa con combos."""
        pass

    def _on_favorites_toggled(self, checked: bool):
        """Mostrar/ocultar favoritos."""
        self.favorites_btn.setStyleSheet(self._fav_style_on if checked else self._fav_style_off)
        if checked:
            # Deseleccionar rubros
            for btn in self._category_buttons.values():
                btn.setChecked(False)
                btn.setStyleSheet(f'QPushButton{{{self._btn_off}}} QPushButton:hover{{background:#ece8df;}}')
            self._selected_category = None
            products = self.product_model.get_favorites()
            self._all_products = products
            self._populate_products_table(products)
        else:
            self.products_table.setRowCount(0)
            self._all_products = []
            # Reactivar "Todos"
            if '' in self._category_buttons:
                btn_todos = self._category_buttons['']
                btn_todos.setChecked(True)
                btn_todos.setStyleSheet(f'QPushButton{{{self._btn_on}}} QPushButton:hover{{background:#a3441a;}}')

    def reset_category_filter(self):
        """Limpiar todos los filtros y la tabla."""
        self._selected_category = None
        self.favorites_btn.setChecked(False)
        self.favorites_btn.setStyleSheet(self._fav_style_off)
        self.products_table.setRowCount(0)
        self._all_products = []
        # Reactivar "Todos"
        for name, btn in self._category_buttons.items():
            if name == '':
                btn.setChecked(True)
                btn.setStyleSheet(f'QPushButton{{{self._btn_on}}} QPushButton:hover{{background:#a3441a;}}')
            else:
                btn.setChecked(False)
                btn.setStyleSheet(f'QPushButton{{{self._btn_off}}} QPushButton:hover{{background:#ece8df;}}')

    def filter_products(self):
        """Alias para compatibilidad."""
        pass

    def _load_products_by_category(self, category: str):
        """
        Carga productos filtrando por subcategoría dentro de un rubro.
        Siempre requiere subcategoría seleccionada para evitar cargas masivas.
        Límite: 200 productos para mantener la velocidad.
        """
        if self._selected_subcategory:
            # Rubro + subcategoría: carga rápida y acotada
            products = self.db.execute_query(
                """SELECT * FROM products
                   WHERE UPPER(rubro) = ? AND UPPER(category) = ?
                   ORDER BY name LIMIT 200""",
                (category.upper(), self._selected_subcategory.upper())
            )
        else:
            # Sin subcategoría seleccionada: no cargar nada (el hint ya está puesto)
            return

        self._all_products = products
        self._populate_products_table(products)

    def _load_products_by_filter(self):
        """Carga productos según filtro activo."""
        if self._selected_category:
            self._load_products_by_category(self._selected_category)
        elif self.favorites_btn.isChecked():
            products = self.product_model.get_favorites()
            self._populate_products_table(products)

    def _populate_products_table(self, products: list):
        """Renderiza la lista de productos en la tabla."""
        # Limpiar primero para eliminar cualquier span previo del hint
        self.products_table.clearSpans()
        self.products_table.setRowCount(0)
        self.products_table.setRowCount(len(products))

        # Pre-cargar el stock de los productos fuente vinculados en UNA query
        # (evita N+1 al calcular el stock efectivo fila por fila).
        _tidx = build_target_index(products, self.db)

        # Lo que se compra en dolares se muestra al precio de hoy. Sin esto el
        # cajero veia $49.000 en la lista, lo agregaba y el carrito decia
        # $54.300: el mismo producto con dos precios en la misma pantalla.
        _dolar_lista = _get_cotizacion().valor()
        if _dolar_lista:
            products = [
                _convertir_usd(p, _dolar_lista) if _es_usd(p) else p
                for p in products
            ]

        for row, product in enumerate(products):
            self.products_table.setRowHeight(row, 42)
            es_conjunto = int(product.get('es_conjunto') or 0) == 1
            tipo_lbl = (_CONJ_TIPOS.get((product.get('conjunto_tipo') or '').lower(), {})
                        .get('label')) if es_conjunto else None

            # Col 0: Favorito
            fav_item = QTableWidgetItem('*' if product['is_favorite'] else '')
            fav_item.setTextAlignment(Qt.AlignCenter)
            fav_item.setFont(QFont('Segoe UI', 13, QFont.Bold))
            fav_item.setForeground(QColor('#c1521f') if product['is_favorite'] else QColor('#dcd6c8'))
            fav_item.setData(Qt.UserRole, product)
            self.products_table.setItem(row, 0, fav_item)

            # Col 1: Nombre (con badge "[Rollo]" / "[Pack]" / etc para productos conjunto)
            badge_prefix = f'[{tipo_lbl}] ' if tipo_lbl else ''
            # Producto vinculado a otro de stock: la disponibilidad sale del/los
            # producto(s) fuente, no del stock propio (que no se descuenta al vender).
            es_vinc = (not es_conjunto) and has_links(product)
            # shown_stock: vinculado → stock del fuente; -1 → ∞ servicio; negativo
            # (sobrevendido) → 0. Nunca muestra un número negativo.
            _stk_txt = ''
            stock_val_name = 0
            if not es_conjunto:
                _stk_txt, stock_val_name = shown_stock(product, self.db, targets_index=_tidx)
            # Pre-parsear colores si los hay (afecta badge y tooltip del nombre)
            _colores_list = []
            if es_conjunto and product.get('conjunto_colores'):
                try:
                    from pos_system.ui.conjunto_dialog import parse_colores as _parse_col
                    _colores_list = _parse_col(product.get('conjunto_colores'))
                except Exception:
                    _colores_list = []
            color_badge = ''
            if _colores_list:
                color_badge = f' (#{len(_colores_list)} colores)'
            if es_conjunto:
                # Para conjunto, el "sin stock" se decide por conjunto_total, no por stock
                ctotal = float(product.get('conjunto_total') or 0)
                if ctotal <= 0:
                    name_item = QTableWidgetItem(f"{badge_prefix}{product['name']}{color_badge}  [Sin stock]")
                    name_item.setForeground(QColor('#a01616'))
                else:
                    name_item = QTableWidgetItem(f"{badge_prefix}{product['name']}{color_badge}")
                    name_item.setForeground(QColor('#c1521f'))  # violeta del catálogo conjunto
                name_item.setFont(QFont('Segoe UI', 10, QFont.Bold))
            elif stock_val_name == float('inf'):
                name_item = QTableWidgetItem(f"{product['name']}  [Servicio]")
                name_item.setFont(QFont('Segoe UI', 10))
                name_item.setForeground(QColor('#c1521f'))
            elif stock_val_name == 0:
                name_item = QTableWidgetItem(f"{product['name']}  [Sin stock]")
                name_item.setFont(QFont('Segoe UI', 10))
                name_item.setForeground(QColor('#a01616'))  # rojo legible
            else:
                name_item = QTableWidgetItem(product['name'])
                name_item.setFont(QFont('Segoe UI', 10))
            if es_vinc:
                name_item.setToolTip(
                    'Stock por vínculo: la disponibilidad sale del/los producto(s) '
                    'de stock vinculado(s), no del stock propio.'
                )
            if es_conjunto:
                u_short = _CONJ_UNIDADES.get(
                    (product.get('conjunto_unidad_medida') or '').lower(), {}
                ).get('short', '')
                contenido = float(product.get('conjunto_contenido') or 0)
                # Umbral de stock_min para señalar colores bajos
                _smin = product.get('stock_min')
                try:
                    _smin = float(_smin) if _smin not in (None, '') else None
                except (TypeError, ValueError):
                    _smin = None
                tooltip_lines = [
                    f'{tipo_lbl} · {product.get("conjunto_unidades") or 0:g} cerrado(s) + '
                    f'{product.get("conjunto_restante") or 0:g}{u_short} abierto = '
                    f'{product.get("conjunto_total") or 0:g}{u_short}'
                ]
                hay_color_bajo = False
                if _colores_list:
                    tooltip_lines.append('')
                    tooltip_lines.append('Stock por color:')
                    for _c in _colores_list:
                        _ct = total_variedad(_c, contenido)
                        marca = ''
                        if _smin is not None and _ct <= _smin:
                            marca = '  ⚠ STOCK BAJO'
                            hay_color_bajo = True
                        tooltip_lines.append(
                            f'  • {_c["color"]}: {_ct:g}{u_short}  '
                            f'({_c["unidades"]:g} cerr. + {_c["restante"]:g}{u_short} ab.){marca}'
                        )
                if hay_color_bajo:
                    tooltip_lines.append('')
                    tooltip_lines.append('Tip: click derecho → Ajustar stock por color')
                    # Pintar el nombre con el rojo de stock bajo aunque
                    # el agregado total no llegue al umbral.
                    name_item.setForeground(QColor('#a01616'))
                name_item.setToolTip('\n'.join(tooltip_lines))
            self.products_table.setItem(row, 1, name_item)

            # Col 2: Codigo de barras
            barcode_item = QTableWidgetItem(str(product.get('barcode') or ''))
            barcode_item.setFont(QFont('Courier New', 9))
            barcode_item.setForeground(QColor('#6f6a5d'))
            barcode_item.setTextAlignment(Qt.AlignCenter)
            self.products_table.setItem(row, 2, barcode_item)

            # Col 3: Precio
            price_item = QTableWidgetItem(f'${product["price"]:.2f}')
            price_item.setFont(QFont('Segoe UI', 10, QFont.Bold))
            price_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
            self.products_table.setItem(row, 3, price_item)

            # Col 4: Stock
            if es_conjunto:
                ctotal = float(product.get('conjunto_total') or 0)
                u_short = _CONJ_UNIDADES.get(
                    (product.get('conjunto_unidad_medida') or '').lower(), {}
                ).get('short', '')
                txt = f'{int(ctotal) if abs(ctotal - round(ctotal)) < 1e-9 else round(ctotal, 2)}{u_short}'
                stock_item = QTableWidgetItem(txt)
                stock_item.setTextAlignment(Qt.AlignCenter)
                if ctotal <= 0:
                    stock_item.setForeground(QColor('#a01616'))
                else:
                    stock_item.setForeground(QColor('#c1521f'))
                stock_item.setFont(QFont('Segoe UI', 10, QFont.Bold))
            else:
                stock_val = stock_val_name   # 0, número, o inf (servicio)
                stock_item = QTableWidgetItem(_stk_txt)
                stock_item.setTextAlignment(Qt.AlignCenter)
                if stock_val <= 0:
                    stock_item.setForeground(QColor('#a01616'))
                    stock_item.setFont(QFont('Segoe UI', 10, QFont.Bold))
                elif stock_val < 5:
                    stock_item.setForeground(QColor('#c1521f'))
                    stock_item.setFont(QFont('Segoe UI', 10, QFont.Bold))
                else:
                    stock_item.setFont(QFont('Segoe UI', 10))
            self.products_table.setItem(row, 4, stock_item)

    def search_product(self):
        """Búsqueda manual (Enter en el campo o botón Buscar)."""
        # Guard: bloquear re-entrada para que un doble-click no agregue 2x.
        if getattr(self, '_searching_now', False):
            return
        search_text = self.barcode_field.text().strip()
        if not search_text:
            return
        self._searching_now = True
        try:
            self._search_product_impl(search_text)
        finally:
            # Permitir nuevo search 250ms después (suficiente para limpiar input
            # y descartar clicks en ráfaga, no bloquea ventas legítimas seguidas)
            QTimer.singleShot(250, lambda: setattr(self, '_searching_now', False))

    def _search_product_impl(self, search_text):
        self._hide_suggestions()
        self._hide_history_popup()

        # Buscar por código de barras o código interno (exacto)
        product = self.product_model.get_by_barcode(search_text)
        if not product:
            rows = self.db.execute_query(
                "SELECT * FROM products WHERE UPPER(firebase_id) = UPPER(?) LIMIT 1",
                (search_text,)
            )
            product = rows[0] if rows else None

        if product:
            # Mostrar en diálogo — el usuario confirma antes de agregar
            if hasattr(self, '_auto_open_timer'):
                self._auto_open_timer.stop()
            self._add_to_search_history(search_text)
            self.barcode_field.clear()
            self._open_search_dialog_with_text(search_text)
            return

        # Match por código de variedad dentro de un producto conjunto
        match = self._find_conjunto_color_by_codigo(search_text)
        if match:
            prod_conj, color_name = match
            if hasattr(self, '_auto_open_timer'):
                self._auto_open_timer.stop()
            self._add_to_search_history(search_text)
            self.barcode_field.clear()
            self._add_conjunto_to_cart(prod_conj, preselect_color=color_name)
            return

        # Sin match exacto → abrir diálogo ampliado instantáneo con el texto
        # (cancela el timer de auto-apertura para evitar doble ventana)
        if hasattr(self, '_auto_open_timer'):
            self._auto_open_timer.stop()
        self._add_to_search_history(search_text)
        self.barcode_field.clear()
        self._open_search_dialog_with_text(search_text)
            
    def add_to_cart_from_table(self):
        selected_row = self.products_table.currentRow()
        if selected_row >= 0:
            product = self.products_table.item(selected_row, 0).data(Qt.UserRole)
            if product:
                self.add_to_cart(product)

    def _show_product_context_menu(self, pos):
        """Menú contextual sobre la grilla de productos.

        Por ahora solo muestra "Ajustar stock por color..." si el producto es
        conjunto. Si en el futuro hay más acciones (editar precio, etc.) se
        agregan acá.
        """
        idx = self.products_table.indexAt(pos)
        if not idx.isValid():
            return
        item = self.products_table.item(idx.row(), 0)
        if item is None:
            return
        product = item.data(Qt.UserRole)
        if not product:
            return
        if int(product.get('es_conjunto') or 0) != 1:
            return

        from PyQt5.QtWidgets import QMenu
        menu = QMenu(self)
        action = menu.addAction('🎨  Ajustar stock por color…')
        chosen = menu.exec_(self.products_table.viewport().mapToGlobal(pos))
        if chosen is action:
            self._open_editar_colores(product)

    def _open_editar_colores(self, product):
        try:
            from pos_system.ui.editar_colores_dialog import EditarColoresDialog
            dlg = EditarColoresDialog(product, self.db, parent=self)
        except Exception as e:
            logger.error(f'EditarColoresDialog: {e}')
            QMessageBox.critical(self, 'Error', f'No se pudo abrir el editor:\n{e}')
            return
        if dlg.exec_() != QDialog.Accepted:
            return
        # Refrescar la grilla del POS para mostrar el stock actualizado
        try:
            self.refresh_data()
        except Exception:
            pass


    def _promo_match_key(self, fb_promo: dict, refs: tuple, color: str = '', sale_mode: str = ''):
        """Delegado en pos_system.utils.promos (funciones puras, con tests)."""
        return _promo_match_key_pura(fb_promo, refs, color=color, sale_mode=sale_mode)

    def _promo_targets(self, fb_promo: dict, refs: tuple, color: str = '', sale_mode: str = '') -> bool:
        """Boolean wrapper de _promo_match_key (compat con callers viejos)."""
        return self._promo_match_key(fb_promo, refs, color=color, sale_mode=sale_mode) is not None

    def _promo_min_override(self, fb_promo: dict, key: str, sale_mode: str) -> int:
        """Delegado en pos_system.utils.promos (funciones puras, con tests)."""
        return _promo_min_override_pura(fb_promo, key, sale_mode)

    def _promo_refs_for(self, product: dict) -> tuple:
        """Identificadores con los que una promo del panel puede referirse a este
        producto: doc_id de Firebase, código de barras, id local y nombre."""
        return (
            str(product.get('firebase_id') or ''),
            str(product.get('barcode') or ''),
            str(product.get('id', '')),
            str(product.get('name') or ''),
        )

    # ── Productos que se compran en dólares ──────────────────────────────
    #
    # El catálogo guarda el precio EN DÓLARES y se cobra en pesos con la
    # cotización del momento. La cuenta está en pos_system/utils/precio_usd.py
    # y el valor del dólar lo consigue cotizacion_usd.py, compartido entre las
    # cinco cajas.
    #
    # Lo que se ve acá es lo que pidió el local: al elegir un producto en
    # dólares aparece "Calculando precio en pesos…" y enseguida el precio, con
    # la cuenta a la vista. Si el dólar ya está al día (lo normal, porque una
    # caja lo refresca para todas) no hay espera y el cartel muestra la cuenta
    # directamente.

    def _aviso_usd(self, texto, tono='info', segundos=6):
        """Escribe el cartelito del dólar arriba del total del carrito."""
        lbl = getattr(self, '_usd_hint_lbl', None)
        if lbl is None:
            return
        from pos_system.ui.theme import COLORS as _T
        # Violeta y no el naranja del tema: el cartel de promos, que vive
        # justo arriba, ya usa el naranja. Dos avisos del mismo color pegados
        # se leen como uno solo. El violeta es ademas el color con el que el
        # panel marca lo que se compra en dolares.
        colores = {
            'info':   ('#f3e8ff', '#7c3aed', '#5b21b6'),
            'espera': (_T['surface_alt'], _T['text_muted'], _T['text_muted']),
            'aviso':  (_T['warning_bg'], _T['warning'], _T['warning']),
        }
        fondo, borde, letra = colores.get(tono, colores['info'])
        lbl.setStyleSheet(
            f"QLabel {{ background:{fondo}; border:1px solid {borde};"
            f" border-radius:6px; padding:6px 10px; color:{letra};"
            f" font-size:11px; font-weight:600; }}"
        )
        lbl.setTextFormat(Qt.RichText)
        lbl.setText(texto)
        lbl.setVisible(True)
        QApplication.processEvents()
        timer = getattr(self, '_usd_hint_timer', None)
        if timer is not None:
            timer.stop()
            if segundos:
                timer.start(int(segundos * 1000))

    def _ocultar_aviso_usd(self):
        lbl = getattr(self, '_usd_hint_lbl', None)
        if lbl is not None:
            lbl.setVisible(False)

    def _texto_precio_usd(self, product, cot_valor):
        """La cuenta en una línea: dólares × cotización = pesos."""
        precio_usd = float(product.get('precio_usd') or 0)
        pesos = float(product.get('price') or 0)
        nombre = str(product.get('name') or '')[:38]
        return (f"<b>{nombre}</b> — U$S {_fmt_qty(precio_usd)} × "
                f"${_fmt_money(cot_valor)} = <b>${_fmt_money(pesos)}</b>")

    def _producto_con_precio_del_dia(self, product, avisar=True):
        """El producto con el precio en pesos de hoy, listo para cobrar.

        Un producto en pesos vuelve tal cual y no se muestra nada. Uno en
        dólares se convierte con la cotización del momento; si la que hay
        quedó vieja, se muestra "Calculando precio en pesos…" y se espera un
        momento a que llegue la nueva, sin congelar la pantalla.

        Pase lo que pase devuelve un producto vendible: si no se consigue
        cotización, se cobra el último precio en pesos que bajó del catálogo.

        Con `avisar=False` no muestra nada ni espera: es para cuando el
        producto se relee de la base por otra razón (cambiar la cantidad de una
        línea, refrescar un conjunto) y el cartel ya se mostró al agregarlo.
        """
        if not isinstance(product, dict) or not _es_usd(product):
            return product

        cot = _get_cotizacion()

        if not avisar:
            valor = cot.valor()
            return _convertir_usd(product, valor) if valor else product

        # Si está al día no hay nada que esperar: se convierte y se muestra la
        # cuenta hecha, que es lo que el cajero necesita ver.
        if cot.esta_fresca():
            convertido = _convertir_usd(product, cot.valor())
            self._aviso_usd(self._texto_precio_usd(convertido, cot.valor()), 'info')
            return convertido

        # Vencida: se avisa y se espera un momento. La espera es con un bucle
        # de eventos propio para que la pantalla siga respondiendo; el timeout
        # corto es a propósito, una caja no puede quedarse colgada de internet.
        if getattr(self, '_esperando_dolar', False):
            return _convertir_usd(product, cot.valor()) if cot.valor() else product

        self._aviso_usd('Calculando precio en pesos…', 'espera', segundos=0)
        self._esperando_dolar = True
        try:
            from PyQt5.QtCore import QEventLoop
            espera = QEventLoop()
            llegada = {'valor': 0.0}

            def _cuando_llegue(valor):
                llegada['valor'] = valor or 0.0
                # El callback viene del hilo de red: salir del bucle se agenda
                # en el hilo de Qt con un timer de cero.
                QTimer.singleShot(0, espera.quit)

            cot.refrescar_en_segundo_plano(cuando_termine=_cuando_llegue, timeout=4)
            corte = QTimer()
            corte.setSingleShot(True)
            corte.timeout.connect(espera.quit)
            corte.start(5000)
            espera.exec_()
            corte.stop()
        except Exception as e:
            logger.warning(f"cotizacion: espera fallida: {e}")
        finally:
            self._esperando_dolar = False

        valor = cot.valor()
        if not valor:
            self._aviso_usd(
                'No se pudo averiguar a cuánto está el dólar. Se cobra el último '
                'precio calculado; revisá la conexión o cargá la cotización a mano.',
                'aviso', segundos=10)
            return product

        convertido = _convertir_usd(product, valor)
        extra = '' if cot.esta_fresca() else ' <i>(cotización de hace un rato)</i>'
        self._aviso_usd(self._texto_precio_usd(convertido, valor) + extra,
                        'info' if cot.esta_fresca() else 'aviso')
        return convertido

    def _resolve_price_for_product(self, product: dict, quantity: int = 1, color: str = '') -> dict:
        """
        Calcula el precio efectivo aplicando descuentos del producto y promos activas.
        Prioridad: Firebase promos > promos locales BD > descuento propio del producto.
        `color` opcional: si el item es producto conjunto, permite matchear promos por variante.
        Devuelve un dict con: unit_price, original_price, discount_type, discount_value,
                              discount_amount, promo_id, promo_label
        """
        original_price = float(product['price'])
        dtype  = product.get('discount_type') or ''
        dval   = float(product.get('discount_value') or 0)

        # 1. Descuento propio del producto (% o fijo)
        unit_price, disc_amount_unit = Promotion.calculate_discounted_price(
            original_price, dtype, dval
        )
        discount_type_final  = dtype or None
        discount_value_final = dval
        discount_amount      = disc_amount_unit * quantity
        promo_id             = None
        promo_label          = ''

        # 2. Buscar promo activa en la BD local vinculada al producto
        promos = self.promo_model.get_active_for_product(product['id'])
        if promos:
            best_promo = promos[0]  # Primera promo activa
            eff, promo_disc, label = Promotion.calculate_promo_for_cart_item(
                best_promo, quantity, original_price
            )
            if promo_disc > discount_amount:
                unit_price           = eff
                discount_amount      = promo_disc
                discount_type_final  = best_promo['promo_type']
                discount_value_final = best_promo.get('discount_value', 0)
                promo_id             = best_promo['id']
                promo_label          = label

        # 3. Buscar promo activa en Firebase (definidas desde la webapp). Sin
        # sale_mode: productos no-conjunto se venden de una sola forma.
        refs = self._promo_refs_for(product)
        best = _mejor_promo_linea(self._firebase_promos, refs, quantity, original_price, color=color,
                                  rubro=product.get('rubro') or '')
        if best is not None:
            fb_promo, eff, fb_disc, label = best
            if fb_disc > discount_amount:
                unit_price           = eff
                discount_amount      = fb_disc
                discount_type_final  = fb_promo.get('tipo', '')
                discount_value_final = float(fb_promo.get('valor') or 0)
                promo_id             = fb_promo.get('_id', '')
                promo_label          = f'[Web] {label or fb_promo.get("nombre", "")}'

        if not promo_label and dtype and disc_amount_unit > 0:
            if dtype == 'percentage':
                promo_label = f'-{dval:.0f}%'
            elif dtype == 'fixed':
                promo_label = f'-${dval:.2f}'

        return {
            'unit_price':      round(unit_price, 4),
            'original_price':  original_price,
            'discount_type':   discount_type_final,
            'discount_value':  discount_value_final,
            'discount_amount': round(discount_amount, 2),
            'promo_id':        promo_id,
            'promo_label':     promo_label,
        }

    def add_to_cart(self, product):
        if self._encolar_si_congelado('producto', product):
            return
        # Si el carrito tiene Varios 2, bloquear: son exclusivos (no se registran como venta).
        if any(it.get('is_varios_2') for it in self.cart):
            QMessageBox.warning(
                self, 'Carrito en modo Varios 2',
                'El carrito tiene items "Varios 2" (solo factura AFIP).\n'
                'No se pueden mezclar con productos normales.\n\n'
                'Cobrá los Varios 2 primero o limpiá el carrito.'
            )
            return

        # Si se compra en dólares, acá se pasa a pesos con la cotización del
        # momento. Es el único lugar por el que entra un producto al carrito,
        # así que alcanza con hacerlo una vez: lo que sigue —el diálogo del
        # conjunto, las promos, el descuento— ya trabaja con pesos.
        product = self._producto_con_precio_del_dia(product)

        # Producto Conjunto (rollo / pack / caja / etc.) → diálogo táctil que pregunta cuánto vender
        if int(product.get('es_conjunto') or 0) == 1:
            self._add_conjunto_to_cart(product)
            return

        # Producto vinculado: el "sin stock" se decide por la disponibilidad del
        # producto fuente, no por el stock propio (que no se descuenta).
        if has_links(product):
            stock = effective_stock(product, self.db)
        else:
            stock = product['stock']
        # Servicio sin control de stock: lo dice la bandera del producto. El -1
        # se sigue aceptando por las bases que todavía no migraron.
        is_unlimited = (stock is None or es_ilimitado(product) or stock == -1)

        for item in self.cart:
            if item['product_id'] == product['id']:
                item['quantity'] += 1
                pricing = self._resolve_price_for_product(product, item['quantity'])
                item.update(pricing)
                item['subtotal'] = round(item['quantity'] * item['unit_price'], 2)
                self.update_cart_display()
                return

        # Primer agregado: avisar si stock = 0 pero dejar vender
        if not is_unlimited and stock == 0:
            reply = QMessageBox.question(
                self, 'Sin Stock',
                f'"{product["name"]}" no tiene stock registrado.\n¿Querés agregarlo igual?',
                QMessageBox.Yes | QMessageBox.No, QMessageBox.No
            )
            if reply == QMessageBox.No:
                return

        pricing = self._resolve_price_for_product(product, 1)
        self.cart.append({
            'product_id':    product['id'],
            'product_name':  product['name'],
            'quantity':      1,
            'subtotal':      pricing['unit_price'],
            'max_stock':     product['stock'],
            'category':      product.get('category'),
            **pricing,
            **_marca_de_dolar(product),
        })

        self.update_cart_display()

    def _add_conjunto_to_cart(self, product, preselect_color=None):
        """Abre el ConjuntoDialog y agrega cada línea (1 por color) al carrito.

        En modo legacy (producto sin colores) el dialog devuelve una sola línea,
        equivalente al comportamiento histórico. En modo multi-color, devuelve
        una línea por cada `Agregar al subtotal`.

        IMPORTANTE: Antes de abrir el diálogo:
          1) Pulleamos el doc del catálogo desde Firebase (1 lectura, timeout
             corto) para garantizar el dato más fresco — útil cuando el stock
             se editó en la web o se vendió desde otra PC.
          2) Refrescamos el dict del producto desde SQLite (que ya quedó
             actualizado por el paso 1, o por ventas previas locales).
        Si Firebase no responde, seguimos con lo que tengamos en local.
        """
        try:
            pid = product.get('id')
            firebase_id = (product.get('firebase_id') or '').strip()
            # 1) Refresh contra Firestore (best-effort, no bloquea más de 2.5s)
            if firebase_id:
                try:
                    from pos_system.utils.firebase_sync import get_firebase_sync
                    fb = get_firebase_sync()
                    if fb and fb.enabled:
                        fb.refresh_product_from_firestore(self.db, firebase_id, timeout=2.5)
                except Exception as _e:
                    logger.debug(f"ConjuntoDialog: refresh Firebase falló: {_e}")
            # 2) Releer la fila ya actualizada desde SQLite
            if pid:
                rows = self.db.execute_query(
                    "SELECT * FROM products WHERE id=? LIMIT 1", (int(pid),)
                ) or []
                if rows:
                    # Ojo: esta fila trae los pesos de la última conversión
                    # guardada. Si el producto se compra en dólares hay que
                    # volver a pasarla por la cotización, o el diálogo abriría
                    # con el precio de la semana pasada.
                    fresco = self._producto_con_precio_del_dia(
                        dict(rows[0]), avisar=False)
                    for k, v in fresco.items():
                        product[k] = v
        except Exception as _e:
            logger.warning(f"ConjuntoDialog: no se pudo refrescar producto: {_e}")

        try:
            dlg = ConjuntoDialog(product, parent=self, preselect_color=preselect_color)
        except Exception as e:
            logger.error(f"ConjuntoDialog: {e}")
            QMessageBox.critical(self, 'Error', f'No se pudo abrir el diálogo de producto conjunto:\n{e}')
            return
        if dlg.exec_() != QDialog.Accepted or not dlg.result_data:
            return

        u_short = _CONJ_UNIDADES[dlg.unidad_base]['short']
        tipo_label = _CONJ_TIPOS.get(dlg.tipo, {}).get('label', 'Conjunto')

        # `lineas` siempre viene presente (1 elemento en modo legacy)
        lineas = dlg.result_data.get('lineas') or [dlg.result_data]
        for r in lineas:
            venta_short = _CONJ_UNIDADES.get(r['unidad_venta'], {}).get('short', u_short)
            if r['vender_por'] == 'conjunto':
                descripcion = f'{_fmt_qty(r["cantidad"])} {tipo_label.lower()}(s)'
            elif r['vender_por'] == 'unidad':
                descripcion = f'{_fmt_qty(r["cantidad"])} u'
            else:
                descripcion = f'{_fmt_qty(r["cantidad"])} {venta_short}'

            color = (r.get('color') or '').strip()
            color_prefix = f'[{color}]  ' if color else ''
            nombre_largo = f'{color_prefix}{product["name"]}  ·  {descripcion}'
            precio_total = float(r['precio_total'])
            cantidad_r   = float(r.get('cantidad') or 0)

            # Si la cantidad es entera, mostramos quantity=N con
            # unit_price=total/N (mejor UX en el cart). Funciona para
            # vender_por 'unidad', 'conjunto' o 'fraccion' con N entero.
            # Si es decimal (1.5 m) seguimos mostrando 1 x precio_total
            # porque el spinner del cart asume cantidad entera.
            es_entera = (cantidad_r > 0
                         and abs(cantidad_r - round(cantidad_r)) < 1e-9)
            if es_entera:
                qty_cart   = int(round(cantidad_r))
                unit_cart  = round(precio_total / cantidad_r, 2)
            else:
                qty_cart   = 1
                unit_cart  = precio_total

            item = {
                'product_id':    product['id'],
                'product_name':  nombre_largo,
                # Para conjuntos, el descuento real de stock se hace via
                # conjunto_after_unidades / conjunto_after_restante (validados
                # por el dialog). El quantity del cart es sólo visual: el
                # spinner queda readonly para evitar desincronización.
                'quantity':         qty_cart,
                'unit_price':       unit_cart,
                'original_price':   unit_cart,
                'discount_type':    None,
                'discount_value':   0,
                'discount_amount':  0,
                'promo_id':         None,
                'promo_label':      '',
                'subtotal':         precio_total,
                'max_stock':        9999,
                'category':         product.get('category'),
                # Flags / payload conjunto (consumidos por el descuento de stock al cerrar venta)
                'is_conjunto':            True,
                'conjunto_tipo':          dlg.tipo,
                'conjunto_unidad_base':   dlg.unidad_base,
                'conjunto_cantidad':      r['cantidad'],
                'conjunto_unidad_venta':  r['unidad_venta'],
                'conjunto_cantidad_base': r['cantidad_base'],
                'conjunto_vender_por':    r['vender_por'],
                'conjunto_after_unidades': r['after_unidades'],
                'conjunto_after_restante': r['after_restante'],
                'conjunto_color':          color,   # '' = legacy
                **_marca_de_dolar(product),
            }
            # Promos del panel: la mejor que aplique a esta cantidad/modo/color.
            self._reprice_conjunto_line(item, product=product)
            if self._encolar_si_congelado('linea', item):
                continue
            self.cart.append(item)
        self.update_cart_display()

    def _reprice_conjunto_line(self, item, product=None):
        """Re-evalúa las promos del panel para una línea conjunto del carrito.

        Parte del precio original de la línea y aplica la mejor promo vigente
        para su cantidad y modo de venta (pack o unidad) — o la saca si la
        cantidad ya no llega al mínimo. Se usa al agregar la línea y cada vez
        que cambia la cantidad desde el carrito. Respeta el precio editado a
        mano y las cantidades decimales (1,5 m: sin promo).
        """
        if item.get('manual_price_override'):
            return
        qty  = float(item.get('quantity') or 0)
        base = float(item.get('original_price') or item.get('unit_price') or 0)
        es_entera = qty > 0 and abs(qty - round(qty)) < 1e-9
        _vp = (item.get('conjunto_vender_por') or '').lower()
        sale_mode = 'pack' if _vp == 'conjunto' else ('unidad' if _vp in ('unidad', 'fraccion') else '')
        color = str(item.get('conjunto_color') or '').strip()
        if product is None:
            try:
                product = self.product_model.get_by_id(item['product_id'])
            except Exception:
                product = None
        refs = self._promo_refs_for(product) if product else ('', '', str(item.get('product_id', '')), '')

        best = None
        if es_entera and int(round(qty)) >= 1:
            best = _mejor_promo_linea(self._firebase_promos, refs, int(round(qty)), base,
                                      color=color, sale_mode=sale_mode,
                                      rubro=(product or {}).get('rubro') or '')
        if best is not None:
            fb_promo, eff, disc, label = best
            item['unit_price']      = eff
            item['discount_type']   = fb_promo.get('tipo', '')
            item['discount_value']  = float(fb_promo.get('valor') or 0)
            item['discount_amount'] = disc
            item['promo_id']        = fb_promo.get('_id', '')
            item['promo_label']     = f'[Web] {label or fb_promo.get("nombre", "")}'
            item['subtotal']        = round(eff * qty, 2)
        elif item.get('promo_id') or item.get('discount_amount'):
            # Había promo y dejó de aplicar (bajó del mínimo): volver al precio base.
            item['unit_price']      = base
            item['discount_type']   = None
            item['discount_value']  = 0
            item['discount_amount'] = 0
            item['promo_id']        = None
            item['promo_label']     = ''
            item['subtotal']        = round(base * qty, 2)

    def update_cart_display(self):
        from pos_system.ui.theme import COLORS as _T
        # Sellar quién inició el carrito (para Ventas Pendientes): se fija en la
        # primera carga y se limpia al vaciarse. Así, si el Cajero A arma el
        # carrito y el Cajero B toma la PC (y eventualmente cambia el turno),
        # el pendiente conserva el nombre de A — no el de quien lo archiva.
        if self.cart:
            if not getattr(self, '_cart_cajero', None):
                self._cart_cajero = self._current_turno_nombre()
        else:
            self._cart_cajero = None

        self._soltar_widgets_de_celda()
        self.cart_table.setRowCount(len(self.cart))
        total = 0

        # Actualizar contador de items
        total_items = sum(float(item['quantity']) for item in self.cart)
        items_str = _fmt_qty(total_items)
        self.items_count_lbl.setText(f'{items_str} item{"s" if total_items != 1 else ""}')

        for row, item in enumerate(self.cart):
            has_discount = item.get('discount_amount', 0) > 0
            # El badge "● PROMO" solo se muestra para descuentos automáticos
            # (promo real). Si el cajero editó el precio a mano sin promo
            # activa, el strikethrough en la col Precio Unit. ya alcanza —
            # no spammeamos un badge redundante.
            has_promo_badge = has_discount and bool(
                item.get('promo_id') or item.get('discount_type')
            )
            self.cart_table.setRowHeight(row, 44)

            # Col 0: Nombre producto (con sub-línea de promo cuando aplica)
            name_text = item['product_name']
            promo_label = item.get('promo_label', '')
            if has_promo_badge:
                orig = item.get('original_price', item['unit_price'])
                disc_total = (orig - item['unit_price']) * item['quantity']
                w = QWidget()
                wl = QVBoxLayout(w); wl.setContentsMargins(12, 4, 8, 4); wl.setSpacing(2)
                n = QLabel(name_text)
                n.setStyleSheet(
                    f"color:{_T['text']}; font-size:12px; font-weight:600;"
                    f" background:transparent; border:none;"
                )
                tag = (promo_label or 'Promo').upper()[:24]
                sub = QLabel(f"<span style='color:{_T['accent']};'>● {tag}</span>"
                             f"  <span style='color:{_T['text_muted']};'>·</span>"
                             f"  <b style='color:{_T['accent']};font-family:\"JetBrains Mono\",Consolas,monospace;'>"
                             f"-${disc_total:,.0f}</b>")
                sub.setStyleSheet(f"font-size:10px; background:transparent; border:none;")
                sub.setToolTip(promo_label or 'Descuento aplicado')
                wl.addWidget(n); wl.addWidget(sub); wl.addStretch(1)
                self.cart_table.setCellWidget(row, 0, w)
                self.cart_table.setItem(row, 0, QTableWidgetItem(''))
                self.cart_table.setRowHeight(row, 56)
            else:
                self.cart_table.removeCellWidget(row, 0)
                name_item = QTableWidgetItem(name_text)
                name_item.setFont(QFont('Segoe UI', 10))
                name_item.setForeground(QColor(_T['text']))
                name_item.setToolTip(name_text)
                self.cart_table.setItem(row, 0, name_item)

            # Col 1: Cantidad (DoubleSpinBox)
            qty_spin = CartQuantitySpinBox()
            qty_spin.setMinimum(0.0)
            # Sin tope por stock: el cajero puede ingresar cualquier cantidad.
            # La validación de stock (si aplica) ocurre al confirmar la venta.
            qty_spin.setMaximum(99_999_999.0)
            qty_spin.setValue(float(item['quantity']))
            qty_spin.setFixedHeight(32)
            qty_spin.setFont(QFont('Segoe UI', 11, QFont.Bold))
            qty_spin.setAlignment(Qt.AlignCenter)
            qty_spin.setStyleSheet(
                f"QDoubleSpinBox, QSpinBox {{"
                f" font-size:12px; padding:2px 6px;"
                f" border:1px solid {_T['border']}; border-radius:5px;"
                f" background:{_T['surface']}; color:{_T['text']};"
                f" font-family:'JetBrains Mono', Consolas, monospace;"
                f"}}"
                f"QDoubleSpinBox:focus, QSpinBox:focus {{ border-color:{_T['accent']}; }}"
                f"QDoubleSpinBox::up-button, QSpinBox::up-button {{ width:16px; }}"
                f"QDoubleSpinBox::down-button, QSpinBox::down-button {{ width:16px; }}"
            )
            qty_spin.valueChanged.connect(lambda v, r=row: self.update_quantity(r, v))
            self.cart_table.setCellWidget(row, 1, qty_spin)

            # Col 2: Precio unitario (clickable — abre editor de precio)
            orig_price = item.get('original_price', item['unit_price'])
            if has_discount:
                self.cart_table.removeCellWidget(row, 2)
                w2 = QWidget()
                wl2 = QVBoxLayout(w2); wl2.setContentsMargins(4, 4, 8, 4); wl2.setSpacing(0)
                wl2.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
                strike2 = QLabel(f"<s>${_fmt_money(orig_price)}</s>")
                strike2.setStyleSheet(
                    f"color:{_T['text_dim']}; font-size:10px; background:transparent;"
                    f" border:none; font-family:'JetBrains Mono', Consolas, monospace;"
                )
                strike2.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
                final2 = QLabel(f"${_fmt_money(item['unit_price'])}")
                final2.setStyleSheet(
                    f"color:{_T['text']}; font-size:12px; font-weight:600; background:transparent;"
                    f" border:none; font-family:'JetBrains Mono', Consolas, monospace;"
                )
                final2.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
                wl2.addWidget(strike2); wl2.addWidget(final2)
                w2.setAttribute(Qt.WA_TransparentForMouseEvents, True)
                self.cart_table.setCellWidget(row, 2, w2)
                b2 = QTableWidgetItem('')
                b2.setToolTip('Clic para editar el precio unitario')
                self.cart_table.setItem(row, 2, b2)
            else:
                self.cart_table.removeCellWidget(row, 2)
                price_item = QTableWidgetItem(f'${_fmt_money(item["unit_price"])}')
                price_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                price_item.setFont(QFont('Consolas', 11))
                price_item.setForeground(QColor(_T['text']))
                price_item.setToolTip('Clic para editar el precio unitario')
                self.cart_table.setItem(row, 2, price_item)

            # Col 3: Subtotal (con precio tachado arriba si hay descuento)
            if has_discount:
                orig_total = orig_price * item['quantity']
                self.cart_table.removeCellWidget(row, 3)
                w = QWidget()
                wl = QVBoxLayout(w); wl.setContentsMargins(8, 4, 12, 4); wl.setSpacing(0)
                wl.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
                strike = QLabel(f"<s>${_fmt_money(orig_total)}</s>")
                strike.setStyleSheet(
                    f"color:{_T['text_dim']}; font-size:10px; background:transparent;"
                    f" border:none; font-family:'JetBrains Mono', Consolas, monospace;"
                )
                strike.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
                final = QLabel(f"${_fmt_money(item['subtotal'])}")
                final.setStyleSheet(
                    f"color:{_T['accent']}; font-size:13px; font-weight:700; background:transparent;"
                    f" border:none; font-family:'JetBrains Mono', Consolas, monospace;"
                )
                final.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
                wl.addWidget(strike); wl.addWidget(final)
                w.setAttribute(Qt.WA_TransparentForMouseEvents, True)
                self.cart_table.setCellWidget(row, 3, w)
                backing = QTableWidgetItem('')
                backing.setToolTip('Subtotal')
                self.cart_table.setItem(row, 3, backing)
            else:
                self.cart_table.removeCellWidget(row, 3)
                subtotal_item = QTableWidgetItem(f'${_fmt_money(item["subtotal"])}')
                subtotal_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                subtotal_item.setFont(QFont('Consolas', 11, QFont.Bold))
                subtotal_item.setForeground(QColor(_T['text']))
                self.cart_table.setItem(row, 3, subtotal_item)

            # Col 4: Botón quitar (×)
            rm_container = QWidget()
            rm_layout = QHBoxLayout(rm_container)
            rm_layout.setContentsMargins(0, 0, 14, 0)
            rm_layout.setAlignment(Qt.AlignCenter)
            rm_btn = QPushButton('Quitar')
            rm_btn.setFixedSize(60, 30)
            rm_btn.setCursor(Qt.PointingHandCursor)
            rm_btn.setFont(QFont('Segoe UI', 9, QFont.Bold))
            rm_btn.setStyleSheet(
                "QPushButton {"
                "  background-color: #ffffff;"
                "  color: #a01616;"
                "  border: 1px solid #a01616;"
                "  border-radius: 5px;"
                "  padding: 0;"
                "}"
                "QPushButton:hover {"
                "  background-color: #a01616;"
                "  color: #ffffff;"
                "}"
            )
            rm_btn.clicked.connect(lambda checked, r=row: self.remove_from_cart(r))
            rm_layout.addWidget(rm_btn)
            self.cart_table.setCellWidget(row, 4, rm_container)

            total += item['subtotal']

        # El descuento con nombre se resta acá, sobre el bruto de las líneas.
        if not self.cart:
            self.descuento_manual = None
        desc_manual = self._descuento_total()
        self._actualizar_boton_descuento(desc_manual)
        total = round(total - desc_manual, 2)

        # Total con ahorro si aplica — ajustar fuente según longitud del monto
        total_str = f'${total:,.2f}'
        font_size = 24 if len(total_str) <= 10 else (20 if len(total_str) <= 13 else 17)
        # "Ahorro" suma solo descuentos por promo real. Precios editados a
        # mano no entran — el cajero ya lo cambió a propósito.
        total_discount = sum(
            float(item.get('discount_amount') or 0)
            for item in self.cart
            if item.get('promo_id') or item.get('discount_type')
        )
        if desc_manual > 0:
            # El descuento con nombre va aparte y con su nombre: es el que hay
            # que poder explicarle al cliente y al dueño.
            _nom_desc = (self.descuento_manual or {}).get('nombre') or 'Descuento'
            self.total_amount_label.setText(
                f'<span style="font-size:12px;color:#a01616;font-weight:normal;">'
                f'{_nom_desc}: −${desc_manual:,.2f}</span><br>'
                f'<b style="color:#3d7a3a;font-size:{font_size}px;">{total_str}</b>'
            )
            self.total_amount_label.setTextFormat(Qt.RichText)
        elif total_discount > 0:
            self.total_amount_label.setText(
                f'<span style="font-size:12px;color:#3d7a3a;font-weight:normal;">'
                f'Ahorro: ${total_discount:,.2f}</span><br>'
                f'<b style="color:#3d7a3a;font-size:{font_size}px;">{total_str}</b>'
            )
            self.total_amount_label.setTextFormat(Qt.RichText)
        else:
            self.total_amount_label.setFont(QFont('Segoe UI', font_size, QFont.Bold))
            self.total_amount_label.setText(total_str)
            self.total_amount_label.setTextFormat(Qt.PlainText)
        self._update_change()
        self._update_promo_hints()
        self._carrito_cambio()

    def _soltar_widgets_de_celda(self):
        """Saca los widgets de celda del dibujo anterior antes de rearmar.

        `setCellWidget` sobre una celda ocupada, `removeCellWidget` y achicar la
        tabla le hacen `deleteLater` al widget viejo pero NO lo ocultan: hasta
        que el bucle de eventos lo borra sigue visible, y como la tabla ya no lo
        acomoda queda dibujado en la esquina de arriba (el "Quitar" fantasma
        sobre el primer renglón). Ocultarlo primero lo saca de la vista ya.
        """
        tabla = self.cart_table
        for fila in range(tabla.rowCount()):
            for col in range(tabla.columnCount()):
                w = tabla.cellWidget(fila, col)
                if w is not None:
                    w.hide()
                    tabla.removeCellWidget(fila, col)

    def _sacar_widget_de_celda(self, fila, col):
        w = self.cart_table.cellWidget(fila, col)
        if w is not None:
            w.hide()
            self.cart_table.removeCellWidget(fila, col)

    def _poner_widget_en_celda(self, fila, col, widget):
        self._sacar_widget_de_celda(fila, col)
        self.cart_table.setCellWidget(fila, col, widget)

    def _hint_promos_pago(self) -> str:
        """'JUGUETERIA · 10% pagando en efectivo o transferencia: -$3.820'."""
        promos = [p for p in (self._firebase_promos or [])
                  if p.get('activo', True) and _promo_es_por_pago(p)]
        if not promos or not self.cart:
            return ''
        datos = self._datos_para_promo_pago(self.cart)
        lineas = []
        for p in promos:
            medio = next(((t, sub) for t, sub in (('cash', 'Efectivo'), ('transfer', 'Transferencia'))
                          if _promo_vale_con_pago(p, t, sub)), None)
            if not medio:
                continue
            d = _descuentos_por_pago(self.cart, datos, [p], medio[0], medio[1])
            ahorro = round(sum(m for m, _q in d.values()), 2)
            if ahorro <= 0:
                continue
            cond = f"{float(p.get('valor') or 0):g}% " if p.get('tipo') == 'percentage' else ''
            lineas.append(f"<b>{p.get('nombre') or 'Promo'}</b> · {cond}pagando en "
                          f"{_texto_medios_pago(p)}: <b>-${ahorro:,.0f}</b>")
        if not lineas:
            return ''
        return '<br>'.join(lineas) + '<br><i>Se descuenta solo en Cobrar al elegir el medio.</i>'

    def _update_promo_hints(self):
        """
        Muestra dos tipos de avisos en el cartel:
        1. Descuentos APLICADOS al carrito ('Promo activa: -20% en Cuaderno · ahorrás $560').
        2. Promos Firebase CERCANAS ('Agregá 2 más de Shampú para activar el 3x2').
        """
        if not hasattr(self, '_promo_hint_lbl'):
            return
        from pos_system.ui.theme import COLORS as _T

        hints = []
        active_lines = []
        total_savings = 0.0
        # Solo listar promos reales. Precios editados manualmente NO entran
        # en este banner — el cajero ya sabe qué cambió y el strikethrough
        # en la columna Precio Unit. lo refleja visualmente.
        for it in self.cart:
            disc = float(it.get('discount_amount') or 0)
            if disc <= 0:
                continue
            if not (it.get('promo_id') or it.get('discount_type')):
                continue
            total_savings += disc
            label = it.get('promo_label') or '−'
            name = it.get('product_name', '')[:32]
            active_lines.append(
                f'<span style="color:{_T["accent"]};font-weight:700;">●</span> '
                f'<b>{name}</b> '
                f'<span style="color:{_T["accent"]};font-family:\'JetBrains Mono\',Consolas,monospace;">'
                f'{label}</span> '
                f'<span style="color:{_T["text_muted"]};">·</span> '
                f'<span style="color:{_T["accent"]};font-family:\'JetBrains Mono\',Consolas,monospace;">'
                f'-${disc:,.0f}</span>'
            )
        if active_lines:
            header = (
                f'<span style="color:{_T["accent"]};font-weight:700;">'
                f'PROMOS APLICADAS · ahorrás ${total_savings:,.0f}</span>'
            )
            hints.append(header + '<br>' + '<br>'.join(active_lines))

        # Construir mapa (producto, color, sale_mode) → cantidad en carrito.
        # Trackeamos por separado las variantes (color) y los modos de venta (pack/unidad)
        # para que las promos con filtro de modo disparen los hints correctos.
        cart_qty = {}       # (pid, color, sale_mode) → qty
        cart_meta = {}      # (pid, color, sale_mode) → {name, barcode, fb_id, color, sale_mode}
        for item in self.cart:
            pid = str(item.get('product_id', ''))
            color = str(item.get('conjunto_color') or '').strip()
            _vp = (item.get('conjunto_vender_por') or '').lower()
            sale_mode = 'pack' if _vp == 'conjunto' else ('unidad' if _vp in ('unidad', 'fraccion') else '')
            key = (pid, color, sale_mode)
            try:
                prod_local = self.product_model.get_by_id(int(pid))
                bc = str(prod_local.get('barcode') or '') if prod_local else ''
                fb_id = str(prod_local.get('firebase_id') or '') if prod_local else ''
            except Exception:
                bc = str(item.get('barcode') or '')
                fb_id = ''
            cart_qty[key] = cart_qty.get(key, 0) + item.get('quantity', 1)
            if key not in cart_meta:
                cart_meta[key] = {
                    'name':      item.get('product_name', ''),
                    'barcode':   bc,
                    'fb_id':     fb_id,
                    'color':     color,
                    'sale_mode': sale_mode,
                }

        for fb_promo in self._firebase_promos:
            if not fb_promo.get('activo', True):
                continue

            cant_min  = int(fb_promo.get('cantidad_minima') or 1)
            cant_req  = int(fb_promo.get('cantidad_requerida') or cant_min)
            # Para que un hint tenga sentido, la promo debe requerir más de 1 unidad
            umbral = max(cant_min, cant_req)
            if umbral <= 1:
                continue

            tipo  = fb_promo.get('tipo', '')
            nombre_promo = fb_promo.get('nombre', '')

            for cart_key, qty in cart_qty.items():
                pid, color, sale_mode = cart_key
                meta = cart_meta[cart_key]
                bc    = meta['barcode']
                name  = meta['name']
                fb_id = meta['fb_id']

                refs = (fb_id, bc, pid, name)
                match_key = self._promo_match_key(fb_promo, refs, color=color, sale_mode=sale_mode)
                if not match_key:
                    continue

                # Si el chip tiene override de mínimo para este modo, prevalece.
                override_min = self._promo_min_override(fb_promo, match_key, sale_mode)
                umbral_eff = max(umbral, override_min) if override_min > 0 else umbral

                # ¿La promo YA está activa para este producto/cantidad?
                if qty >= umbral_eff:
                    continue  # Ya se aplica, no necesita aviso

                faltan = umbral_eff - qty

                # Construir texto del hint según tipo
                if tipo == 'nxm':
                    cant_paga = int(fb_promo.get('cantidad_paga') or (cant_req - 1))
                    desc_txt = f'{cant_req}x{cant_paga}'
                elif tipo == '2x1':
                    desc_txt = '2x1'
                elif tipo == 'bundle':
                    valor = fb_promo.get('valor', 0)
                    desc_txt = f'pack ${valor:.0f}'
                elif tipo == 'percentage':
                    desc_txt = f'{fb_promo.get("valor", 0):.0f}% off'
                elif tipo == 'fixed':
                    desc_txt = f'${fb_promo.get("valor", 0):.0f} de descuento'
                else:
                    desc_txt = nombre_promo

                unidad = 'unidad' if faltan == 1 else 'unidades'
                hint = f'Agregá {faltan} {unidad} más de <b>{name}</b> para activar <b>{desc_txt}</b>'
                if nombre_promo and nombre_promo != desc_txt:
                    hint += f' ({nombre_promo})'
                hints.append(hint)

        # Promos por medio de pago: en el carrito todavía no se descuentan
        # (no se sabe cómo paga), pero el cajero tiene que poder decírselo al
        # cliente antes de que saque la tarjeta.
        hint_pago = self._hint_promos_pago()
        if hint_pago:
            hints.append(hint_pago)

        if hints:
            from pos_system.ui.theme import COLORS as _T2
            # Si hay descuentos APLICADOS pinto en accent, si solo hay hints faltantes en warning
            if active_lines:
                bg = _T2['accent_soft']; bd = _T2['accent']; fg = _T2['text']
            else:
                bg = _T2['warning_bg']; bd = _T2['warning']; fg = _T2['warning']
            self._promo_hint_lbl.setStyleSheet(
                f"QLabel {{ background:{bg}; border:1px solid {bd};"
                f" border-radius:6px; padding:8px 12px; color:{fg}; font-size:11px; }}"
            )
            self._promo_hint_lbl.setText('<br>'.join(hints))
            self._promo_hint_lbl.setTextFormat(Qt.RichText)
            self._promo_hint_lbl.setVisible(True)
        else:
            self._promo_hint_lbl.setVisible(False)
        
    def update_quantity(self, row, quantity):
        if row >= len(self.cart):
            return
        quantity = float(quantity)
        if quantity <= 0:
            # Estado transitorio mientras el usuario tipea (ej: escribió "0"
            # antes del "0,5"). Ignoramos sin reconstruir para no matar el foco.
            return
        item = self.cart[row]
        # Conjuntos: recalculamos los after_unidades/after_restante por delta
        # contra la cantidad previa para no desincronizar el stock al cerrar
        # la venta. Tambien actualizamos el label "N packs/u/m" del nombre.
        if item.get('is_conjunto'):
            old_qty = float(item.get('quantity') or 0)
            new_qty = float(quantity)
            # Una línea decimal entra como "1 × 1,5 m": el spinner multiplica
            # esa porción. En las enteras la proporción es 1.
            old_cant = float(item.get('conjunto_cantidad') or old_qty or 0)
            por_unidad = (old_cant / old_qty) if old_qty > 0 else 1.0
            item['quantity'] = new_qty
            item['subtotal'] = round(new_qty * item['unit_price'], 2)
            item['conjunto_cantidad'] = round(new_qty * por_unidad, 6)
            if abs(new_qty - old_qty) > 1e-9:
                # Lo que queda se recalcula desde la base, con la misma cuenta
                # que usa la venta al cobrar. Antes se ajustaba por diferencia
                # tomando la cantidad vendida como si fuera el contenido del
                # pack, y el stock se inflaba (LÁPIZ MAPED 69 → 4.752).
                self._recalcular_conjuntos_del_carrito()
            item['product_name'] = self._rebuild_conjunto_name(item)
            # Las promos del panel dependen de la cantidad Y del modo de venta:
            # al cruzar el mínimo se activan, y al bajar de él se van. Antes la
            # línea quedaba con el precio con el que entró al carrito.
            self._reprice_conjunto_line(item)
            self._refresh_cart_row_pricing(row, item)
            self._refresh_cart_totals(row)
            return
        item['quantity'] = quantity
        # Siempre recalcular precio — las promos de Firebase dependen de la cantidad.
        # EXCEPTO si el cajero editó el precio unitario manualmente (override):
        # ahi respetamos su valor y solo actualizamos el subtotal.
        promo_changed = False
        if item.get('manual_price_override'):
            item['subtotal'] = round(quantity * item['unit_price'], 2)
            self._refresh_cart_row_pricing(row, item)
            self._refresh_cart_totals(row)
            return
        try:
            product = self.product_model.get_by_id(item['product_id'])
            if product:
                # Releído de la base: si se compra en dólares, el `price` que
                # trae es el de la última conversión guardada. Se vuelve a
                # pasar por la cotización, sin cartel: el cajero solo cambió
                # una cantidad.
                product = self._producto_con_precio_del_dia(product, avisar=False)
                old_unit  = item.get('unit_price')
                old_disc  = item.get('discount_amount', 0)
                old_promo = item.get('promo_id')
                old_label = item.get('promo_label', '')
                pricing = self._resolve_price_for_product(product, quantity)
                item.update(pricing)
                # Detecta cualquier cambio relevante (unit_price, monto descuento,
                # promo activa o etiqueta) — no sólo unit_price. Asegura que al
                # bajar la cantidad debajo del minimo de promo, el badge se vaya.
                promo_changed = (
                    pricing.get('unit_price')      != old_unit  or
                    pricing.get('discount_amount') != old_disc  or
                    pricing.get('promo_id')        != old_promo or
                    pricing.get('promo_label', '') != old_label
                )
        except Exception:
            pass
        item['subtotal'] = round(quantity * item['unit_price'], 2)

        # Si cambió una promo (activación/desactivación por cantidad), refrescamos
        # SÓLO las celdas afectadas (descuento, precio, subtotal) en esta fila.
        # NO rebuildeamos toda la tabla porque eso recrea el QSpinBox de cantidad
        # y mata el caret mientras el cajero está tipeando ("25" → cursor a posición 1).
        if promo_changed:
            self._refresh_cart_row_pricing(row, item)
        else:
            self._refresh_cart_totals(row)

    def _rebuild_conjunto_name(self, item):
        """Re-arma `product_name` con el sufijo "N pack(s)/u/m" actualizado a la
        cantidad actual del item. Mantiene el prefijo de color y el nombre base."""
        cantidad = float(item.get('conjunto_cantidad') or item.get('quantity') or 0)
        vender_por = item.get('conjunto_vender_por', 'conjunto')
        tipo = item.get('conjunto_tipo', '')
        tipo_label = _CONJ_TIPOS.get(tipo, {}).get('label', 'Conjunto')
        if vender_por == 'conjunto':
            descripcion = f'{_fmt_qty(cantidad)} {tipo_label.lower()}(s)'
        elif vender_por == 'unidad':
            descripcion = f'{_fmt_qty(cantidad)} u'
        else:
            unidad_venta = item.get('conjunto_unidad_venta')
            unidad_base  = item.get('conjunto_unidad_base')
            short = (_CONJ_UNIDADES.get(unidad_venta, {}).get('short')
                     or _CONJ_UNIDADES.get(unidad_base, {}).get('short', ''))
            descripcion = f'{_fmt_qty(cantidad)} {short}'
        full = item.get('product_name', '')
        base = full.split('  ·  ', 1)[0] if '  ·  ' in full else full
        return f'{base}  ·  {descripcion}'

    def _refresh_cart_row_pricing(self, row, item):
        """Actualiza in-place las celdas Producto (col 0), Precio Unit. (col 2) y Subtotal (col 3).
        NO toca col 1 (spinbox cantidad) → preserva caret y foco mientras el cajero tipea."""
        if row >= self.cart_table.rowCount() or row >= len(self.cart):
            return
        from pos_system.ui.theme import COLORS as _T

        has_discount = item.get('discount_amount', 0) > 0
        # El badge "● PROMO" solo se muestra para descuentos automáticos.
        # Para precio editado manual sin promo, el strikethrough en la col
        # Precio Unit. ya alcanza — no spammeamos un badge redundante.
        has_promo_badge = has_discount and bool(
            item.get('promo_id') or item.get('discount_type')
        )
        promo_label = item.get('promo_label', '')
        name_text = item['product_name']
        orig = item.get('original_price', item['unit_price'])

        # ── Col 0: Producto (nombre + sub-línea promo si aplica) ──
        if has_promo_badge:
            disc_total = (orig - item['unit_price']) * item['quantity']
            w = QWidget()
            wl = QVBoxLayout(w); wl.setContentsMargins(12, 4, 8, 4); wl.setSpacing(2)
            n = QLabel(name_text)
            n.setStyleSheet(
                f"color:{_T['text']}; font-size:12px; font-weight:600;"
                f" background:transparent; border:none;"
            )
            tag = (promo_label or 'Promo').upper()[:24]
            sub = QLabel(
                f"<span style='color:{_T['accent']};'>● {tag}</span>"
                f"  <span style='color:{_T['text_muted']};'>·</span>"
                f"  <b style='color:{_T['accent']};font-family:\"JetBrains Mono\",Consolas,monospace;'>"
                f"-${disc_total:,.0f}</b>"
            )
            sub.setStyleSheet(f"font-size:10px; background:transparent; border:none;")
            sub.setToolTip(promo_label or 'Descuento aplicado')
            wl.addWidget(n); wl.addWidget(sub); wl.addStretch(1)
            self._poner_widget_en_celda(row, 0, w)
            self.cart_table.setItem(row, 0, QTableWidgetItem(''))
            self.cart_table.setRowHeight(row, 56)
        else:
            self._sacar_widget_de_celda(row, 0)
            name_item = QTableWidgetItem(name_text)
            name_item.setFont(QFont('Segoe UI', 10))
            name_item.setForeground(QColor(_T['text']))
            name_item.setToolTip(name_text)
            self.cart_table.setItem(row, 0, name_item)
            self.cart_table.setRowHeight(row, 44)

        # ── Col 2: Precio unitario ──
        if has_discount:
            self._sacar_widget_de_celda(row, 2)
            w2 = QWidget()
            wl2 = QVBoxLayout(w2); wl2.setContentsMargins(4, 4, 8, 4); wl2.setSpacing(0)
            wl2.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
            strike2 = QLabel(f"<s>${_fmt_money(orig)}</s>")
            strike2.setStyleSheet(
                f"color:{_T['text_dim']}; font-size:10px; background:transparent;"
                f" border:none; font-family:'JetBrains Mono', Consolas, monospace;"
            )
            strike2.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
            final2 = QLabel(f"${_fmt_money(item['unit_price'])}")
            final2.setStyleSheet(
                f"color:{_T['text']}; font-size:12px; font-weight:600; background:transparent;"
                f" border:none; font-family:'JetBrains Mono', Consolas, monospace;"
            )
            final2.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
            wl2.addWidget(strike2); wl2.addWidget(final2)
            w2.setAttribute(Qt.WA_TransparentForMouseEvents, True)
            self._poner_widget_en_celda(row, 2, w2)
            b2 = QTableWidgetItem('')
            b2.setToolTip('Clic para editar el precio unitario')
            self.cart_table.setItem(row, 2, b2)
        else:
            self._sacar_widget_de_celda(row, 2)
            price_item = QTableWidgetItem(f'${_fmt_money(item["unit_price"])}')
            price_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
            price_item.setFont(QFont('Consolas', 11))
            price_item.setForeground(QColor(_T['text']))
            price_item.setToolTip('Clic para editar el precio unitario')
            self.cart_table.setItem(row, 2, price_item)

        # ── Col 3: Subtotal (con tachado del precio original si hay descuento) ──
        if has_discount:
            orig_total = orig * item['quantity']
            self._sacar_widget_de_celda(row, 3)
            w = QWidget()
            wl = QVBoxLayout(w); wl.setContentsMargins(8, 4, 12, 4); wl.setSpacing(0)
            wl.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
            strike = QLabel(f"<s>${_fmt_money(orig_total)}</s>")
            strike.setStyleSheet(
                f"color:{_T['text_dim']}; font-size:10px; background:transparent;"
                f" border:none; font-family:'JetBrains Mono', Consolas, monospace;"
            )
            strike.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
            final = QLabel(f"${_fmt_money(item['subtotal'])}")
            final.setStyleSheet(
                f"color:{_T['accent']}; font-size:13px; font-weight:700; background:transparent;"
                f" border:none; font-family:'JetBrains Mono', Consolas, monospace;"
            )
            final.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
            wl.addWidget(strike); wl.addWidget(final)
            self._poner_widget_en_celda(row, 3, w)
            self.cart_table.setItem(row, 3, QTableWidgetItem(''))
        else:
            self._sacar_widget_de_celda(row, 3)
            sub_item = QTableWidgetItem(f'${_fmt_money(item["subtotal"])}')
            sub_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
            sub_item.setFont(QFont('Consolas', 11, QFont.Bold))
            sub_item.setForeground(QColor(_T['text']))
            self.cart_table.setItem(row, 3, sub_item)

        self._refresh_cart_totals(row)

    # ── Descuento con nombre (F6) ───────────────────────────────────────────
    def _open_descuento_dialog(self):
        """Descuento con nombre sobre el carrito: 'Jubilados', 'Docente'.

        Antes esto se hacía editando el precio a mano y el motivo se perdía. El
        nombre viaja hasta el ticket, la factura y los reportes.
        """
        if not self.cart:
            QMessageBox.information(self, 'Carrito vacío',
                                    'Agregá productos antes de poner un descuento.')
            return
        from pos_system.ui.descuento_dialog import DescuentoDialog
        dlg = DescuentoDialog(self, cart=self.cart, actual=self.descuento_manual)
        if dlg.exec_() != QDialog.Accepted or not dlg.resultado:
            return
        if dlg.resultado.get('quitar'):
            self.descuento_manual = None
        else:
            self.descuento_manual = dlg.resultado
        self.update_cart_display()

    def _descuento_filas_validas(self):
        """Índices del carrito alcanzados por el descuento, ya saneados.

        El carrito se puede editar después de aplicarlo: si se sacó un producto,
        su índice ya no existe y no puede arrastrar el cálculo.
        """
        d = self.descuento_manual
        if not d or not self.cart:
            return []
        filas = d.get('filas')
        if filas is None:
            return list(range(len(self.cart)))
        return [i for i in filas if 0 <= i < len(self.cart)]

    def _descuento_montos(self):
        """Cuánto descuenta cada renglón: {fila: monto}.

        El monto fijo se reparte proporcional al peso de cada renglón y el
        redondeo sobrante se le carga al último, así la suma de las líneas da
        exactamente el descuento y el ticket cierra al centavo.
        """
        d = self.descuento_manual
        filas = self._descuento_filas_validas()
        if not d or not filas:
            return {}

        base = sum(float(self.cart[i].get('subtotal') or 0) for i in filas)
        if base <= 0:
            return {}

        valor = float(d.get('valor') or 0)
        if valor <= 0:
            return {}

        if d.get('tipo') == 'porcentaje':
            pct = min(valor, 100.0) / 100.0
            return {i: round(float(self.cart[i].get('subtotal') or 0) * pct, 2)
                    for i in filas}

        total = min(valor, base)
        montos = {}
        acumulado = 0.0
        for n, i in enumerate(filas):
            if n == len(filas) - 1:
                montos[i] = round(total - acumulado, 2)
            else:
                parte = round(total * float(self.cart[i].get('subtotal') or 0) / base, 2)
                montos[i] = parte
                acumulado += parte
        return montos

    def _descuento_total(self):
        return round(sum(self._descuento_montos().values()), 2)

    def _actualizar_boton_descuento(self, monto=None):
        """El botón muestra el descuento puesto: sin esto no queda ningún rastro
        a la vista de que el ticket sale más barato y por qué."""
        btn = getattr(self, '_desc_btn', None)
        if btn is None:
            return
        from pos_system.ui.theme import COLORS as _T
        monto = self._descuento_total() if monto is None else monto
        nombre = (self.descuento_manual or {}).get('nombre') or ''
        if monto > 0 and nombre:
            btn.setText(f'F6   {nombre[:16]}   −${monto:,.2f}')
            btn.setStyleSheet(
                f"QPushButton {{ text-align:left; padding:4px 10px;"
                f" background:{_T['accent']}; color:#ffffff;"
                f" border:1.5px solid {_T['accent']}; border-radius:6px;"
                f" font-size:12px; font-weight:800; }}"
                f"QPushButton:hover {{ background:{_T['accent_hover']}; }}"
            )
        else:
            btn.setText('F6   Descuento')
            btn.setStyleSheet(
                f"QPushButton {{ text-align:left; padding:4px 10px;"
                f" background:{_T['accent_soft']}; color:{_T['accent']};"
                f" border:1.5px solid {_T['accent']}; border-radius:6px;"
                f" font-size:12px; font-weight:800; }}"
                f"QPushButton:hover {{ background:{_T['accent']}; color:#ffffff; }}"
            )

    def _cart_con_descuento(self):
        """Copia del carrito con el descuento ya aplicado a cada renglón.

        Es lo que se manda a cobrar: las líneas de la venta, el ticket y la
        factura tienen que mostrar el precio que realmente se cobró, no el de
        lista con una resta suelta al final.
        """
        montos = self._descuento_montos()
        if not montos:
            return list(self.cart)
        nombre = (self.descuento_manual or {}).get('nombre') or 'Descuento'
        salida = []
        for i, it in enumerate(self.cart):
            monto = montos.get(i, 0)
            if monto <= 0:
                salida.append(it)
                continue
            linea = dict(it)
            sub_previo = float(it.get('subtotal') or 0)
            qty = float(it.get('quantity') or 1) or 1
            nuevo_sub = max(0.0, round(sub_previo - monto, 2))
            if not linea.get('original_price'):
                linea['original_price'] = float(it.get('unit_price') or 0)
            linea['subtotal'] = nuevo_sub
            linea['unit_price'] = round(nuevo_sub / qty, 4)
            linea['discount_amount'] = round(float(it.get('discount_amount') or 0) + monto, 2)
            linea['discount_type'] = 'manual'
            linea['discount_value'] = float((self.descuento_manual or {}).get('valor') or 0)
            linea['descuento_nombre'] = nombre
            salida.append(linea)
        return salida

    def _refresh_cart_totals(self, row=None):
        """Light update: sólo subtotal de la fila y total global.
        NO reconstruye la tabla — preserva el spinbox con foco y texto intacto
        mientras el cajero sigue tipeando."""
        if row is not None and row < len(self.cart):
            item = self.cart[row]
            # Si la fila NO tiene cellWidget en col 2 (sin descuento), actualizamos el
            # text item simple. Si tiene widget (con descuento), no lo tocamos acá —
            # _refresh_cart_row_pricing ya lo manejó.
            if self.cart_table.cellWidget(row, 3) is None:
                sub_it = self.cart_table.item(row, 3)
                if sub_it:
                    sub_it.setText(f'${_fmt_money(item["subtotal"])}')
        # Total y contador
        if not self.cart:
            # El descuento y el presupuesto no sobreviven al carrito que los
            # motivó: la próxima venta no tiene nada que ver con ellos.
            self.descuento_manual = None
            self._pending_presupuesto_id = None
        desc_manual = self._descuento_total()
        self._actualizar_boton_descuento(desc_manual)
        total = round(sum(item['subtotal'] for item in self.cart) - desc_manual, 2)
        total_items = sum(float(item['quantity']) for item in self.cart)
        items_str = _fmt_qty(total_items)
        self.items_count_lbl.setText(f'{items_str} item{"s" if total_items != 1 else ""}')
        total_str = f'${total:,.2f}'
        font_size = 24 if len(total_str) <= 10 else (20 if len(total_str) <= 13 else 17)
        # "Ahorro" suma solo descuentos por promo real. Precios editados a
        # mano no entran — el cajero ya lo cambió a propósito.
        total_discount = sum(
            float(item.get('discount_amount') or 0)
            for item in self.cart
            if item.get('promo_id') or item.get('discount_type')
        )
        if desc_manual > 0:
            # El descuento con nombre va aparte y con su nombre: es el que hay
            # que poder explicarle al cliente y al dueño.
            _nom_desc = (self.descuento_manual or {}).get('nombre') or 'Descuento'
            self.total_amount_label.setText(
                f'<span style="font-size:12px;color:#a01616;font-weight:normal;">'
                f'{_nom_desc}: −${desc_manual:,.2f}</span><br>'
                f'<b style="color:#3d7a3a;font-size:{font_size}px;">{total_str}</b>'
            )
            self.total_amount_label.setTextFormat(Qt.RichText)
        elif total_discount > 0:
            self.total_amount_label.setText(
                f'<span style="font-size:12px;color:#3d7a3a;font-weight:normal;">'
                f'Ahorro: ${total_discount:,.2f}</span><br>'
                f'<b style="color:#3d7a3a;font-size:{font_size}px;">{total_str}</b>'
            )
            self.total_amount_label.setTextFormat(Qt.RichText)
        else:
            self.total_amount_label.setFont(QFont('Segoe UI', font_size, QFont.Bold))
            self.total_amount_label.setText(total_str)
            self.total_amount_label.setTextFormat(Qt.PlainText)
        try:
            self._update_change()
        except Exception:
            pass
        self._carrito_cambio()

    def remove_from_cart(self, row):
        if row < len(self.cart):
            del self.cart[row]
            self.update_cart_display()

    def _recompute_promo_for_new_base(self, item: dict, new_base: float) -> tuple:
        """Re-aplica la promo activa del item sobre un nuevo precio base.

        Soporta percentage, fixed, 2x1, nxm, bundle. Para 2x1/nxm/bundle
        busca la definición original de la promo (Firebase o BD local) por
        promo_id para conocer required/free/max. Si no la encuentra, cae a
        un cálculo conservador sin descuento.

        Returns: (unit_price_efectivo, discount_amount_total).
        """
        dtype = (item.get('discount_type') or '').strip()
        dvalue = float(item.get('discount_value') or 0)
        qty = int(item.get('quantity') or 1)
        promo_id = item.get('promo_id')
        new_base = float(new_base or 0)

        if not dtype or dvalue <= 0 or new_base <= 0 or qty <= 0:
            return new_base, 0.0

        # Percentage / fixed: cálculo directo sin necesidad de buscar la promo
        if dtype == 'percentage':
            pct = min(dvalue, 100.0)
            disc_per_unit = round(new_base * pct / 100, 2)
            eff = max(0.0, new_base - disc_per_unit)
            return eff, round(disc_per_unit * qty, 2)
        if dtype == 'fixed':
            disc_per_unit = min(dvalue, new_base)
            eff = max(0.0, new_base - disc_per_unit)
            return eff, round(disc_per_unit * qty, 2)

        # 2x1/nxm/bundle: buscar la promo origen para conocer required/free/max
        promo_local = None
        for p in (self._firebase_promos or []):
            if str(p.get('_id') or '') == str(promo_id or ''):
                req = int(p.get('cantidad_requerida') or 1)
                pays = int(p.get('cantidad_paga') or 1)
                promo_local = {
                    'promo_type':        p.get('tipo', dtype),
                    'discount_value':    float(p.get('valor') or dvalue),
                    'required_quantity': req,
                    'free_quantity':     max(0, req - pays),
                    'max_quantity':      int(p.get('cantidad_maxima') or 0),
                    'name':              p.get('nombre', ''),
                }
                break
        if promo_local is None:
            try:
                for p in (self.promo_model.get_active_for_product(item.get('product_id')) or []):
                    if str(p.get('id')) == str(promo_id or ''):
                        promo_local = p
                        break
            except Exception:
                promo_local = None

        if promo_local is None:
            return new_base, 0.0

        try:
            eff, disc_total, _label = Promotion.calculate_promo_for_cart_item(
                promo_local, qty, new_base
            )
            return float(eff), float(disc_total)
        except Exception:
            return new_base, 0.0

    def _base_for_target_eff(self, item: dict, target_eff: float) -> float:
        """Inverso de _recompute_promo_for_new_base: dado un efectivo objetivo,
        devuelve el precio base que produciría ese efectivo con la promo activa.

        Si la promo no admite inversa única (p.ej. bundle con units_out=0),
        devuelve el original_price actual del item como fallback.
        """
        dtype = (item.get('discount_type') or '').strip()
        dvalue = float(item.get('discount_value') or 0)
        qty = int(item.get('quantity') or 1)
        promo_id = item.get('promo_id')
        target_eff = float(target_eff or 0)

        if not dtype or dvalue <= 0 or qty <= 0 or target_eff < 0:
            return target_eff

        if dtype == 'percentage':
            pct = min(dvalue, 100.0)
            if pct >= 100.0:
                return target_eff
            return target_eff / (1.0 - pct / 100.0)
        if dtype == 'fixed':
            return target_eff + dvalue

        # 2x1/nxm/bundle: buscar la promo origen
        req = pays = max_q = 0
        dval_promo = dvalue
        ptype = dtype
        promo_found = False
        for p in (self._firebase_promos or []):
            if str(p.get('_id') or '') == str(promo_id or ''):
                req = int(p.get('cantidad_requerida') or 1)
                pays = int(p.get('cantidad_paga') or 1)
                max_q = int(p.get('cantidad_maxima') or 0)
                dval_promo = float(p.get('valor') or dvalue)
                ptype = p.get('tipo', dtype)
                promo_found = True
                break
        if not promo_found:
            try:
                for p in (self.promo_model.get_active_for_product(item.get('product_id')) or []):
                    if str(p.get('id')) == str(promo_id or ''):
                        req = int(p.get('required_quantity') or 1)
                        pays = req - int(p.get('free_quantity') or 0)
                        max_q = int(p.get('max_quantity') or 0)
                        dval_promo = float(p.get('discount_value') or dvalue)
                        ptype = p.get('promo_type', dtype)
                        promo_found = True
                        break
            except Exception:
                pass
        if not promo_found:
            return target_eff

        if ptype == '2x1':
            req, pays = 2, 1
        if req <= 0:
            return target_eff
        groups_natural = qty // req
        groups = groups_natural if max_q <= 0 else min(groups_natural, max_q)
        units_in_promo = groups * req
        units_out = qty - units_in_promo

        if ptype in ('2x1', 'nxm'):
            denom = groups * pays + units_out
            if denom <= 0:
                return target_eff
            return target_eff * qty / denom
        if ptype == 'bundle':
            if units_out > 0:
                return max(0.0, (target_eff * qty - groups * dval_promo) / units_out)
            return float(item.get('original_price') or target_eff)

        return target_eff

    def _on_cart_cell_clicked(self, row, col):
        """Click en col 2 (Precio Unit.) o col 3 (Subtotal) abre dialog para editar el precio."""
        if col not in (2, 3):
            return
        if row >= len(self.cart):
            return
        item = self.cart[row]
        current_price = item['unit_price']

        # Si el item tiene promo activa (% / fijo / 2x1 / nxm / bundle),
        # el spinbox edita el PRECIO BASE de catálogo. Al aplicar, la promo
        # se re-aplica al nuevo base y se recalcula el efectivo + descuento.
        has_active_promo = bool(
            (item.get('promo_id') or item.get('promo_label'))
            and (item.get('discount_type') or '')
            and float(item.get('discount_value') or 0) > 0
        )
        base_price = float(item.get('original_price') or current_price)
        initial_value = base_price if has_active_promo else current_price

        dialog = QDialog(self)
        dialog.setWindowTitle('Editar precio')
        dialog.setWindowFlags(dialog.windowFlags() & ~Qt.WindowContextHelpButtonHint)
        dialog.setFixedWidth(320)
        layout = QVBoxLayout(dialog)
        layout.setSpacing(12)
        layout.setContentsMargins(16, 16, 16, 16)

        if has_active_promo:
            promo_lbl_txt = item.get('promo_label', '') or 'promo'
            lbl = QLabel(
                f'<b>{item["product_name"]}</b>'
                f'<span style="color:#6f6a5d;font-size:11px;"> · {item.get("quantity", 1)} u.</span><br>'
                f'<span style="color:#c1521f;font-size:11px;">{promo_lbl_txt}</span>'
            )
        else:
            lbl = QLabel(
                f'<b>{item["product_name"]}</b><br>'
                f'<span style="color:#6f6a5d;font-size:11px;">Precio actual: ${current_price:,.0f}</span>'
            )
        lbl.setWordWrap(True)
        layout.addWidget(lbl)

        # Helper para construir un spinbox de precio con look consistente
        def _make_price_spin(initial: float) -> QDoubleSpinBox:
            sp = QDoubleSpinBox()
            sp.setMinimum(0)
            sp.setMaximum(99_999_999)
            sp.setDecimals(2)
            sp.setSingleStep(100)
            sp.setValue(initial)
            sp.setPrefix('$ ')
            try:
                from PyQt5.QtCore import QLocale
                _loc = QLocale(QLocale.Spanish, QLocale.Argentina)
                _loc.setNumberOptions(QLocale.RejectGroupSeparator)
                sp.setLocale(_loc)
            except Exception:
                pass
            sp.setFont(QFont('Segoe UI', 13, QFont.Bold))
            sp.setMinimumHeight(40)
            sp.setStyleSheet('QDoubleSpinBox { border: 2px solid #c1521f; border-radius: 6px; padding: 4px 8px; }')
            return sp

        if has_active_promo:
            # Dos campos sincronizados: precio base ↔ final con promo
            base_lbl = QLabel('Precio base (catálogo):')
            base_lbl.setStyleSheet('color:#5a5448;font-size:11px')
            layout.addWidget(base_lbl)
            price_spin = _make_price_spin(base_price)
            layout.addWidget(price_spin)

            eff_lbl = QLabel('Final por unidad (con promo):')
            eff_lbl.setStyleSheet('color:#5a5448;font-size:11px;margin-top:4px')
            layout.addWidget(eff_lbl)
            eff_spin = _make_price_spin(current_price)
            eff_spin.setStyleSheet(
                'QDoubleSpinBox { border: 2px solid #6b3fa0; border-radius: 6px; '
                'padding: 4px 8px; background: #faf5ff; color: #4a2c7a; }'
            )
            layout.addWidget(eff_spin)

            total_lbl = QLabel('')
            total_lbl.setStyleSheet('color:#1f5e2f;font-size:11px;margin-top:2px')
            layout.addWidget(total_lbl)

            def _refresh_total():
                eff = eff_spin.value()
                qty_ = int(item.get('quantity') or 1)
                base = price_spin.value()
                disc = max(0.0, (base - eff) * qty_)
                total_lbl.setText(
                    f'Subtotal: <b>${qty_ * eff:,.2f}</b>'
                    f'  ·  Ahorro: ${disc:,.2f}'
                )
            _refresh_total()

            # Sincronización bidireccional sin loops (signal blocker)
            syncing = {'lock': False}

            def _on_base_changed(val: float):
                if syncing['lock']:
                    return
                syncing['lock'] = True
                try:
                    eff_calc, _disc = self._recompute_promo_for_new_base(item, float(val))
                    eff_spin.setValue(round(float(eff_calc), 2))
                finally:
                    syncing['lock'] = False
                _refresh_total()

            def _on_eff_changed(val: float):
                if syncing['lock']:
                    return
                syncing['lock'] = True
                try:
                    new_base = self._base_for_target_eff(item, float(val))
                    price_spin.setValue(round(max(0.0, float(new_base)), 2))
                finally:
                    syncing['lock'] = False
                _refresh_total()

            price_spin.valueChanged.connect(_on_base_changed)
            eff_spin.valueChanged.connect(_on_eff_changed)

            # Foco inicial en el base, todo seleccionado
            if base_price <= 0:
                try:
                    price_spin.lineEdit().clear()
                except Exception:
                    pass
            else:
                price_spin.selectAll()
        else:
            price_spin = _make_price_spin(initial_value)
            price_spin.setMinimumHeight(44)
            if initial_value <= 0:
                try:
                    price_spin.lineEdit().clear()
                except Exception:
                    pass
            else:
                price_spin.selectAll()
            layout.addWidget(price_spin)

        obs_lbl = QLabel('Observación (opcional):')
        obs_lbl.setStyleSheet('color:#5a5448;font-size:11px;margin-top:4px')
        layout.addWidget(obs_lbl)
        obs_input = QTextEdit()
        obs_input.setPlainText(item.get('observation', '') or '')
        obs_input.setPlaceholderText('Ej: detalle, aclaración, nota del producto...')
        obs_input.setMaximumHeight(64)
        obs_input.setStyleSheet('QTextEdit { border: 1px solid #dcd6c8; border-radius: 6px; padding: 4px 6px; }')
        layout.addWidget(obs_input)

        btn_row = QHBoxLayout()
        cancel_btn = QPushButton('Cancelar')
        cancel_btn.setObjectName('btnSecondary')
        cancel_btn.clicked.connect(dialog.reject)
        ok_btn = QPushButton('Aplicar')
        ok_btn.setObjectName('btnPrimary')
        ok_btn.setDefault(True)
        ok_btn.clicked.connect(dialog.accept)
        btn_row.addWidget(cancel_btn)
        btn_row.addWidget(ok_btn)
        layout.addLayout(btn_row)

        if dialog.exec_() == QDialog.Accepted:
            new_price = price_spin.value()
            new_obs = obs_input.toPlainText().strip()
            changed = False
            if new_price != initial_value:
                if has_active_promo:
                    new_base = float(new_price)
                    eff_unit, disc_total = self._recompute_promo_for_new_base(item, new_base)
                    item['original_price'] = round(new_base, 2)
                    item['unit_price'] = round(eff_unit, 2)
                    item['discount_amount'] = round(disc_total, 2)
                    item['subtotal'] = round(item['quantity'] * eff_unit, 2)
                else:
                    item['original_price'] = item.get('original_price', current_price)
                    item['unit_price'] = new_price
                    # Sin promo activa: el typed es el efectivo. Si quedó por
                    # encima del original, no hay descuento.
                    disc = max(0.0, float(item['original_price']) - float(new_price))
                    item['discount_amount'] = round(disc, 2)
                    item['subtotal'] = round(item['quantity'] * new_price, 2)
                item['manual_price_override'] = True
                changed = True
            if new_obs != (item.get('observation', '') or ''):
                item['observation'] = new_obs
                changed = True
            if changed:
                self.update_cart_display()

    def generate_presupuesto(self):
        """Genera un PDF de presupuesto con los items del carrito.
        No descuenta stock ni crea venta."""
        if not self.cart:
            QMessageBox.warning(self, 'Carrito vacío',
                                'Agregá productos al carrito antes de generar un presupuesto.')
            return

        total = sum(item.get('subtotal', 0) for item in self.cart)
        items_count = sum(item.get('quantity', 0) for item in self.cart)

        pres_model = Presupuesto(self.db)

        dlg = PresupuestoDialog(
            self, total=total, items_count=items_count,
            sugerido_numero=pres_model.peek_next_numero()
        )
        if dlg.exec_() != QDialog.Accepted:
            return

        cajero_nombre = (
            self.current_user.get('full_name')
            or self.current_user.get('username', '')
        )
        pc_id = ''
        try:
            mw = self.get_main_window()
            pc_id = getattr(mw, 'pc_id', '') if mw else ''
        except Exception:
            pass

        items_for_pres = [{
            'product_id': it.get('product_id'),
            'product_name': it.get('product_name', ''),
            'quantity': it.get('quantity', 0),
            'unit_price': it.get('unit_price', 0),
        } for it in self.cart]

        try:
            pres = pres_model.create(
                items=items_for_pres,
                cliente_nombre=dlg.cliente_nombre,
                cliente_telefono=dlg.cliente_telefono,
                cliente_email=dlg.cliente_email,
                validez_dias=dlg.validez_dias,
                cajero_nombre=cajero_nombre,
                user_id=self.current_user.get('id'),
                pc_id=pc_id,
                notas=dlg.notas,
            )
        except Exception as e:
            logger.exception('Error creando presupuesto')
            QMessageBox.critical(self, 'Error',
                                 f'No se pudo crear el presupuesto:\n{e}')
            return

        # El carrito sigue cargado: si se cobra tal cual, la venta cierra este
        # presupuesto. Sin esto quedaba "pendiente" y convertirlo después
        # cobraba la misma mercadería otra vez (#347 y #348 del 15-10).
        self._pending_presupuesto_id = pres['id']

        # Generar PDF
        try:
            pdf_gen = PDFGenerator()
            pdf_path = pdf_gen.generate_presupuesto_a4(pres)
            pres_model.set_pdf_path(pres['id'], pdf_path)
        except Exception as e:
            logger.exception('Error generando PDF de presupuesto')
            QMessageBox.warning(self, 'Presupuesto creado',
                                f'El presupuesto P-{pres["numero"]:05d} se guardó '
                                f'pero falló la generación del PDF:\n{e}')
            return

        # Sync a Firebase (no bloqueante)
        try:
            from pos_system.utils.firebase_sync import get_firebase_sync
            fb = get_firebase_sync()
            if fb and hasattr(fb, 'upsert_presupuesto'):
                fb_id = fb.upsert_presupuesto(pres)
                if fb_id:
                    pres_model.set_firebase_id(pres['id'], fb_id)
        except Exception:
            logger.exception('Error sincronizando presupuesto a Firebase')

        # Abrir PDF
        self.open_pdf(pdf_path)

        QMessageBox.information(
            self, 'Presupuesto generado',
            f'Se generó el presupuesto <b>P-{pres["numero"]:05d}</b>\n\n'
            f'Total: ${pres["total"]:,.2f}\n'
            f'Válido hasta: {pres["fecha_validez"]}'
        )

    def clear_cart(self):
        if self._congelado:
            return
        if self.cart:
            reply = QMessageBox.question(
                self, 'Confirmar',
                'Desea limpiar el carrito?',
                QMessageBox.Yes | QMessageBox.No, QMessageBox.No
            )
            if reply == QMessageBox.Yes:
                self.cart = []
                self.descuento_manual = None
                self._pending_presupuesto_id = None
                self.update_cart_display()

    def complete_sale(self):
        from PyQt5.QtWidgets import QMessageBox
        # Mientras se confirma con la nube que la venta sigue siendo de esta
        # caja, un segundo F2 no arranca otro cobro.
        if getattr(self, '_reservando_cobro', False):
            return
        # Modo Fiado: el carrito no se cobra ahora, se anota a la cuenta del
        # cliente. El cobro (y el descuento de stock) pasa en la pestaña Fiados.
        if self._fiado_mode:
            if self.cart and not self._reservar_cobro_vivo():
                return
            try:
                self._cargar_al_fiado()
            finally:
                self._soltar_cobro_vivo()
            return
        if not self.cart:
            QMessageBox.warning(self, 'Carrito vacio', 'Agregue productos al carrito antes de facturar')
            return

        # Modo Varios 2: todos los items son is_varios_2 → flujo exclusivo factura AFIP
        if all(it.get('is_varios_2') for it in self.cart):
            if not self._reservar_cobro_vivo():
                return
            try:
                self._emit_factura_varios_2()
            finally:
                self._soltar_cobro_vivo()
            return

        current_register = self.cash_register_model.get_current()
        if not current_register:
            QMessageBox.warning(self, 'Caja cerrada',
                                'Debe abrir la caja antes de realizar ventas.\n\nVaya a la seccion de Caja.')
            return

        # Conjuntos: lo que no se puede descontar no se cobra, y si el stock ya
        # no alcanza el cajero lo sabe antes de cobrar, no después.
        if not self._conjuntos_listos_para_cobrar():
            return

        # La venta queda marcada "cobrando": ninguna otra caja la puede traer
        # mientras está abierta la pantalla de cobro.
        if not self._reservar_cobro_vivo():
            return
        try:
            self._cobrar_y_registrar()
        finally:
            self._soltar_cobro_vivo()

    def _datos_para_promo_pago(self, lineas):
        """Por renglón: con qué se puede reconocer el producto (refs) y su
        rubro, para las promos por medio de pago. None en lo que no es un
        producto del catálogo (Varios, productos madre)."""
        datos = []
        for it in lineas:
            pid = it.get('product_id')
            if not pid or it.get('is_varios') or it.get('is_varios_2') or it.get('is_mp'):
                datos.append(None)
                continue
            try:
                prod = self.product_model.get_by_id(int(pid))
            except Exception:
                prod = None
            if not prod:
                datos.append(None)
                continue
            datos.append({'refs': self._promo_refs_for(prod),
                          'rubro': prod.get('rubro') or ''})
        return datos

    def _cobrar_y_registrar(self):
        """Pantalla de cobro, venta, factura o ticket. La llama complete_sale
        con el carrito ya revisado."""
        # El descuento con nombre se aplica sobre las líneas antes de cobrar: la
        # venta, el ticket y la factura tienen que mostrar el precio que se
        # cobró de verdad, no el de lista con una resta suelta al final.
        cart_cobro = self._cart_con_descuento()
        desc_manual_monto = self._descuento_total()
        desc_manual_nombre = (self.descuento_manual or {}).get('nombre') or ''
        total = sum(item['subtotal'] for item in cart_cobro)

        # Abrir dialogo de pago. Las promos que dependen del medio de pago
        # (ej. "10% en Juguetería pagando en efectivo o transferencia") se
        # resuelven ahí adentro: el total cambia según lo que se elija.
        promos_pago = [p for p in (self._firebase_promos or [])
                       if p.get('activo', True) and _promo_es_por_pago(p)]
        extra_pago = {}
        if promos_pago:
            extra_pago = {'promos_pago': promos_pago,
                          'datos_pago': self._datos_para_promo_pago(cart_cobro)}
        dialog = PaymentDialog(self, total=total, cart=cart_cobro, **extra_pago)
        if dialog.exec_() != QDialog.Accepted:
            return
        desc_pago_monto, desc_pago_detalle = 0.0, ''
        if promos_pago:
            # Lo que se cobra es lo que quedó en la pantalla de cobro.
            cart_cobro = dialog.cart
            total = dialog.total
            desc_pago_monto = dialog.descuento_pago_monto
            desc_pago_detalle = dialog.descuento_pago_detalle

        payment_type = dialog.payment_type
        cash_received = dialog.cash_received
        change_given = dialog.change_given
        transfer_amount = getattr(dialog, 'transfer_amount', 0.0) or 0.0
        selected_profile = dialog.selected_profile
        selected_cliente = dialog.selected_cliente
        payment_subtype = dialog.payment_subtype
        nota_factura = dialog.nota_factura

        # Resolver nombre del cajero: el de turno, o el que empezó la venta si
        # vino de otra caja (se cobra a su nombre).
        turno_nombre = self._cart_cajero_fijo or (
            self.current_user.get('turno_nombre')
            or self.current_user.get('full_name')
            or self.current_user.get('username', '')
        )

        # El nombre del descuento va en la nota de la factura: ARCA recibe solo
        # totales, así que es la única forma de que quede escrito el por qué.
        if desc_manual_nombre and desc_manual_monto > 0:
            detalle_desc = f'Descuento {desc_manual_nombre}: -${desc_manual_monto:,.2f}'
            nota_factura = f'{nota_factura} · {detalle_desc}'.strip(' ·') if nota_factura else detalle_desc
        if desc_pago_detalle and desc_pago_monto > 0:
            nota_factura = (f'{nota_factura} · {desc_pago_detalle}'.strip(' ·')
                            if nota_factura else desc_pago_detalle)

        sale_data = {
            'total_amount':    total,
            'payment_type':    payment_type,
            'payment_subtype': payment_subtype,
            'cash_received':   cash_received,
            'change_given':    change_given,
            'transfer_amount': transfer_amount,
            'items':           cart_cobro,
            'user_id':         self.current_user.get('id'),
            'turno_nombre':    turno_nombre,
            'discount':        desc_manual_monto,
            'descuento_nombre': desc_manual_nombre,
        }

        sale_id = None
        try:
            sale_id = self.sale_model.create(sale_data)
            if sale_id:
                sale = self.sale_model.get_by_id(sale_id)

                # ── Cerrar presupuesto si la venta se originó de uno ──
                pres_id = getattr(self, '_pending_presupuesto_id', None)
                if pres_id:
                    try:
                        Presupuesto(self.db).set_estado(int(pres_id), 'convertido', venta_id=sale_id)
                        # Sync a Firebase
                        try:
                            from pos_system.utils.firebase_sync import get_firebase_sync
                            fb = get_firebase_sync()
                            if fb and hasattr(fb, 'upsert_presupuesto'):
                                pres = Presupuesto(self.db).get_by_id(int(pres_id))
                                if pres:
                                    fb.upsert_presupuesto(pres)
                        except Exception:
                            logger.exception('Sync presupuesto convertido falló')
                    except Exception:
                        logger.exception(f'No se pudo marcar presupuesto {pres_id} como convertido')
                    finally:
                        self._pending_presupuesto_id = None

                # ── Persistir observaciones de items (incluye VARIOS) ──
                # Mira tanto 'observation' (items normales editados desde el carrito)
                # como 'pending_observation' (items VARIOS creados via VariosItemDialog).
                # Antes el VARIOS creaba su obs en _add_varios_item con sale_id=None →
                # quedaba huerfana en Firestore. Ahora se crea acá con el sale_id real.
                try:
                    def _obs_text(it):
                        return (it.get('observation') or it.get('pending_observation') or '').strip()
                    items_with_obs = [it for it in self.cart if _obs_text(it)]
                    if items_with_obs:
                        from pos_system.models.observation import Observation
                        from pos_system.utils.firebase_sync import get_firebase_sync, now_ar, _get_pc_id
                        obs_model = Observation(self.db)
                        u = self.current_user or {}
                        # Firma el cajero DE TURNO (igual que la venta), no el
                        # usuario logueado: casi siempre se entra como admin.
                        uname = self._cajero_de_la_venta()
                        pc = _get_pc_id()
                        created_at = now_ar().strftime('%Y-%m-%d %H:%M:%S')
                        fb = get_firebase_sync()
                        for it in items_with_obs:
                            obs_raw = _obs_text(it)
                            prefix = 'Varios' if it.get('is_varios') else (it.get('product_name', 'Item'))
                            # Para items normales: "[Producto] obs". Para VARIOS: "[Varios] nombre: obs"
                            if it.get('is_varios'):
                                text = f"[Varios] {it.get('product_name', 'Item')}: {obs_raw}"
                            else:
                                text = f"[{prefix}] {obs_raw}"
                            obs_id = obs_model.create(
                                text=text, context='sale',
                                sale_id=sale_id, sale_item_id=None,
                                created_by_id=u.get('id'),
                                created_by_name=str(uname), pc_id=pc
                            )
                            if fb:
                                fb.sync_observation(obs_id, {
                                    'text': text, 'context': 'sale',
                                    'sale_id': sale_id,
                                    'created_by_id': u.get('id'),
                                    'created_by_name': str(uname),
                                    'pc_id': pc, 'created_at': created_at,
                                }, db_manager=self.db)
                except Exception as _e:
                    import logging as _log
                    _log.getLogger(__name__).warning(f"No se pudieron guardar observaciones de items: {_e}")

                # ── Firebase: subir venta automáticamente si hay caja abierta ──
                sale['username']     = turno_nombre
                sale['turno_nombre'] = turno_nombre
                sale['cajero']       = turno_nombre
                self._upload_sale_to_firebase(sale)

                # ── Factura ARCA si el usuario eligió un perfil en el cobro ──────
                if selected_profile:
                    from pos_system.ui.factura_dialog import FacturaDialog
                    auto_virt = (payment_type == 'transfer')
                    fac_dlg = FacturaDialog(
                        self, sale=sale, auto_virtual=auto_virt,
                        perfil=selected_profile, cliente_data=selected_cliente,
                        notas=nota_factura
                    )
                    accepted = fac_dlg.exec_() == QDialog.Accepted

                    if accepted and fac_dlg.pdf_path:
                        resp = QMessageBox.question(
                            self, 'Imprimir',
                            'Desea abrir/imprimir la factura?',
                            QMessageBox.Yes | QMessageBox.No,
                            QMessageBox.Yes
                        )
                        if resp == QMessageBox.Yes:
                            self.open_pdf(fac_dlg.pdf_path)
                else:
                    # Venta sin AFIP: ofrecer ticket de compra no fiscal
                    resp = QMessageBox.question(
                        self, 'Ticket de compra',
                        'Generar ticket de compra?',
                        QMessageBox.Yes | QMessageBox.No,
                        QMessageBox.No
                    )
                    if resp == QMessageBox.Yes:
                        try:
                            cli_name = ''
                            if selected_cliente:
                                cli_name = (selected_cliente.get('razon_social')
                                            or selected_cliente.get('nombre')
                                            or '').strip()
                            # Impresión nativa Qt (QPrinter + QPrintDialog) — no
                            # depende de visor PDF instalado; abre el diálogo de
                            # impresión de Windows directamente. Reemplaza el
                            # flujo viejo (PDF via Chrome headless → os.startfile)
                            # que en algunas PCs abría el ticket en el browser.
                            from pos_system.utils.ticket_printer import imprimir_ticket_no_fiscal
                            imprimir_ticket_no_fiscal(
                                sale,
                                parent=self,
                                cajero_name=turno_nombre,
                                cliente_name=cli_name or 'Consumidor Final',
                            )
                        except Exception as e:
                            QMessageBox.warning(
                                self, 'Ticket',
                                f'No se pudo imprimir el ticket: {e}'
                            )

                self.cart = []
                self.descuento_manual = None
                self.update_cart_display()
                self.reset_category_filter()

                main_window = self.get_main_window()
                if main_window:
                    main_window.refresh_all_views()
            else:
                QMessageBox.critical(self, 'Error', 'No se pudo registrar la venta')

        except Exception as e:
            logger.exception('complete_sale')
            if not sale_id:
                QMessageBox.critical(self, 'Error', f'Error al registrar la venta: {str(e)}')
                return
            # La venta YA quedó guardada y el error vino después (factura,
            # ticket, presupuesto). Con el carrito lleno y un "Error al
            # registrar" el cajero la vuelve a cobrar: se vacía y se dice claro.
            self.cart = []
            self.descuento_manual = None
            self._pending_presupuesto_id = None
            self.update_cart_display()
            QMessageBox.warning(
                self, 'Venta registrada',
                f'La venta #{sale_id} quedó registrada y cobrada.\n\n'
                f'Falló un paso posterior: {e}\n\n'
                'No la vuelvas a cobrar. Si faltó la factura o el ticket, '
                'sacala desde el Historial de ventas.'
            )
            main_window = self.get_main_window()
            if main_window:
                main_window.refresh_all_views()


    def _upload_sale_to_firebase(self, sale: dict):
        """Sube la venta a Firebase en hilo de fondo, solo si hay una caja abierta."""
        import threading
        import logging as _log

        def _do():
            try:
                # Solo subir si hay caja abierta
                caja = self.db.get_current_cash_register()
                if not caja or caja.get('status') != 'open':
                    _log.getLogger(__name__).debug(
                        "Firebase: venta no subida — no hay caja abierta."
                    )
                    return

                from pos_system.utils.firebase_sync import get_firebase_sync
                fb = get_firebase_sync()
                if not fb or not fb.enabled:
                    return

                # Agregar cash_register_id al documento de Firebase
                sale_with_caja = dict(sale)
                sale_with_caja['cash_register_id'] = caja.get('id')

                subio = fb.sync_sale(sale_with_caja, esperar=True)
                subio = fb.sync_sale_detail_by_day(sale_with_caja, db_manager=self.db, esperar=True) and subio
                if not subio:
                    # Queda firebase_synced=0: la cola offline la sube después
                    # con su stock. Empujar el stock acá y otra vez allá lo
                    # descontaría dos veces.
                    _log.getLogger(__name__).warning(
                        f"Firebase: venta #{sale.get('id')} sin subir; queda para la cola offline.")
                    return
                # Propagar stock actualizado (ya descontado en SQLite) a Firebase
                try:
                    fb.sync_stock_after_sale(sale_with_caja.get('items') or [], self.db)
                except Exception as _se:
                    _log.getLogger(__name__).warning(f"Firebase stock post-venta: {_se}")
                # Marcar la venta como subida (la cola offline la ignora a partir de acá).
                try:
                    self.db.execute_update(
                        "UPDATE sales SET firebase_synced=1 WHERE id=?",
                        (sale.get('id'),)
                    )
                except Exception as _me:
                    _log.getLogger(__name__).warning(f"firebase_synced mark: {_me}")
                _log.getLogger(__name__).info(
                    f"Firebase: Venta #{sale.get('id')} subida (caja #{caja.get('id')})."
                )
            except Exception as e:
                import logging
                logging.getLogger(__name__).warning(f"Firebase upload venta: {e}")
                # Falló — queda firebase_synced=0 y el worker la reintenta.

        threading.Thread(target=_do, daemon=True).start()

    # ── Item "Varios" (producto libre con observación opcional) ──
    def _add_varios_item(self):
        if any(it.get('is_varios_2') for it in self.cart):
            QMessageBox.warning(
                self, 'Carrito en modo Varios 2',
                'El carrito tiene items "Varios 2" (solo factura AFIP).\n'
                'No se pueden mezclar con items normales.'
            )
            return
        dlg = VariosItemDialog(self)
        if dlg.exec_() != QDialog.Accepted:
            return

        name       = dlg.product_name
        unit_price = dlg.unit_price
        qty        = dlg.qty
        obs_text   = dlg.observation

        # Agregar al carrito como item "suelto" (product_id = None).
        # El back-end maneja este item en la venta; el stock no se toca porque
        # no hay product_id en productos/inventario.
        cart_item = {
            'product_id':      0,  # sentinel "Varios" (ver db_manager.py)
            'product_name':    name,
            'quantity':        qty,
            'unit_price':      float(unit_price),
            'original_price':  float(unit_price),
            'discount_type':   None,
            'discount_value':  0,
            'discount_amount': 0,
            'promo_id':        None,
            'promo_label':     '',
            'subtotal':        round(float(unit_price) * qty, 2),
            'max_stock':       9999,
            'category':        'Varios',
            'is_varios':       True,
            'pending_observation': obs_text,
        }
        if self._encolar_si_congelado('linea', cart_item):
            return
        self.cart.append(cart_item)
        self.update_cart_display()
        # Nota: la observación NO se crea acá — quedaría con sale_id=None
        # (huérfana). El linker en complete_sale() la persiste con el sale_id
        # correcto leyendo it['pending_observation'].

    # ── Item "Varios 2" (SOLO factura AFIP, no afecta caja/ventas/historial) ──
    def _add_varios_2_item(self):
        # No mezclar con items normales: si hay algo que no es varios_2, avisar.
        has_normal = any(not it.get('is_varios_2') for it in self.cart)
        if has_normal:
            QMessageBox.warning(
                self, 'Varios 2 exclusivo',
                'El carrito tiene items normales.\n\n'
                '"Varios 2" emite factura AFIP directa y no registra venta,\n'
                'por eso no se puede mezclar con items que sí se venden.\n\n'
                'Cobrá primero los items actuales o limpiá el carrito.'
            )
            return

        # Mini-dialog custom: campo arranca VACÍO (no con 0,00 default).
        unit_price = self._ask_varios2_amount()
        if unit_price is None or unit_price <= 0:
            return

        cart_item = {
            'product_id':      0,
            'product_name':    'Varios 2',
            'quantity':        1,
            'unit_price':      float(unit_price),
            'original_price':  float(unit_price),
            'discount_type':   None,
            'discount_value':  0,
            'discount_amount': 0,
            'promo_id':        None,
            'promo_label':     '',
            'subtotal':        round(float(unit_price), 2),
            'max_stock':       9999,
            'category':        'Varios 2',
            'is_varios_2':     True,
        }
        if self._encolar_si_congelado('linea', cart_item):
            return
        self.cart.append(cart_item)
        self.update_cart_display()

    def _ask_varios2_amount(self):
        """Mini-dialog para pedir el monto de Varios 2 con campo vacío inicial."""
        from PyQt5.QtGui import QDoubleValidator
        from pos_system.ui.theme import COLORS as _C
        dlg = QDialog(self)
        dlg.setWindowTitle('Varios 2 — Solo Factura AFIP')
        dlg.setWindowFlags(dlg.windowFlags() & ~Qt.WindowContextHelpButtonHint)
        dlg.setFixedWidth(340)
        dlg.setStyleSheet(f"QDialog {{ background:{_C['bg']}; }}")
        lay = QVBoxLayout(dlg)
        lay.setContentsMargins(20, 20, 20, 16)
        lay.setSpacing(12)

        lbl = QLabel('Monto a facturar')
        lbl.setStyleSheet(
            f"color:{_C['text_muted']}; font-size:10px; font-weight:700;"
            f" letter-spacing:0.5px; background:transparent; border:none;"
        )
        lay.addWidget(lbl)

        inp = QLineEdit()
        inp.setPlaceholderText('Ej: 5000')
        inp.setMinimumHeight(46)
        inp.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
        inp.setStyleSheet(
            f"QLineEdit {{ background:{_C['surface']}; border:2px solid {_C['accent']};"
            f" border-radius:8px; padding:6px 14px; color:{_C['text']};"
            f" font-size:20px; font-weight:700;"
            f" font-family:'Consolas','JetBrains Mono',monospace; }}"
        )
        v = QDoubleValidator(0.0, 99_999_999.0, 2, dlg)
        v.setNotation(QDoubleValidator.StandardNotation)
        inp.setValidator(v)
        lay.addWidget(inp)

        btn_row = QHBoxLayout(); btn_row.setSpacing(8)
        cancel = QPushButton('Cancelar')
        cancel.setMinimumHeight(36)
        cancel.setStyleSheet(
            f"QPushButton {{ background:{_C['surface']}; color:{_C['text']};"
            f" border:1px solid {_C['border']}; border-radius:6px; padding:6px 18px; font-weight:600; }}"
            f"QPushButton:hover {{ background:{_C['surface_alt']}; }}"
        )
        cancel.clicked.connect(dlg.reject)
        ok = QPushButton('Agregar')
        ok.setMinimumHeight(36)
        ok.setDefault(True)
        ok.setStyleSheet(
            f"QPushButton {{ background:{_C['accent']}; color:white;"
            f" border:none; border-radius:6px; padding:6px 22px; font-weight:700; }}"
            f"QPushButton:hover {{ background:{_C['accent_hover']}; }}"
        )
        ok.clicked.connect(dlg.accept)
        btn_row.addStretch(1); btn_row.addWidget(cancel); btn_row.addWidget(ok)
        lay.addLayout(btn_row)

        inp.setFocus()
        if dlg.exec_() != QDialog.Accepted:
            return None
        txt = inp.text().strip().replace(',', '.')
        if not txt:
            return None
        try:
            return float(txt)
        except ValueError:
            return None

    def _emit_factura_varios_2(self):
        """Flujo exclusivo para items Varios 2: factura AFIP directa,
        sin crear venta, sin tocar caja/historial/control total."""
        from PyQt5.QtWidgets import QMessageBox, QInputDialog
        from pos_system.ui.factura_dialog import FacturaDialog
        from pos_system.ui.cliente_perfil_dialog import ClientePerfilDialog

        # Cargar perfiles ARCA activos
        perfiles = self.db.execute_query(
            "SELECT * FROM perfiles_facturacion WHERE activo=1 ORDER BY nombre ASC"
        ) or []
        if not perfiles:
            QMessageBox.warning(
                self, 'Sin perfil ARCA',
                'No hay perfiles de facturación cargados.\n'
                'Creá uno en Fiscal → Perfiles ARCA.'
            )
            return

        if len(perfiles) == 1:
            perfil = perfiles[0]
        else:
            nombres = [f"{p['nombre']} — CUIT {p.get('cuit', '')}" for p in perfiles]
            choice, ok = QInputDialog.getItem(
                self, 'Perfil ARCA',
                'Seleccioná el emisor para facturar:',
                nombres, 0, False
            )
            if not ok:
                return
            perfil = perfiles[nombres.index(choice)]

        # Cliente opcional (por defecto Consumidor Final)
        cliente_data = None
        reply = QMessageBox.question(
            self, 'Cliente',
            '¿Facturar a Consumidor Final?\n(No = elegir cliente cargado)',
            QMessageBox.Yes | QMessageBox.No, QMessageBox.Yes
        )
        if reply == QMessageBox.No:
            dlg_cli = ClientePerfilDialog(self)
            if dlg_cli.exec_() == QDialog.Accepted and dlg_cli.selected_cliente:
                cliente_data = dlg_cli.selected_cliente

        total = sum(it['subtotal'] for it in self.cart)
        synthetic_sale = {
            'id':            None,
            'items':         list(self.cart),
            'total_amount':  total,
            'payment_type':  'cash',
            'payment_subtype': 'Efectivo',
            'is_varios_2':   True,
        }

        fac_dlg = FacturaDialog(
            self, sale=synthetic_sale, auto_virtual=False,
            perfil=perfil, cliente_data=cliente_data, notas=''
        )
        fac_dlg.es_varios_2 = True
        accepted = fac_dlg.exec_() == QDialog.Accepted

        if accepted and fac_dlg.pdf_path:
            resp = QMessageBox.question(
                self, 'Factura emitida',
                f'Factura Varios 2 emitida por ${total:,.2f}\n'
                '(no se registró venta ni movimiento de caja).\n\n'
                '¿Abrir el PDF?',
                QMessageBox.Yes | QMessageBox.No, QMessageBox.Yes
            )
            if resp == QMessageBox.Yes:
                self.open_pdf(fac_dlg.pdf_path)

            self.cart = []
            self.descuento_manual = None
            self.update_cart_display()
            self.reset_category_filter()


class SpotlightDialog(QDialog):
    """Búsqueda rápida estilo Spotlight: overlay flotante, input + lista + atajos.

    Reemplaza el ProductSearchDialog antiguo (fullscreen) con una experiencia
    minimalista al estilo del mockup PosNew.
    """
    product_selected = pyqtSignal(dict)
    # Atajo desde el globo de stock: (producto, accion) para abrir el diálogo de
    # venta con la variante/variedad ya elegida, sin pasar por la selección.
    variant_selected = pyqtSignal(dict, dict)

    def __init__(self, parent=None, db=None, initial_text=''):
        from PyQt5.QtWidgets import QApplication, QGraphicsDropShadowEffect
        from PyQt5.QtGui import QColor
        super().__init__(parent)
        self.db = db
        self._results = []
        self._resumenes = []          # stock_resumen() paralelo a _results
        self._hover_chip_row = -1     # fila cuya píldora tiene el mouse encima
        self._popover_row = -1        # fila del globo abierto (sigue marcada)
        self._popover = None
        self._popover_producto = None  # producto del globo abierto
        self.setWindowFlags(Qt.Dialog | Qt.FramelessWindowHint)
        self.setModal(True)
        self.setAttribute(Qt.WA_TranslucentBackground, True)

        from pos_system.ui.theme import COLORS as _C

        screen = QApplication.primaryScreen().availableGeometry()
        w = min(640, int(screen.width() * 0.55))
        h = 480
        self.setFixedWidth(w + 40)
        self.resize(w + 40, h + 40)
        self.move(
            screen.x() + (screen.width()  - (w + 40)) // 2,
            screen.y() + (screen.height() - (h + 40)) // 2,
        )

        self._search_timer = QTimer(self)
        self._search_timer.setSingleShot(True)
        self._search_timer.setInterval(220)
        self._search_timer.timeout.connect(self._do_search)

        # Globo de stock: se abre con un respiro para que barrer la lista con el
        # mouse no dispare un popup por fila, y se cierra con otro para poder
        # entrar en él sin que se escape.
        self._popover_open_timer = QTimer(self)
        self._popover_open_timer.setSingleShot(True)
        self._popover_open_timer.setInterval(180)
        self._popover_open_timer.timeout.connect(self._open_stock_popover)
        self._popover_close_timer = QTimer(self)
        self._popover_close_timer.setSingleShot(True)
        self._popover_close_timer.setInterval(220)
        self._popover_close_timer.timeout.connect(self._close_stock_popover)

        self._build_ui()

        # Sombra alrededor del frame interno
        try:
            shadow = QGraphicsDropShadowEffect(self)
            shadow.setBlurRadius(40)
            shadow.setOffset(0, 6)
            shadow.setColor(QColor(0, 0, 0, 90))
            self._shell.setGraphicsEffect(shadow)
        except Exception:
            pass

        if initial_text:
            # setText dispara textChanged → _on_text → _search_timer.start();
            # cancelamos ese debounce y buscamos al toque para abrir el diálogo
            # con resultados ya visibles (sin esperar 220ms).
            self.search_input.setText(initial_text)
            self._search_timer.stop()
        self._do_search()

    def _build_ui(self):
        from pos_system.ui.theme import COLORS as _C
        # Layout exterior con margen para que la sombra del shell sea visible
        wrap = QVBoxLayout(self)
        wrap.setContentsMargins(20, 20, 20, 20)
        wrap.setSpacing(0)

        # Shell (frame interno con borde y radius — donde se aplica la sombra)
        self._shell = QFrame()
        self._shell.setStyleSheet(
            f"QFrame {{ background:{_C['surface']}; border:1px solid {_C['border']};"
            f" border-radius:12px; }}"
        )
        wrap.addWidget(self._shell)

        outer = QVBoxLayout(self._shell)
        outer.setContentsMargins(0, 0, 0, 0)
        outer.setSpacing(0)

        # ── Bar superior: lupa + input + Esc chip ──
        bar = QFrame()
        bar.setStyleSheet(
            f"QFrame {{ border:none; border-bottom:1px solid {_C['border']};"
            f" background:{_C['bg']};"
            f" border-top-left-radius:12px; border-top-right-radius:12px; }}"
        )
        bar_l = QHBoxLayout(bar); bar_l.setContentsMargins(14, 14, 14, 14); bar_l.setSpacing(10)

        icon = QLabel('⌕')
        icon.setStyleSheet(
            f"color:{_C['text_muted']}; font-size:18px; background:transparent; border:none;"
        )
        bar_l.addWidget(icon)

        self.search_input = QLineEdit()
        self.search_input.setPlaceholderText('Código, nombre, categoría…')
        self.search_input.setStyleSheet(
            f"QLineEdit {{ border:none; background:transparent; font-size:16px;"
            f" color:{_C['text']}; padding:2px; }}"
        )
        f = QFont('Segoe UI', 13)
        self.search_input.setFont(f)
        self.search_input.textChanged.connect(self._on_text)
        self.search_input.installEventFilter(self)
        bar_l.addWidget(self.search_input, 1)

        esc = QPushButton('Esc')
        esc.setCursor(Qt.PointingHandCursor)
        esc.setStyleSheet(
            f"QPushButton {{ background:{_C['surface_alt']}; border:1px solid {_C['border']};"
            f" border-radius:4px; padding:4px 10px; color:{_C['text_muted']};"
            f" font-family:'JetBrains Mono', Consolas, monospace; font-size:10px;"
            f" font-weight:600; min-height:18px; }}"
            f"QPushButton:hover {{ background:{_C['border_soft']}; color:{_C['text']}; }}"
        )
        esc.clicked.connect(self.reject)
        bar_l.addWidget(esc)

        outer.addWidget(bar)

        # ── Lista de resultados ──
        self.list = QListWidget()
        self.list.setStyleSheet(
            f"QListWidget {{ border:none; background:{_C['surface']};"
            f" outline:none; font-size:13px; }}"
            f"QListWidget::item {{ padding:0; border-bottom:1px solid {_C['border_soft']}; }}"
            f"QListWidget::item:selected {{ background:{_C['accent_soft']}; color:{_C['text']};"
            f" border-left:3px solid {_C['accent']}; }}"
            f"QListWidget::item:hover:!selected {{ background:{_C['surface_alt']}; }}"
        )
        # Solo doubleClicked — itemActivated también dispararía con Enter del list,
        # pero ya manejamos Enter en eventFilter del input. Evita doble-add.
        self.list.itemDoubleClicked.connect(self._on_pick)
        # Hover sobre la píldora de stock → globo con el detalle.
        self.list.setMouseTracking(True)
        self.list.viewport().setMouseTracking(True)
        self.list.viewport().installEventFilter(self)
        self.list.verticalScrollBar().valueChanged.connect(self._close_stock_popover)
        outer.addWidget(self.list, 1)

        # ── Footer con atajos ──
        ft = QFrame()
        ft.setStyleSheet(
            f"QFrame {{ background:{_C['bg']}; border:none;"
            f" border-top:1px solid {_C['border']};"
            f" border-bottom-left-radius:12px; border-bottom-right-radius:12px; }}"
        )
        ft_l = QHBoxLayout(ft); ft_l.setContentsMargins(14, 8, 14, 8); ft_l.setSpacing(14)
        for keys, label in [('↑↓', 'navegar'), ('↵', 'agregar'), ('Esc', 'cerrar')]:
            chip = QLabel(keys)
            chip.setStyleSheet(
                f"background:{_C['surface']}; border:1px solid {_C['border']};"
                f" border-radius:3px; padding:2px 6px; color:{_C['text_muted']};"
                f" font-family:'JetBrains Mono', Consolas, monospace; font-size:10px;"
            )
            lbl = QLabel(label)
            lbl.setStyleSheet(f"color:{_C['text_muted']}; font-size:11px; background:transparent;")
            ft_l.addWidget(chip); ft_l.addWidget(lbl)
        ft_l.addStretch(1)
        pista = QLabel('mouse sobre el stock → detalle')
        pista.setStyleSheet(f"color:{_C['text_muted']}; font-size:10px; background:transparent;")
        ft_l.addWidget(pista)
        outer.addWidget(ft)

    def _on_text(self, _):
        self._search_timer.start()

    def _do_search(self):
        """Búsqueda multi-palabra sobre el catálogo en memoria, idéntica a
        la webapp (catalogo.js fuzzyMatch): AND de substrings normalizados
        sobre nombre/código/categoría/rubro/descripción/firebase_id.
        Si no hay matches, intenta fuzzy con tolerancia a typos.
        """
        text = self.search_input.text().strip()
        sales_view = self.parent()

        # Reusar cache normalizado del padre (warm) en vez de releer la DB
        cache, haystacks, fuzzy_fn, norm_fn = [], [], None, None
        if sales_view is not None:
            try:
                ensure = getattr(sales_view, '_ensure_catalog_cache', None)
                if ensure:
                    ensure()
                cache = getattr(sales_view, '_catalog_cache', None) or []
                haystacks = getattr(sales_view, '_catalog_haystack', None) or []
                fuzzy_fn = getattr(sales_view, '_fuzzy_typo_search', None)
                norm_fn = getattr(sales_view, '_norm_search', None)
            except Exception:
                cache, haystacks = [], []

        if cache and norm_fn is not None and len(haystacks) == len(cache):
            words = [w for w in norm_fn(text).split() if w] if text else []
            if not words:
                # Sin texto: mostrar primeros 200 (favoritos primero por orden del cache)
                results = [p for p in cache if p.get('id', 0) > 0][:200]
            else:
                results = [
                    cache[i] for i, hs in enumerate(haystacks)
                    if all(w in hs for w in words) and cache[i].get('id', 0) > 0
                ]
                # Fallback fuzzy (typos) sólo si AND no encontró nada
                if not results and fuzzy_fn is not None:
                    try:
                        results = [r for r in fuzzy_fn(text, limit=200)
                                   if r.get('id', 0) > 0]
                    except Exception:
                        pass
                results = results[:200]
        else:
            # Fallback legacy si no hay parent o cache (no debería pasar en POS real)
            try:
                from pos_system.models.product import Product
                pm = Product(self.db)
                results = pm.get_all(search=text) if text else pm.get_all()
            except Exception:
                results = []
            results = [r for r in results if r.get('id', 0) > 0][:200]

        # Lo que se compra en dólares, al precio de hoy. Este es el buscador
        # que usa el cajero: si mostrara el último precio en pesos que bajó del
        # catálogo, elegiría un producto viendo un número y el carrito le
        # pondría otro.
        _dolar_spot = _get_cotizacion().valor()
        if _dolar_spot:
            results = [
                _convertir_usd(p, _dolar_spot) if _es_usd(p) else p
                for p in results
            ]

        # Lo que hay arriba, lo que no hay abajo. El orden dentro de cada grupo
        # se mantiene (favoritos y alfabético del cache), así que la lista sigue
        # siendo predecible: sólo se hunden los que no sirven para vender.
        tidx = build_target_index(results, self.db) if getattr(self, 'db', None) else {}
        pares = [(p, stock_resumen(p, getattr(self, 'db', None), tidx)) for p in results]
        pares.sort(key=lambda t: 0 if t[1]['disponible'] > 0 else 1)

        self._results   = [p for p, _ in pares]
        self._resumenes = [r for _, r in pares]
        self._close_stock_popover()
        self._render()

    def _render(self):
        """Render simple usando QListWidgetItem.setText con HTML embebido.
        Evita el problema visual de cellWidget que no respeta selection-background.
        """
        from pos_system.ui.theme import COLORS as _C
        from PyQt5.QtGui import QFontMetrics
        self.list.clear()
        chip_fm = QFontMetrics(QFont('Segoe UI', 8, QFont.Bold))
        for i, p in enumerate(self._results):
            cat = p.get('category') or 'Sin categoría'
            is_mp   = bool(p.get('is_mp'))
            mp_kind = p.get('mp_kind') or ''
            resumen = (self._resumenes[i] if i < len(self._resumenes)
                       else {'disponible': 0, 'chip': '', 'titulo': '', 'filas': []})
            barcode = p.get('barcode') or ''
            if is_mp and mp_kind == 'madre':
                price_txt = '—'
            else:
                price_txt = f"${p.get('price', 0):,.0f}"
            # Solo el ícono ◆ (sin la palabra "MADRE"); el fondo violeta + barra
            # lateral ya identifican que es un producto madre.
            if is_mp and mp_kind == 'madre':
                line1 = f"◆  {p.get('name', '—')}"
            else:
                line1 = f"{p.get('name', '—')}"
            # El stock ya no va en el subtítulo: vive en la píldora de la derecha,
            # que además abre el detalle al pasarle el mouse por encima.
            sub = f"{barcode}  ·  {cat}"
            chip_txt = resumen['chip']
            item = QListWidgetItem()
            item.setData(Qt.UserRole, p)
            item.setData(Qt.UserRole + 1, line1)
            item.setData(Qt.UserRole + 2, sub)
            item.setData(Qt.UserRole + 3, price_txt)
            item.setData(Qt.UserRole + 4, mp_kind if is_mp else '')  # marca para el delegate
            item.setData(Qt.UserRole + 5, chip_txt)
            item.setData(Qt.UserRole + 6, chip_fm.width(chip_txt) + 18)
            item.setData(Qt.UserRole + 7, float(resumen['disponible']))
            item.setSizeHint(QSize(0, 56))
            self.list.addItem(item)
        # Custom paint via delegate
        if not hasattr(self, '_delegate_set'):
            from PyQt5.QtWidgets import QStyledItemDelegate, QStyle
            from PyQt5.QtGui import QPalette, QPen, QPainter
            spotlight_self = self
            class _Delegate(QStyledItemDelegate):
                def paint(self, painter, option, index):
                    p_data = index.data(Qt.UserRole + 1) or ''
                    sub = index.data(Qt.UserRole + 2) or ''
                    price = index.data(Qt.UserRole + 3) or ''
                    mp_kind = index.data(Qt.UserRole + 4) or ''
                    is_mp = bool(mp_kind)
                    r = option.rect
                    selected = bool(option.state & QStyle.State_Selected)
                    hover = bool(option.state & QStyle.State_MouseOver)
                    painter.save()
                    # Productos Madre (mp_*): fondo violeta para diferenciar del catálogo plano.
                    # Madres con tono más intenso, hojas más suave. Selected/hover overrides.
                    if selected:
                        bg = QColor(_C['accent_soft'])
                    elif hover:
                        bg = QColor('#ede9fe' if mp_kind == 'madre' else '#f5f3ff') if is_mp else QColor(_C['surface_alt'])
                    elif is_mp:
                        bg = QColor('#ede9fe' if mp_kind == 'madre' else '#f5f3ff')
                    else:
                        bg = QColor(_C['surface'])
                    painter.fillRect(r, bg)
                    if selected:
                        painter.fillRect(r.x(), r.y(), 3, r.height(), QColor(_C['accent']))
                    elif is_mp:
                        # Barrita lateral violeta para reforzar identidad mp_*
                        painter.fillRect(r.x(), r.y(), 3, r.height(), QColor('#7c3aed'))
                    # Bottom border
                    painter.setPen(QPen(QColor(_C['border_soft']), 1))
                    painter.drawLine(r.x(), r.y() + r.height() - 1, r.x() + r.width(), r.y() + r.height() - 1)
                    chip_txt   = index.data(Qt.UserRole + 5) or ''
                    chip_w     = int(index.data(Qt.UserRole + 6) or 0)
                    disponible = float(index.data(Qt.UserRole + 7) or 0)
                    # El bloque derecho (precio arriba, stock abajo) se reserva
                    # entero para que un nombre largo nunca lo pise.
                    reserva = max(120, chip_w + 30)
                    # Texto nombre
                    f1 = QFont('Segoe UI', 10, QFont.Bold)
                    painter.setFont(f1)
                    painter.setPen(QColor('#5b21b6' if is_mp else _C['text']))
                    name_rect = r.adjusted(16, 8, -reserva, -28)
                    painter.drawText(
                        name_rect, Qt.AlignLeft | Qt.AlignTop,
                        QFontMetrics(f1).elidedText(p_data, Qt.ElideRight, name_rect.width())
                    )
                    # Sub
                    f2 = QFont('Consolas', 9)
                    painter.setFont(f2)
                    painter.setPen(QColor(_C['text_muted']))
                    sub_rect = r.adjusted(16, 30, -reserva, -8)
                    painter.drawText(
                        sub_rect, Qt.AlignLeft | Qt.AlignTop,
                        QFontMetrics(f2).elidedText(sub, Qt.ElideRight, sub_rect.width())
                    )
                    # Precio (arriba a la derecha)
                    f3 = QFont('Consolas', 11, QFont.Bold)
                    painter.setFont(f3)
                    painter.setPen(QColor(_C['text']))
                    price_rect = r.adjusted(0, 8, -16, 0)
                    painter.drawText(price_rect, Qt.AlignRight | Qt.AlignTop, price)
                    # Píldora de stock (abajo a la derecha) — el disparador del
                    # globo de detalle. Verde = hay, rojo = no hay, azul = servicio.
                    if chip_txt:
                        if disponible == float('inf'):
                            c_bg, c_fg, c_bd = '#eff6ff', '#1d4ed8', '#bfdbfe'
                        elif disponible > 0:
                            c_bg, c_fg, c_bd = '#ecfdf5', '#15803d', '#bbf7d0'
                        else:
                            c_bg, c_fg, c_bd = '#fef2f2', '#b91c1c', '#fecaca'
                        chip_r = spotlight_self._chip_rect(r, chip_w)
                        # La píldora queda marcada mientras su globo está abierto,
                        # aunque el mouse ya se haya movido adentro del globo.
                        hovered = index.row() in (spotlight_self._hover_chip_row,
                                                  spotlight_self._popover_row)
                        painter.setRenderHint(QPainter.Antialiasing, True)
                        painter.setPen(QPen(QColor(c_fg if hovered else c_bd), 1))
                        painter.setBrush(QColor(c_bg))
                        painter.drawRoundedRect(chip_r, 9, 9)
                        painter.setFont(QFont('Segoe UI', 8, QFont.Bold))
                        painter.setPen(QColor(c_fg))
                        painter.drawText(chip_r, Qt.AlignCenter, chip_txt)
                    painter.restore()
            self.list.setItemDelegate(_Delegate(self.list))
            self._delegate_set = True
        if self._results:
            self.list.setCurrentRow(0)

    def _on_pick(self, item):
        # Guard: evitar doble emisión por doble-click + activated
        if getattr(self, '_picking', False):
            return
        if not item:
            return
        p = item.data(Qt.UserRole)
        if not p:
            return
        self._picking = True
        self.product_selected.emit(p)
        self.accept()

    # ── Píldora de stock + globo de detalle ──────────────────────────────
    def _chip_rect(self, row_rect, chip_w):
        """Rectángulo de la píldora dentro de una fila. Lo comparten el dibujo
        y la detección del mouse, así que no pueden desincronizarse."""
        from PyQt5.QtCore import QRect
        h = 18
        return QRect(row_rect.right() - 14 - chip_w,
                     row_rect.y() + row_rect.height() - 9 - h,
                     chip_w, h)

    def _row_under_chip(self, pos):
        """Fila cuya píldora está bajo `pos` (viewport). -1 si ninguna."""
        idx = self.list.indexAt(pos)
        if not idx.isValid():
            return -1
        item = self.list.item(idx.row())
        if item is None or not (item.data(Qt.UserRole + 5) or ''):
            return -1
        chip_w = int(item.data(Qt.UserRole + 6) or 0)
        # Margen generoso: apuntar a una píldora de 18px de alto es incómodo.
        rect = self._chip_rect(self.list.visualRect(idx), chip_w).adjusted(-6, -6, 6, 6)
        return idx.row() if rect.contains(pos) else -1

    def _on_list_hover(self, pos):
        row = self._row_under_chip(pos)
        if row == self._hover_chip_row:
            return
        self._hover_chip_row = row
        self.list.viewport().update()
        if row < 0:
            self._popover_open_timer.stop()
            self._popover_close_timer.start()
        else:
            self._popover_close_timer.stop()
            self._popover_open_timer.start()

    def _open_stock_popover(self):
        row = self._hover_chip_row
        if row < 0 or row >= len(self._resumenes):
            return
        resumen = self._resumenes[row]
        producto = self._results[row] if row < len(self._results) else {}
        if self._popover is None:
            self._popover = _StockPopover(self)
            self._popover.mouse_entered.connect(self._popover_close_timer.stop)
            self._popover.mouse_left.connect(self._popover_close_timer.start)
            self._popover.dismissed.connect(self._close_stock_popover)
            self._popover.fila_activada.connect(self._on_variante_elegida)
        self._popover_producto = producto
        self._popover.cargar(
            titulo=str(producto.get('name') or resumen.get('titulo') or 'Stock'),
            subtitulo=resumen.get('titulo') or '',
            chip=resumen.get('chip') or '',
            filas=resumen.get('filas') or [],
        )
        # Anclado a la izquierda de la píldora, sin salirse del diálogo.
        item = self.list.item(row)
        if item is None:
            return
        chip_w = int(item.data(Qt.UserRole + 6) or 0)
        chip_r = self._chip_rect(self.list.visualItemRect(item), chip_w)
        anchor = self.list.viewport().mapTo(self, chip_r.topLeft())
        pop = self._popover
        pop.adjustSize()
        x = max(14, anchor.x() - pop.width() - 10)
        y = min(max(14, anchor.y() - pop.height() // 2),
                self.height() - pop.height() - 14)
        pop.move(x, y)
        pop.show()
        pop.raise_()
        self._popover_row = row
        self.list.viewport().update()

    def _close_stock_popover(self):
        self._popover_open_timer.stop()
        self._popover_close_timer.stop()
        if self._popover_row != -1:
            self._popover_row = -1
            self.list.viewport().update()
        if self._popover is not None and self._popover.isVisible():
            self._popover.hide()
            self.search_input.setFocus()

    def _on_variante_elegida(self, accion):
        """Atajo: clic en una fila del globo → cerrar el buscador y abrir el
        diálogo de venta con esa variante/variedad ya elegida."""
        if getattr(self, '_picking', False):
            return
        producto = getattr(self, '_popover_producto', None)
        if not producto or not accion:
            return
        self._picking = True
        self._close_stock_popover()
        self.variant_selected.emit(producto, accion)
        self.accept()

    def eventFilter(self, obj, event):
        from PyQt5.QtCore import QEvent
        # El filtro ya puede recibir eventos mientras _build_ui está a mitad de
        # camino: la lista todavía no existe.
        lista = getattr(self, 'list', None)
        if lista is not None and obj is lista.viewport():
            if event.type() == QEvent.MouseMove:
                self._on_list_hover(event.pos())
            elif event.type() == QEvent.Leave:
                self._hover_chip_row = -1
                self._popover_open_timer.stop()
                self._popover_close_timer.start()
        if obj is self.search_input and event.type() == QEvent.KeyPress:
            key = event.key()
            if key in (Qt.Key_Down, Qt.Key_Up):
                row = self.list.currentRow()
                if key == Qt.Key_Down:
                    row = min(row + 1, self.list.count() - 1)
                else:
                    row = max(row - 1, 0)
                if row >= 0:
                    self.list.setCurrentRow(row)
                return True
            if key in (Qt.Key_Return, Qt.Key_Enter):
                self._on_pick(self.list.currentItem())
                return True
            if key == Qt.Key_Escape:
                self.reject()
                return True
        return super().eventFilter(obj, event)

    def keyPressEvent(self, event):
        if event.key() == Qt.Key_Escape:
            # Con el globo abierto, Esc lo cierra primero: nadie espera perder
            # la búsqueda entera por cerrar un detalle.
            if self._popover is not None and self._popover.isVisible():
                self._close_stock_popover()
                return
            self.reject()
            return
        super().keyPressEvent(event)


class _FilaStock(QFrame):
    """Una fila del globo de stock: etiqueta + disponibilidad.

    Pinta el hover a mano en vez de con `QFrame:hover`, porque con los QLabel
    hijos adentro el pseudo-estado no se ve y el cajero no sabía sobre cuál
    variante estaba parado. Si la fila tiene acción, el clic la vende directo.
    """
    activada = pyqtSignal()

    def __init__(self, etiqueta, valor, accion, colores, parent=None):
        super().__init__(parent)
        self._C = colores
        self._accion = accion
        self._hover = False
        self.setAttribute(Qt.WA_StyledBackground, True)

        h = QHBoxLayout(self)
        h.setContentsMargins(8, 6, 8, 6)
        h.setSpacing(10)
        self._lbl = QLabel(str(etiqueta))
        self._lbl.setWordWrap(True)
        self._val = QLabel(str(valor))
        self._val.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
        for w in (self._lbl, self._val):
            w.setAttribute(Qt.WA_TransparentForMouseEvents, True)
        h.addWidget(self._lbl, 1)
        h.addWidget(self._val, 0)

        if accion:
            self.setCursor(Qt.PointingHandCursor)
            self.setToolTip('Vender esta — abre el diálogo en la cantidad')
        self._pintar()

    def _pintar(self):
        _C = self._C
        activo = self._hover and self._accion is not None
        self.setStyleSheet(
            f"QFrame {{ background:{_C['accent_soft'] if activo else 'transparent'};"
            f" border:none; border-left:3px solid "
            f"{_C['accent'] if activo else 'transparent'};"
            f" border-bottom:1px solid {_C['border_soft']}; }}"
        )
        self._lbl.setStyleSheet(
            f"color:{_C['accent'] if activo else _C['text']}; font-size:11px;"
            f" font-weight:{700 if activo else 400};"
            f" background:transparent; border:none;"
        )
        self._val.setStyleSheet(
            f"color:{_C['text'] if activo else _C['text_muted']}; font-size:11px;"
            f" background:transparent; border:none;"
            f" font-family:'Consolas','JetBrains Mono',monospace;"
        )

    def enterEvent(self, event):
        self._hover = True
        self._pintar()
        super().enterEvent(event)

    def leaveEvent(self, event):
        self._hover = False
        self._pintar()
        super().leaveEvent(event)

    def mouseReleaseEvent(self, event):
        if self._accion and event.button() == Qt.LeftButton and self.rect().contains(event.pos()):
            self.activada.emit()
        super().mouseReleaseEvent(event)


class _StockPopover(QFrame):
    """Globo con el desglose de stock de un producto del buscador.

    Se abre al pasar el mouse por la píldora de stock y evita tener que entrar
    al producto para saber si hay. Cuando el desglose es largo (un producto
    madre con muchas variantes) suma un campo de filtro: al entrar el mouse al
    globo, el foco pasa ahí y se puede tipear sin cerrar nada.
    """
    mouse_entered = pyqtSignal()
    mouse_left    = pyqtSignal()
    dismissed     = pyqtSignal()
    fila_activada = pyqtSignal(dict)   # click en una variante → venderla ya

    CON_FILTRO_DESDE = 7

    def __init__(self, parent=None):
        super().__init__(parent)
        from PyQt5.QtWidgets import QGraphicsDropShadowEffect
        from pos_system.ui.theme import COLORS as _C
        self._C = _C
        self._filas = []
        self.setObjectName('stockPopover')
        self.setStyleSheet(
            f"QFrame#stockPopover {{ background:{_C['surface']};"
            f" border:1px solid {_C['border']}; border-radius:10px; }}"
        )
        self.setFixedWidth(320)
        self.setAttribute(Qt.WA_ShowWithoutActivating, True)

        v = QVBoxLayout(self)
        v.setContentsMargins(14, 12, 14, 12)
        v.setSpacing(8)

        self._titulo = QLabel('')
        self._titulo.setWordWrap(True)
        self._titulo.setStyleSheet(
            f"color:{_C['text']}; font-size:12px; font-weight:700;"
            f" background:transparent; border:none;"
        )
        v.addWidget(self._titulo)

        self._subtitulo = QLabel('')
        self._subtitulo.setStyleSheet(
            f"color:{_C['text_muted']}; font-size:10px; background:transparent;"
            f" border:none; font-family:'Consolas','JetBrains Mono',monospace;"
        )
        v.addWidget(self._subtitulo)

        self._filtro = QLineEdit()
        self._filtro.setPlaceholderText('Buscar…')
        self._filtro.setStyleSheet(
            f"QLineEdit {{ background:{_C['bg']}; border:1px solid {_C['border']};"
            f" border-radius:6px; padding:5px 8px; font-size:11px; color:{_C['text']}; }}"
            f"QLineEdit:focus {{ border-color:{_C['accent']}; }}"
        )
        self._filtro.textChanged.connect(self._aplicar_filtro)
        self._filtro.installEventFilter(self)
        v.addWidget(self._filtro)

        self._scroll = QScrollArea()
        self._scroll.setWidgetResizable(True)
        self._scroll.setFrameShape(QFrame.NoFrame)
        self._scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        self._scroll.setStyleSheet('QScrollArea { background:transparent; border:none; }')
        self._cuerpo = QWidget()
        self._cuerpo.setStyleSheet('background:transparent;')
        self._cuerpo_lay = QVBoxLayout(self._cuerpo)
        self._cuerpo_lay.setContentsMargins(0, 0, 0, 0)
        self._cuerpo_lay.setSpacing(0)
        self._cuerpo_lay.addStretch(1)
        self._scroll.setWidget(self._cuerpo)
        v.addWidget(self._scroll)

        self._vacio = QLabel('')
        self._vacio.setStyleSheet(
            f"color:{_C['text_muted']}; font-size:11px; background:transparent; border:none;"
        )
        self._vacio.setWordWrap(True)
        v.addWidget(self._vacio)

        self._pie = QLabel('Clic en una para venderla directo')
        self._pie.setStyleSheet(
            f"color:{_C['text_muted']}; font-size:10px; background:transparent; border:none;"
        )
        v.addWidget(self._pie)

        try:
            sombra = QGraphicsDropShadowEffect(self)
            sombra.setBlurRadius(26)
            sombra.setOffset(0, 4)
            sombra.setColor(QColor(0, 0, 0, 80))
            self.setGraphicsEffect(sombra)
        except Exception:
            pass

    def cargar(self, titulo, subtitulo, chip, filas):
        self._titulo.setText(titulo)
        self._subtitulo.setText(f'{subtitulo} · {chip}'.strip(' ·') if subtitulo else chip)

        while self._cuerpo_lay.count() > 1:
            w = self._cuerpo_lay.takeAt(0).widget()
            if w is not None:
                w.deleteLater()
        self._filas = []
        clickeables = 0

        for f in filas:
            etiqueta = f.get('label') or ''
            valor    = f.get('valor') or ''
            accion   = f.get('accion')
            fila = self._construir_fila(etiqueta, valor, accion)
            self._cuerpo_lay.insertWidget(self._cuerpo_lay.count() - 1, fila)
            self._filas.append((f'{etiqueta} {valor}'.lower(), fila))
            if accion:
                clickeables += 1

        con_filtro = len(filas) >= self.CON_FILTRO_DESDE
        self._filtro.setVisible(con_filtro)
        self._filtro.clear()
        self._scroll.setVisible(bool(filas))
        self._vacio.setVisible(not filas)
        if not filas:
            self._vacio.setText('Sin desglose: el número de la píldora es el stock.')
        self._pie.setVisible(bool(clickeables))

        alto = min(230, max(46, len(filas) * 32 + 6))
        self._scroll.setFixedHeight(alto if filas else 0)

    def _construir_fila(self, etiqueta, valor, accion=None):
        fila = _FilaStock(etiqueta, valor, accion, self._C)
        if accion:
            fila.activada.connect(lambda a=accion: self.fila_activada.emit(a))
        return fila

    def _aplicar_filtro(self, texto):
        palabras = [p for p in str(texto or '').lower().split() if p]
        for hay, fila in self._filas:
            fila.setVisible(all(p in hay for p in palabras))

    def enterEvent(self, event):
        self.mouse_entered.emit()
        if self._filtro.isVisible():
            self._filtro.setFocus()
        super().enterEvent(event)

    def leaveEvent(self, event):
        # Qt manda Leave al pasar el mouse a un hijo (una fila, el filtro, la
        # barra de scroll). Sin este chequeo el globo se cerraba justo cuando
        # el cajero iba a clickear una variante.
        from PyQt5.QtGui import QCursor
        bajo_el_mouse = QApplication.widgetAt(QCursor.pos())
        if bajo_el_mouse is None or not (bajo_el_mouse is self
                                         or self.isAncestorOf(bajo_el_mouse)):
            self.mouse_left.emit()
        super().leaveEvent(event)

    def eventFilter(self, obj, event):
        from PyQt5.QtCore import QEvent
        if obj is self._filtro and event.type() == QEvent.KeyPress:
            if event.key() == Qt.Key_Escape:
                self.dismissed.emit()
                return True
        return super().eventFilter(obj, event)


class PromosQuickDialog(QDialog):
    """Dialog rápido de promociones activas. Click en una promo → emite product_chosen
    con el product_id para que el caller lo agregue al carrito.

    Replica el mockup PromoDialog: cards con nombre + condición + descuento.
    """
    product_chosen = pyqtSignal(int, int)  # (product_id, cantidad_a_agregar)

    def __init__(self, parent=None, firebase_promos=None):
        super().__init__(parent)
        self.fb_promos = firebase_promos or []
        self._db = getattr(parent, 'db', None)
        self._product_model = getattr(parent, 'product_model', None)
        self.setWindowTitle('Promociones')
        self.setModal(True)
        self.setMinimumWidth(560)
        self._build_ui()

    def _build_ui(self):
        from pos_system.ui.theme import COLORS as _C
        self.setStyleSheet(f"QDialog {{ background:{_C['bg']}; }}")
        outer = QVBoxLayout(self)
        outer.setContentsMargins(0, 0, 0, 0)
        outer.setSpacing(0)

        # Header
        hdr = QFrame()
        hdr.setStyleSheet(f"QFrame {{ background:{_C['surface']}; border-bottom:1px solid {_C['border_soft']}; }}")
        h_lay = QHBoxLayout(hdr); h_lay.setContentsMargins(20, 14, 14, 14); h_lay.setSpacing(12)
        title_box = QVBoxLayout(); title_box.setSpacing(2)
        t = QLabel('Aplicar promoción'); t.setStyleSheet(
            f"color:{_C['text']}; font-size:14px; font-weight:700; background:transparent; border:none;")
        s = QLabel('Promos activas hoy'); s.setStyleSheet(
            f"color:{_C['text_muted']}; font-size:11px; background:transparent; border:none;"
            f" font-family:'Consolas','JetBrains Mono',monospace;")
        title_box.addWidget(t); title_box.addWidget(s)
        h_lay.addLayout(title_box, 1)
        close = QPushButton('×'); close.setFixedSize(28, 28); close.setCursor(Qt.PointingHandCursor)
        close.setStyleSheet(
            f"QPushButton {{ background:{_C['surface_alt']}; border:1px solid {_C['border_soft']};"
            f" border-radius:14px; color:{_C['text_muted']}; font-size:16px; font-weight:700; }}"
            f"QPushButton:hover {{ background:{_C['border_soft']}; }}")
        close.clicked.connect(self.reject)
        h_lay.addWidget(close)
        outer.addWidget(hdr)

        # Body con scroll de promos
        body = QFrame(); body.setStyleSheet(f"background:{_C['bg']};")
        b_lay = QVBoxLayout(body); b_lay.setContentsMargins(20, 16, 20, 16); b_lay.setSpacing(8)

        promos = self._gather_promos()
        if not promos:
            empty = QLabel('No hay promociones activas en este momento.')
            empty.setStyleSheet(
                f"color:{_C['text_muted']}; font-size:13px; padding:30px; background:transparent;")
            empty.setAlignment(Qt.AlignCenter)
            b_lay.addWidget(empty)
        else:
            for p in promos:
                b_lay.addWidget(self._build_promo_card(p))
        b_lay.addStretch(1)
        outer.addWidget(body, 1)

        # Footer
        ft = QFrame(); ft.setStyleSheet(
            f"QFrame {{ background:{_C['surface']}; border-top:1px solid {_C['border_soft']}; }}")
        ft_l = QHBoxLayout(ft); ft_l.setContentsMargins(20, 12, 20, 12)
        ft_l.addStretch(1)
        cancel = QPushButton('Cerrar')
        cancel.setMinimumHeight(36); cancel.setCursor(Qt.PointingHandCursor)
        cancel.setStyleSheet(
            f"QPushButton {{ background:{_C['surface']}; color:{_C['text']};"
            f" border:1px solid {_C['border']}; border-radius:6px; padding:6px 18px; font-weight:600; }}"
            f"QPushButton:hover {{ background:{_C['surface_alt']}; }}")
        cancel.clicked.connect(self.reject)
        ft_l.addWidget(cancel)
        outer.addWidget(ft)

    def _gather_promos(self):
        """Combina promos de Firebase + descuentos locales en una lista uniforme.
        Cada item incluye 'qty_min' = cantidad a agregar al carrito al activar la promo.
        """
        out = []
        for fb in self.fb_promos or []:
            if not fb.get('activo', True):
                continue
            tipo = fb.get('tipo', '')
            valor = fb.get('valor', 0)
            cant_min = int(fb.get('cantidad_minima') or 1)
            cant_req = int(fb.get('cantidad_requerida') or cant_min)
            qty_min = max(cant_min, cant_req, 1)
            if tipo == 'percentage':
                desc = f"-{valor:.0f}%"
            elif tipo == 'fixed':
                desc = f"-${valor:,.0f}"
            elif tipo in ('2x1', 'nxm'):
                paga = fb.get('cantidad_paga') or (cant_req - 1)
                desc = f"{cant_req}x{paga}"
                qty_min = cant_req
            else:
                desc = '-'
            # Refs candidatas: productos (parent) + producto_id de cada variante
            refs_join = list(fb.get('productos') or [])
            for v in (fb.get('variantes') or []):
                if isinstance(v, dict) and v.get('producto_id'):
                    refs_join.append(v['producto_id'])
            aviso = ''
            if fb.get('rubros') or _promo_es_por_pago(fb):
                aviso = f'{self._fmt_cond_firebase(fb)}.\n\nSe aplica sola, no hay que cargarla.'
                if _promo_es_por_pago(fb):
                    aviso += ' El descuento aparece en la pantalla de Cobrar al elegir el medio de pago.'
            out.append({
                'name': fb.get('nombre', 'Promo'),
                'cond': self._fmt_cond_firebase(fb),
                'desc': desc,
                'product_id': None if fb.get('rubros') else self._first_product_id(refs_join),
                'qty_min': qty_min,
                'source': 'firebase',
                'aviso': aviso,
            })
        # Productos con descuento local
        try:
            if self._db:
                rows = self._db.execute_query(
                    "SELECT id, name, price, discount_type, discount_value FROM products "
                    "WHERE discount_type IS NOT NULL AND discount_value > 0 AND id != 0 LIMIT 30"
                ) or []
                for r in rows:
                    dt = (r.get('discount_type') or '')
                    dv = float(r.get('discount_value') or 0)
                    if dt == 'percentage':
                        desc = f"-{dv:.0f}%"
                    elif dt == 'fixed':
                        desc = f"-${dv:,.0f}"
                    else:
                        continue
                    out.append({
                        'name': r.get('name'),
                        'cond': f"Cualquier cantidad · ${r.get('price', 0):,.0f}",
                        'desc': desc,
                        'product_id': r.get('id'),
                        'qty_min': 1,
                        'source': 'local',
                    })
        except Exception:
            pass
        return out

    def _fmt_cond_firebase(self, fb):
        cond = self._fmt_alcance_firebase(fb)
        medios = _texto_medios_pago(fb)
        return f'{cond} · pagando en {medios}' if medios else cond

    def _fmt_alcance_firebase(self, fb):
        prods = fb.get('productos') or []
        variantes = fb.get('variantes') or []
        rubros = [str(r) for r in (fb.get('rubros') or []) if r]
        if rubros:
            return 'Todo ' + (f'el rubro {rubros[0]}' if len(rubros) == 1
                              else 'los rubros ' + ', '.join(rubros))
        total = len(prods) + len(variantes)
        if total == 0:
            return 'Sin productos asociados'
        # Mostrar primera entrada como ejemplo. Si es variante, "Producto · Color".
        first_label = ''
        try:
            if prods:
                first_id = str(prods[0])
                row = self._db.execute_query(
                    "SELECT name FROM products WHERE firebase_id=? OR barcode=? OR CAST(id AS TEXT)=? LIMIT 1",
                    (first_id, first_id, first_id)
                ) if self._db else None
                if row:
                    first_label = row[0].get('name', '') or first_id
                else:
                    first_label = first_id
            elif variantes and isinstance(variantes[0], dict):
                v = variantes[0]
                pid = str(v.get('producto_id') or '')
                color = str(v.get('color') or '')
                row = self._db.execute_query(
                    "SELECT name FROM products WHERE firebase_id=? OR barcode=? OR CAST(id AS TEXT)=? LIMIT 1",
                    (pid, pid, pid)
                ) if self._db and pid else None
                pname = row[0].get('name', '') if row else pid
                first_label = f'{pname} · {color}'.strip(' ·')
        except Exception:
            pass
        if not first_label:
            return f"{total} ítem(s)"
        extra = total - 1
        more = f" + {extra} más" if extra > 0 else ''
        return f"{first_label}{more}"

    def _first_product_id(self, prod_refs):
        """De una lista de refs (firebase_id/barcode/id) devuelve el id local del primero."""
        if not prod_refs or not self._db:
            return None
        try:
            row = self._db.execute_query(
                "SELECT id FROM products WHERE firebase_id=? OR barcode=? OR CAST(id AS TEXT)=? LIMIT 1",
                (str(prod_refs[0]), str(prod_refs[0]), str(prod_refs[0]))
            )
            return row[0]['id'] if row else None
        except Exception:
            return None

    def _build_promo_card(self, p):
        from pos_system.ui.theme import COLORS as _C
        card = QFrame()
        card.setCursor(Qt.PointingHandCursor)
        card.setStyleSheet(
            f"QFrame {{ background:{_C['surface']}; border:1px solid {_C['border']};"
            f" border-radius:8px; }}"
            f"QFrame:hover {{ background:{_C['accent_soft']}; border-color:{_C['accent']}; }}")
        lay = QHBoxLayout(card); lay.setContentsMargins(14, 12, 16, 12); lay.setSpacing(12)
        col = QVBoxLayout(); col.setSpacing(2)
        n = QLabel(p['name'])
        n.setStyleSheet(f"color:{_C['text']}; font-size:13px; font-weight:700; background:transparent; border:none;")
        # Sub-línea: condición + indicador "agregar Nx"
        cond_text = p['cond']
        qty_min = int(p.get('qty_min') or 1)
        if qty_min > 1:
            cond_text = f"{cond_text}  ·  agregará {qty_min} unidades"
        c = QLabel(cond_text)
        c.setStyleSheet(f"color:{_C['text_muted']}; font-size:11px; background:transparent; border:none;")
        col.addWidget(n); col.addWidget(c)
        lay.addLayout(col, 1)
        d = QLabel(p['desc'])
        d.setStyleSheet(
            f"color:{_C['accent']}; font-size:16px; font-weight:700; background:transparent; border:none;"
            f" font-family:'Consolas','JetBrains Mono',monospace;")
        d.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
        lay.addWidget(d)
        # Hacer clickeable: emite (product_id, qty)
        pid = p.get('product_id')
        def _click(_evt, p_id=pid, q=qty_min, aviso=p.get('aviso') or ''):
            if p_id:
                self.product_chosen.emit(int(p_id), int(q))
                self.accept()
            else:
                QMessageBox.information(self, 'Promoción',
                    aviso or 'Esta promoción no tiene productos vinculados.')
        card.mousePressEvent = _click
        return card


class PaymentDialog(QDialog):
    """Dialogo de cobro: seleccion de pago, monto y teclado numerico"""

    def __init__(self, parent=None, total: float = 0.0, cart=None,
                 promos_pago=None, datos_pago=None):
        super().__init__(parent)
        self.total = total
        self.cart = cart or []
        # Promos que dependen del medio de pago: se recalculan cada vez que
        # cambia el medio. `_cart_base`/`_total_base` son el carrito sin ellas.
        self._cart_base = list(self.cart)
        self._total_base = total
        self._promos_pago = list(promos_pago or [])
        self._datos_pago = list(datos_pago or [])
        self._promo_pago_lbl = None
        self._items_tbl = None
        self.descuento_pago_monto = 0.0
        self.descuento_pago_detalle = ''
        self.payment_type = 'cash'
        self.cash_received = 0.0
        self.change_given = 0.0
        self.transfer_amount = 0.0      # parte de transferencia en pago mixto
        self._raw_amount = ""
        # Buffers para pago mixto (cada campo lleva el suyo)
        self._mixed_cash_raw = ""
        self._mixed_transfer_raw = ""
        self._mixed_focus = 'cash'      # 'cash' o 'transfer' — destino del numpad
        self.selected_profile = None
        self.selected_cliente = None
        self.payment_subtype = 'Efectivo'
        self.nota_factura = ''
        self._profiles = []
        self._profile_btns = []
        self._no_factura_btn = None
        self._subtype_btns = {}
        self._subtype_row_widget = None
        self._load_profiles()
        self.setWindowTitle('Cobrar')
        self.setModal(True)
        from PyQt5.QtWidgets import QApplication
        self._avail = QApplication.primaryScreen().availableGeometry()
        self.init_ui()
        # Arranca en Efectivo: si hay promo por medio de pago, ya se ve aplicada.
        self._aplicar_promo_pago()
        w = max(520, min(680, int(self._avail.width() * 0.58)))
        self.setFixedWidth(w)
        self.adjustSize()
        self.move(
            self._avail.center().x() - self.width() // 2,
            max(self._avail.top() + 5, self._avail.center().y() - self.height() // 2)
        )

    def init_ui(self):
        # Escala dinámica: todo el contenido se ajusta al espacio disponible
        # Reservamos ~70px para la barra de botones + ~32px para la barra de título
        avail_h = getattr(self, '_avail', QApplication.primaryScreen().availableGeometry()).height()
        content_h = avail_h - 102
        # Base de diseño: 440px de contenido (con sub-tipos ocultos)
        _sc = max(0.72, min(1.0, content_h / 440))
        def _h(base): return max(int(base * _sc), int(base * 0.72))
        _np   = _h(38)   # numpad button
        _pay  = _h(34)   # efectivo/transferencia
        _sub  = _h(30)   # sub-tipo
        _prf  = _h(30)   # perfil ARCA
        _inp  = _h(40)   # amount input
        _sp   = max(4, _h(6))  # spacing

        self.setStyleSheet('''
            QDialog { background: #fafaf7; }
            QLabel#total_label {
                font-size: 22px; font-weight: 700; color: #1c1c1e;
                font-family: 'Consolas', 'JetBrains Mono', monospace;
            }
            /* ── Pills de medio de pago ───────────────────────────────── */
            QPushButton#btn_cash, QPushButton#btn_transfer {
                background: #ffffff;
                color: #6f6a5d;
                border: 1px solid #dcd6c8;
                border-radius: 8px;
                font-size: 13px;
                font-weight: 700;
                padding: 12px;
                letter-spacing: 0.3px;
            }
            QPushButton#btn_cash:hover, QPushButton#btn_transfer:hover {
                background: #fafaf7;
                color: #1c1c1e;
                border-color: #6f6a5d;
            }
            QPushButton#btn_cash:checked, QPushButton#btn_transfer:checked {
                background: #1c1c1e;
                color: #ffffff;
                border-color: #1c1c1e;
            }
            /* ── Numpad ───────────────────────────────────────────────── */
            QPushButton#numpad_btn {
                background: #ffffff;
                border: 1px solid #dcd6c8;
                border-radius: 8px;
                font-size: 16px;
                font-weight: 700;
                color: #1c1c1e;
                min-height: 44px;
                max-height: 44px;
                font-family: 'Consolas', 'JetBrains Mono', monospace;
            }
            QPushButton#numpad_btn:hover {
                background: #fafaf7;
                border-color: #c1521f;
                color: #c1521f;
            }
            QPushButton#numpad_btn:pressed {
                background: #fbeee5;
                border-color: #c1521f;
                color: #c1521f;
            }
            /* ── Borrar (outline rojo sutil) ──────────────────────────── */
            QPushButton#btn_clear {
                background: #ffffff;
                color: #a01616;
                border: 1px solid #a01616;
                border-radius: 8px;
                font-size: 13px;
                font-weight: 700;
                min-height: 44px;
                max-height: 44px;
            }
            QPushButton#btn_clear:hover {
                background: #a01616;
                color: #ffffff;
            }
            /* ── Cobrar (THE botón principal: accent) ─────────────────── */
            QPushButton#btn_facturar {
                background: #c1521f;
                color: #ffffff;
                border: none;
                border-radius: 8px;
                font-size: 15px;
                font-weight: 700;
                min-height: 52px;
                letter-spacing: 0.5px;
            }
            QPushButton#btn_facturar:hover {
                background: #a3441a;
            }
            QPushButton#btn_facturar:disabled {
                background: #c9c2b3;
                color: #ffffff;
            }
            /* ── Input de monto ───────────────────────────────────────── */
            QLineEdit#amount_input {
                font-size: 22px;
                font-weight: 700;
                color: #1c1c1e;
                border: 1px solid #dcd6c8;
                border-radius: 8px;
                padding: 8px 14px;
                background: #ffffff;
                font-family: 'Consolas', 'JetBrains Mono', monospace;
            }
            QLineEdit#amount_input:focus { border-color: #c1521f; }
        ''')

        # Layout exterior: contenido + barra fija de botones
        outer = QVBoxLayout(self)
        outer.setContentsMargins(0, 0, 0, 0)
        outer.setSpacing(0)

        _content_w = QWidget()
        main = QVBoxLayout(_content_w)
        main.setContentsMargins(14, max(4, _h(8)), 14, 4)
        main.setSpacing(_sp)

        # ── Fila superior: total ──
        total_row = QHBoxLayout()
        total_txt = QLabel('Total a cobrar:')
        total_txt.setFont(QFont('Segoe UI', 11))
        total_txt.setStyleSheet('color: #6f6a5d;')
        total_row.addWidget(total_txt)
        total_row.addStretch()
        self.total_lbl = QLabel(f'${self.total:,.2f}')
        self.total_lbl.setObjectName('total_label')
        self.total_lbl.setFont(QFont('Segoe UI', 20, QFont.Bold))
        total_row.addWidget(self.total_lbl)
        main.addLayout(total_row)

        # Promo por medio de pago: dice cuánto se descuenta y por qué, o
        # cuánto se ahorraría pagando de otra forma.
        if self._promos_pago:
            self._promo_pago_lbl = QLabel('')
            self._promo_pago_lbl.setWordWrap(True)
            self._promo_pago_lbl.setVisible(False)
            main.addWidget(self._promo_pago_lbl)

        sep = QFrame(); sep.setFrameShape(QFrame.HLine); sep.setStyleSheet('color:#dcd6c8;')
        main.addWidget(sep)

        # ── Items del carrito ──
        if self.cart:
            items_tbl = QTableWidget()
            items_tbl.setColumnCount(3)
            items_tbl.setHorizontalHeaderLabels(['Producto', 'Cant.', 'Subtotal'])
            items_tbl.setRowCount(len(self.cart))
            items_tbl.verticalHeader().setVisible(False)
            items_tbl.setEditTriggers(QAbstractItemView.NoEditTriggers)
            items_tbl.setSelectionMode(QAbstractItemView.NoSelection)
            items_tbl.setFocusPolicy(Qt.NoFocus)
            items_tbl.setFont(QFont('Segoe UI', 9))
            items_tbl.horizontalHeader().setFont(QFont('Segoe UI', 9, QFont.Bold))
            items_tbl.horizontalHeader().setSectionResizeMode(0, QHeaderView.Stretch)
            items_tbl.horizontalHeader().setSectionResizeMode(1, QHeaderView.ResizeToContents)
            items_tbl.horizontalHeader().setSectionResizeMode(2, QHeaderView.ResizeToContents)
            items_tbl.verticalHeader().setDefaultSectionSize(24)
            items_tbl.setStyleSheet('''
                QTableWidget { border: 1px solid #dcd6c8; border-radius: 6px; background: white; }
                QTableWidget::item { padding: 2px 6px; }
                QHeaderView::section { background: #fafaf7; padding: 3px; border: none; border-bottom: 1px solid #dcd6c8; }
            ''')
            for row, it in enumerate(self.cart):
                name = str(it.get('product_name') or it.get('name', ''))
                qty = it.get('quantity', 1)
                sub = float(it.get('subtotal', 0))
                items_tbl.setItem(row, 0, QTableWidgetItem(name))
                q_item = QTableWidgetItem(str(qty))
                q_item.setTextAlignment(Qt.AlignCenter)
                items_tbl.setItem(row, 1, q_item)
                s_item = QTableWidgetItem(f'${sub:,.2f}')
                s_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                items_tbl.setItem(row, 2, s_item)
            max_visible = min(len(self.cart), 2)
            row_h = max(18, _h(22))
            items_tbl.verticalHeader().setDefaultSectionSize(row_h)
            items_tbl.setFixedHeight(22 + row_h * max_visible + 2)
            main.addWidget(items_tbl)
            self._items_tbl = items_tbl

        # ── Botones forma de pago ──
        pay_row = QHBoxLayout(); pay_row.setSpacing(8)
        self.btn_cash = QPushButton('Efectivo')
        self.btn_cash.setObjectName('btn_cash'); self.btn_cash.setCheckable(True)
        self.btn_cash.setChecked(True); self.btn_cash.setMinimumHeight(_pay)
        self.btn_cash.setFont(QFont('Segoe UI', 11, QFont.Bold))
        self.btn_cash.clicked.connect(lambda: self._set_payment('cash'))
        pay_row.addWidget(self.btn_cash)

        self.btn_transfer = QPushButton('Transferencia')
        self.btn_transfer.setObjectName('btn_transfer'); self.btn_transfer.setCheckable(True)
        self.btn_transfer.setMinimumHeight(_pay)
        self.btn_transfer.setFont(QFont('Segoe UI', 11, QFont.Bold))
        self.btn_transfer.clicked.connect(lambda: self._set_payment('transfer'))
        pay_row.addWidget(self.btn_transfer)

        self.btn_mixed = QPushButton('Pago Mixto')
        self.btn_mixed.setObjectName('btn_cash')  # mismo estilo que los otros (pill)
        self.btn_mixed.setCheckable(True)
        self.btn_mixed.setMinimumHeight(_pay)
        self.btn_mixed.setFont(QFont('Segoe UI', 11, QFont.Bold))
        self.btn_mixed.setToolTip('Parte en efectivo y parte en transferencia')
        self.btn_mixed.clicked.connect(lambda: self._set_payment('mixed'))
        pay_row.addWidget(self.btn_mixed)
        main.addLayout(pay_row)

        # ── Sub-tipo de pago electrónico (visible solo con Transferencia) ──
        self._subtype_row_widget = QWidget()
        subtype_row = QHBoxLayout(self._subtype_row_widget)
        subtype_row.setContentsMargins(0, 0, 0, 0)
        subtype_row.setSpacing(6)

        for label, key in [('T. Débito', 'T. DEBITO'), ('T. Crédito', 'T. CREDITO'), ('Transferencia', 'Transferencia')]:
            sb = QPushButton(label)
            sb.setCheckable(True)
            sb.setMinimumHeight(_sub)
            sb.setFont(QFont('Segoe UI', 9, QFont.Bold))
            sb.setStyleSheet('''
                QPushButton { background:#fbeee5; color:#c1521f; border:1.5px solid #dcd6c8; border-radius:6px; padding:0 12px; }
                QPushButton:hover { background:#fbeee5; }
                QPushButton:checked { background:#c1521f; color:white; border-color:#c1521f; }
            ''')
            sb.clicked.connect(lambda _, k=key, b=sb: self._set_subtype(k, b))
            subtype_row.addWidget(sb)
            self._subtype_btns[key] = sb

        subtype_row.addStretch()
        self._subtype_row_widget.setVisible(False)
        main.addWidget(self._subtype_row_widget)

        # ── Layout horizontal: izquierda (datos) | derecha (numpad) ──
        h_layout = QHBoxLayout(); h_layout.setSpacing(12)

        # ── Columna izquierda: pago + acciones ────────────────────────────
        left_col = QWidget()
        left = QVBoxLayout(left_col); left.setContentsMargins(0, 0, 0, 0); left.setSpacing(_sp)

        # Panel efectivo
        self.cash_panel = QWidget()
        cp = QVBoxLayout(self.cash_panel); cp.setContentsMargins(0, 0, 0, 0); cp.setSpacing(_sp)
        lbl_paga = QLabel('Cliente paga con:')
        lbl_paga.setFont(QFont('Segoe UI', 10, QFont.Bold))
        lbl_paga.setStyleSheet('color:#5a5448;')
        cp.addWidget(lbl_paga)
        self.amount_input = QLineEdit()
        self.amount_input.setObjectName('amount_input')
        self.amount_input.setPlaceholderText('0.00')
        self.amount_input.setAlignment(Qt.AlignRight)
        self.amount_input.setMinimumHeight(_inp)
        self.amount_input.setFont(QFont('Segoe UI', 20, QFont.Bold))
        self.amount_input.setReadOnly(True)
        cp.addWidget(self.amount_input)
        change_frame = QFrame()
        change_frame.setStyleSheet('QFrame{background:#f0fdf4;border:2px solid #3d7a3a;border-radius:8px;}')
        ci = QHBoxLayout(change_frame); ci.setContentsMargins(12, 6, 12, 6)
        lbl_vuelto = QLabel('Vuelto:')
        lbl_vuelto.setFont(QFont('Segoe UI', 10, QFont.Bold))
        lbl_vuelto.setStyleSheet('color:#3d7a3a;background:transparent;border:none;')
        ci.addWidget(lbl_vuelto); ci.addStretch()
        self.change_lbl = QLabel('$0.00')
        self.change_lbl.setFont(QFont('Segoe UI', 16, QFont.Bold))
        self.change_lbl.setStyleSheet('color:#16a34a;background:transparent;border:none;')
        ci.addWidget(self.change_lbl)
        cp.addWidget(change_frame)
        left.addWidget(self.cash_panel)

        # Panel transferencia
        self.transfer_panel = QWidget()
        tl = QVBoxLayout(self.transfer_panel); tl.setContentsMargins(0, 0, 0, 0)
        info = QLabel('El cliente realiza la\ntransferencia o pago virtual.')
        info.setFont(QFont('Segoe UI', 10))
        info.setStyleSheet('background:#fbeee5;color:#c1521f;border:1px solid #dcd6c8;border-radius:8px;padding:12px;')
        info.setAlignment(Qt.AlignCenter); info.setWordWrap(True)
        tl.addWidget(info)
        self.transfer_panel.setVisible(False)
        left.addWidget(self.transfer_panel)

        # ── Panel Pago Mixto: dos inputs (efectivo + transferencia) ──
        self.mixed_panel = QWidget()
        ml = QVBoxLayout(self.mixed_panel); ml.setContentsMargins(0, 0, 0, 0); ml.setSpacing(_sp)

        hint = QLabel('Tocá el monto que querés editar y usá el teclado:')
        hint.setFont(QFont('Segoe UI', 9))
        hint.setStyleSheet('color:#5a5448;')
        ml.addWidget(hint)

        # Input efectivo
        cash_row = QHBoxLayout(); cash_row.setSpacing(8)
        cash_lbl = QLabel('Efectivo')
        cash_lbl.setFont(QFont('Segoe UI', 10, QFont.Bold))
        cash_lbl.setStyleSheet('color:#3d7a3a;')
        cash_lbl.setMinimumWidth(110)
        cash_row.addWidget(cash_lbl)
        self.mix_cash_input = QLineEdit()
        self.mix_cash_input.setPlaceholderText('0.00')
        self.mix_cash_input.setAlignment(Qt.AlignRight)
        self.mix_cash_input.setMinimumHeight(_inp)
        self.mix_cash_input.setFont(QFont('Segoe UI', 16, QFont.Bold))
        self.mix_cash_input.setReadOnly(True)
        self.mix_cash_input.setCursor(Qt.PointingHandCursor)
        self.mix_cash_input.mousePressEvent = lambda _e: self._set_mixed_focus('cash')
        cash_row.addWidget(self.mix_cash_input, 1)
        ml.addLayout(cash_row)

        # Input transferencia
        tra_row = QHBoxLayout(); tra_row.setSpacing(8)
        tra_lbl = QLabel('Transferencia')
        tra_lbl.setFont(QFont('Segoe UI', 10, QFont.Bold))
        tra_lbl.setStyleSheet('color:#c1521f;')
        tra_lbl.setMinimumWidth(110)
        tra_row.addWidget(tra_lbl)
        self.mix_transfer_input = QLineEdit()
        self.mix_transfer_input.setPlaceholderText('0.00')
        self.mix_transfer_input.setAlignment(Qt.AlignRight)
        self.mix_transfer_input.setMinimumHeight(_inp)
        self.mix_transfer_input.setFont(QFont('Segoe UI', 16, QFont.Bold))
        self.mix_transfer_input.setReadOnly(True)
        self.mix_transfer_input.setCursor(Qt.PointingHandCursor)
        self.mix_transfer_input.mousePressEvent = lambda _e: self._set_mixed_focus('transfer')
        tra_row.addWidget(self.mix_transfer_input, 1)
        ml.addLayout(tra_row)

        # Estado: total / falta / OK
        self.mix_status = QLabel(f'Falta: ${self.total:,.2f}')
        self.mix_status.setFont(QFont('Segoe UI', 11, QFont.Bold))
        self.mix_status.setAlignment(Qt.AlignCenter)
        self.mix_status.setMinimumHeight(_inp - 6)
        self.mix_status.setStyleSheet(
            'background:#fff5f5;color:#a01616;border:2px solid #a01616;'
            'border-radius:8px;padding:6px;'
        )
        ml.addWidget(self.mix_status)

        self.mixed_panel.setVisible(False)
        left.addWidget(self.mixed_panel)

        left.addStretch(1)

        # ── COBRAR ────────────────────────────────────────────────────────
        self.facturar_btn = QPushButton('COBRAR')
        self.facturar_btn.setObjectName('btn_facturar')
        self.facturar_btn.setMinimumHeight(_h(50))
        self.facturar_btn.setFont(QFont('Segoe UI', 14, QFont.Bold))
        self.facturar_btn.clicked.connect(self._confirm)
        left.addWidget(self.facturar_btn)

        # ── Ver factura (solo si hay perfiles ARCA) ───────────────────────
        if self._profiles:
            self._preview_btn = QPushButton('Ver factura')
            self._preview_btn.setMinimumHeight(_h(32))
            self._preview_btn.setFont(QFont('Segoe UI', 10))
            self._preview_btn.setToolTip('Vista previa del PDF (seleccioná un perfil ARCA primero)')
            self._preview_btn.setStyleSheet('''
                QPushButton { background:#f0f4ff; color:#c1521f; border:1.5px solid #dcd6c8; border-radius:8px; padding:0 10px; }
                QPushButton:hover { background:#dbeafe; }
            ''')
            self._preview_btn.clicked.connect(self._preview_invoice)
            left.addWidget(self._preview_btn)

        # ── Añadir nota a la factura ──────────────────────────────────────
        self._nota_btn = QPushButton('+ Añadir nota a la factura')
        self._nota_btn.setMinimumHeight(_h(26))
        self._nota_btn.setFont(QFont('Segoe UI', 9))
        self._nota_btn.setCheckable(True)
        self._nota_btn.setStyleSheet('''
            QPushButton { background:transparent; color:#6f6a5d; border:none; text-align:left; padding:0 2px; }
            QPushButton:hover { color:#343a40; }
            QPushButton:checked { color:#3d7a3a; font-weight:bold; }
        ''')
        self._nota_btn.clicked.connect(self._toggle_nota)
        left.addWidget(self._nota_btn)

        self._nota_input = QLineEdit()
        self._nota_input.setPlaceholderText('Observaciones para la factura...')
        self._nota_input.setFont(QFont('Segoe UI', 9))
        self._nota_input.setMinimumHeight(_h(30))
        self._nota_input.setVisible(False)
        left.addWidget(self._nota_input)

        h_layout.addWidget(left_col, 1)

        # Numpad (derecha)
        numpad_widget = QWidget()
        numpad = QGridLayout(numpad_widget); numpad.setSpacing(5); numpad.setContentsMargins(0,0,0,0)
        buttons = [
            ('7',0,0),('8',0,1),('9',0,2),
            ('4',1,0),('5',1,1),('6',1,2),
            ('1',2,0),('2',2,1),('3',2,2),
            ('00',3,0),('0',3,1),('.',3,2),
        ]
        for text, row, col in buttons:
            btn = QPushButton(text); btn.setObjectName('numpad_btn')
            btn.setFont(QFont('Segoe UI', 14, QFont.Bold)); btn.setFixedHeight(_np)
            btn.clicked.connect(lambda _, t=text: self._numpad_press(t))
            numpad.addWidget(btn, row, col); numpad.setColumnStretch(col, 1)
        del_btn = QPushButton('⌫ Borrar'); del_btn.setObjectName('btn_clear')
        del_btn.setFont(QFont('Segoe UI', 11, QFont.Bold)); del_btn.setFixedHeight(_np)
        del_btn.clicked.connect(self._numpad_delete)
        numpad.addWidget(del_btn, 4, 0, 1, 3)

        # ── Columna derecha: numpad + ARCA (apilados) ─────────────────────
        right_col = QWidget()
        right_layout = QVBoxLayout(right_col)
        right_layout.setContentsMargins(0, 0, 0, 0)
        right_layout.setSpacing(6)
        right_layout.addWidget(numpad_widget)

        if self._profiles:
            arca_sep = QFrame()
            arca_sep.setFrameShape(QFrame.HLine)
            arca_sep.setStyleSheet('color:#dcd6c8; max-height:1px;')
            right_layout.addWidget(arca_sep)

            arca_lbl = QLabel('Facturar en ARCA:')
            arca_lbl.setFont(QFont('Segoe UI', 9, QFont.Bold))
            arca_lbl.setStyleSheet('color:#5a5448;')
            right_layout.addWidget(arca_lbl)

            profiles_w = QWidget()
            profiles_row = QHBoxLayout(profiles_w)
            profiles_row.setContentsMargins(0, 0, 0, 0)
            profiles_row.setSpacing(5)

            _colors = [('#c1521f','#a3441a'),('#6f42c1','#5a32a3'),
                       ('#d63384','#ab296a'),('#fd7e14','#dc6502'),('#20c997','#1aa179')]

            for i, p in enumerate(self._profiles):
                bg, hv = _colors[i % len(_colors)]
                pb = QPushButton(p['nombre'])
                pb.setCheckable(True)
                pb.setMinimumHeight(_prf)
                pb.setFont(QFont('Segoe UI', 9, QFont.Bold))
                pb.setStyleSheet(f'''
                    QPushButton {{ background:{bg}; color:white; border:none; border-radius:7px; padding:0 8px; }}
                    QPushButton:hover {{ background:{hv}; }}
                    QPushButton:checked {{ border:3px solid #ffd600; }}
                ''')
                pb.clicked.connect(lambda _, perf=p, b=pb: self._select_profile(perf, b))
                profiles_row.addWidget(pb)
                self._profile_btns.append(pb)

            no_btn = QPushButton('Sin factura')
            no_btn.setCheckable(True)
            no_btn.setChecked(True)
            no_btn.setMinimumHeight(_prf)
            no_btn.setFont(QFont('Segoe UI', 9))
            no_btn.setStyleSheet('''
                QPushButton { background:#fafaf7; color:#6f6a5d; border:1.5px solid #dcd6c8; border-radius:7px; padding:0 8px; }
                QPushButton:hover { background:#ece8df; }
                QPushButton:checked { border:2px solid #9b958a; background:#ece8df; color:#343a40; }
            ''')
            no_btn.clicked.connect(lambda: self._select_profile(None, no_btn))
            self._no_factura_btn = no_btn
            self._profile_btns.append(no_btn)
            profiles_row.addWidget(no_btn)
            right_layout.addWidget(profiles_w)

            self._cliente_btn = QPushButton('Sin cliente  (Consumidor Final)')
            self._cliente_btn.setMinimumHeight(max(22, _h(26)))
            self._cliente_btn.setFont(QFont('Segoe UI', 8))
            self._cliente_btn.setCursor(Qt.PointingHandCursor)
            self._cliente_btn.setStyleSheet('''
                QPushButton { background:#fafaf7; color:#6f6a5d; border:1px dashed #9b958a; border-radius:5px; text-align:left; padding:0 8px; }
                QPushButton:hover { background:#ece8df; border-style:solid; }
            ''')
            self._cliente_btn.clicked.connect(self._open_client_selector)
            right_layout.addWidget(self._cliente_btn)

        right_layout.addStretch()
        h_layout.addWidget(right_col, 1)
        main.addLayout(h_layout)

        outer.addWidget(_content_w)

    def _load_profiles(self):
        try:
            from pos_system.database.db_manager import DatabaseManager
            self._profiles = DatabaseManager().execute_query(
                "SELECT * FROM perfiles_facturacion WHERE activo=1 ORDER BY nombre ASC"
            ) or []
        except Exception:
            self._profiles = []

    def _select_profile(self, perfil, clicked_btn):
        self.selected_profile = perfil
        for b in self._profile_btns:
            b.setChecked(False)
        clicked_btn.setChecked(True)

    def _open_client_selector(self):
        if self.selected_cliente:
            from PyQt5.QtWidgets import QMenu
            menu = QMenu(self)
            menu.addAction('Cambiar cliente...', self._choose_cliente)
            menu.addAction('Quitar cliente  (Consumidor Final)', self._clear_cliente)
            menu.exec_(self._cliente_btn.mapToGlobal(
                self._cliente_btn.rect().bottomLeft()
            ))
        else:
            self._choose_cliente()

    def _choose_cliente(self):
        from pos_system.ui.cliente_perfil_dialog import ClientePerfilDialog
        dlg = ClientePerfilDialog(self)
        if dlg.exec_() == QDialog.Accepted and dlg.selected_cliente:
            self.selected_cliente = dlg.selected_cliente
            nombre = dlg.selected_cliente.get('nombre', '')
            cuit = dlg.selected_cliente.get('cuit', '')
            self._cliente_btn.setText(f'{nombre}{"  —  CUIT: " + cuit if cuit else ""}')
            self._cliente_btn.setStyleSheet('''
                QPushButton { background:#fbeee5; color:#c1521f; border:1px solid #dcd6c8; border-radius:6px; text-align:left; padding:0 10px; }
                QPushButton:hover { background:#fbeee5; }
            ''')

    def _clear_cliente(self):
        self.selected_cliente = None
        self._cliente_btn.setText('Sin cliente  (Consumidor Final)')
        self._cliente_btn.setStyleSheet('''
            QPushButton { background:#fafaf7; color:#6f6a5d; border:1px dashed #9b958a; border-radius:5px; text-align:left; padding:0 8px; }
            QPushButton:hover { background:#ece8df; border-style:solid; }
        ''')

    def _preview_invoice(self):
        if not self.selected_profile:
            QMessageBox.information(self, 'Vista previa',
                'Selecciona un perfil ARCA para ver la vista previa.')
            return
        import os, platform as _pl, subprocess as _sp
        from pos_system.utils.pdf_generator import PDFGenerator
        from pos_system.utils.firebase_sync import now_ar

        perfil = self.selected_profile
        total = self.total
        items_factura = [
            {'cantidad': it.get('quantity', 1),
             'descripcion': it.get('product_name', 'Producto'),
             'iva': 0.0,
             'precio': float(it.get('unit_price', 0)),
             'importe': float(it.get('subtotal', 0))}
            for it in self.cart
        ] or [{'cantidad': 1, 'descripcion': 'Venta general', 'iva': 0.0, 'precio': total, 'importe': total}]

        cond_iva_rec = 'Consumidor Final'
        if self.selected_cliente:
            cond_iva_rec = self.selected_cliente.get('condicion_iva', 'Consumidor Final')

        tipo = 'FAC. ELEC. A' if cond_iva_rec == 'Responsable Inscripto' else (
               'FAC. ELEC. B' if self.payment_type == 'transfer' else 'FAC. ELEC. C')

        factura = {
            'cuit': perfil.get('cuit', ''),
            'razon_social': perfil.get('razon_social') or perfil.get('nombre', ''),
            'domicilio': perfil.get('domicilio', ''),
            'localidad': perfil.get('localidad', ''),
            'telefono': '',
            'ing_brutos': perfil.get('ing_brutos', ''),
            'inicio_actividades': perfil.get('inicio_actividades', ''),
            'condicion_iva': perfil.get('condicion_iva', 'Monotributista'),
            'tipo_comprobante': tipo,
            'punto_venta': perfil.get('punto_venta', 1),
            'nro_comprobante': 1,
            'fecha': now_ar().strftime('%d/%m/%Y'),
            'turno': '00000',
            'pago': self.payment_subtype,
            'modalidad': 'LOCAL',
            'cliente': (self.selected_cliente or {}).get('razon_social') or
                       (self.selected_cliente or {}).get('nombre', 'CONSUMIDOR FINAL') if self.selected_cliente else 'CONSUMIDOR FINAL',
            'cuit_receptor': (self.selected_cliente or {}).get('cuit', ''),
            'domicilio_receptor': (self.selected_cliente or {}).get('domicilio', ''),
            'condicion_iva_receptor': cond_iva_rec,
            'items': items_factura,
            'total': total,
            'iva_contenido': 0.0,
            'otros_impuestos': 0.0,
            'cae': '',
            'vto_cae': '',
            'notas': self._nota_input.text().strip() if hasattr(self, '_nota_input') else '',
            'nombre_perfil': perfil.get('nombre', ''),
        }
        try:
            pdf_path = PDFGenerator().generate_factura_afip_a4(factura)
            if _pl.system() == 'Windows':
                os.startfile(pdf_path)
            elif _pl.system() == 'Darwin':
                _sp.Popen(['open', pdf_path])
            else:
                _sp.Popen(['xdg-open', pdf_path])
        except Exception as e:
            QMessageBox.warning(self, 'Vista previa', f'Error generando vista previa:\n{e}')

    def keyPressEvent(self, event):
        """Permite ingresar montos con el teclado numérico físico."""
        key = event.key()
        text = event.text()

        # Dígitos 0-9 (teclado principal y numpad)
        if key in (Qt.Key_0, Qt.Key_1, Qt.Key_2, Qt.Key_3, Qt.Key_4,
                   Qt.Key_5, Qt.Key_6, Qt.Key_7, Qt.Key_8, Qt.Key_9):
            if self.payment_type == 'cash':
                self._numpad_press(text)
            return

        # Doble cero con Ins del numpad (opcional, no estándar — usar solo dígitos)
        if key in (Qt.Key_Period, Qt.Key_Comma) or (text in ('.', ',')):
            if self.payment_type == 'cash':
                self._numpad_press('.')
            return

        # Borrar
        if key in (Qt.Key_Backspace, Qt.Key_Delete):
            if self.payment_type == 'cash':
                self._numpad_delete()
            return

        # Enter/Return confirma el cobro
        if key in (Qt.Key_Return, Qt.Key_Enter):
            self._confirm()
            return

        # Escape cancela
        if key == Qt.Key_Escape:
            self.reject()
            return

        super().keyPressEvent(event)

    def _set_payment(self, ptype):
        self.payment_type = ptype
        # Reset visual de los 3 botones
        self.btn_cash.setChecked(ptype == 'cash')
        self.btn_transfer.setChecked(ptype == 'transfer')
        if hasattr(self, 'btn_mixed'):
            self.btn_mixed.setChecked(ptype == 'mixed')
        # Visibilidad de los 3 paneles
        self.cash_panel.setVisible(ptype == 'cash')
        self.transfer_panel.setVisible(ptype == 'transfer')
        if hasattr(self, 'mixed_panel'):
            self.mixed_panel.setVisible(ptype == 'mixed')

        if ptype == 'cash':
            self.payment_subtype = 'Efectivo'
            if self._subtype_row_widget:
                self._subtype_row_widget.setVisible(False)
        elif ptype == 'transfer':
            if self._subtype_row_widget:
                self._subtype_row_widget.setVisible(True)
            # Default: T. Débito
            self._set_subtype('T. DEBITO', self._subtype_btns.get('T. DEBITO'))
        else:  # mixed
            self.payment_subtype = 'Mixto'
            if self._subtype_row_widget:
                self._subtype_row_widget.setVisible(False)
            # Foco inicial sobre el campo efectivo
            self._set_mixed_focus('cash')
        self._aplicar_promo_pago()

    def precargar_pago(self, payment_type: str):
        """Deja elegido el medio con que pagó un pedido de la tienda.

        Efectivo: lo que se recibe es el total justo, sin vuelto (lo cobró el
        repartidor o el cliente pagó al retirar). Transferencia: la opción
        "Transferencia" del sub-tipo, no la tarjeta de débito que se elige por
        defecto en el mostrador. El cajero puede cambiar todo igual.
        """
        if payment_type == 'cash':
            self._set_payment('cash')
            self._raw_amount = f'{float(self.total):.2f}'.rstrip('0').rstrip('.')
            if hasattr(self, 'amount_input'):
                self.amount_input.setText(self._fmt_input(self._raw_amount))
            self._update_change()
        else:
            self._set_payment('transfer')
            self._set_subtype('Transferencia', self._subtype_btns.get('Transferencia'))

    def _set_mixed_focus(self, which: str):
        """Selecciona qué campo (cash/transfer) recibe los toques del numpad."""
        if which not in ('cash', 'transfer'):
            return
        self._mixed_focus = which
        # Resaltar el input activo
        active_css = 'border:2px solid #c1521f; background:#fff;'
        idle_css   = 'border:1px solid #dcd6c8; background:#fafaf7;'
        if hasattr(self, 'mix_cash_input'):
            self.mix_cash_input.setStyleSheet(
                f'QLineEdit{{{active_css if which == "cash" else idle_css} '
                f'border-radius:8px; padding:0 10px;}}'
            )
        if hasattr(self, 'mix_transfer_input'):
            self.mix_transfer_input.setStyleSheet(
                f'QLineEdit{{{active_css if which == "transfer" else idle_css} '
                f'border-radius:8px; padding:0 10px;}}'
            )

    def _update_mixed_status(self):
        """Calcula la suma cash + transfer y actualiza el indicador."""
        try:
            cash = float(self._mixed_cash_raw) if self._mixed_cash_raw else 0.0
        except ValueError:
            cash = 0.0
        try:
            tra = float(self._mixed_transfer_raw) if self._mixed_transfer_raw else 0.0
        except ValueError:
            tra = 0.0
        suma = round(cash + tra, 2)
        diff = round(self.total - suma, 2)
        if abs(diff) < 0.01:
            self.mix_status.setText(f'✓ Completo (${suma:,.2f})')
            self.mix_status.setStyleSheet(
                'background:#f0fdf4;color:#16a34a;border:2px solid #3d7a3a;'
                'border-radius:8px;padding:6px;'
            )
        elif diff > 0:
            self.mix_status.setText(f'Falta: ${diff:,.2f}')
            self.mix_status.setStyleSheet(
                'background:#fff5f5;color:#a01616;border:2px solid #a01616;'
                'border-radius:8px;padding:6px;'
            )
        else:
            self.mix_status.setText(f'Sobra: ${abs(diff):,.2f}')
            self.mix_status.setStyleSheet(
                'background:#fff5f5;color:#a01616;border:2px solid #a01616;'
                'border-radius:8px;padding:6px;'
            )

    def _set_subtype(self, key, btn):
        self.payment_subtype = key
        for b in self._subtype_btns.values():
            b.setChecked(False)
        if btn:
            btn.setChecked(True)
        self._aplicar_promo_pago()

    def _aplicar_promo_pago(self):
        """Recalcula el total según el medio de pago elegido.

        Con efectivo o transferencia se descuenta lo que corresponda; con
        tarjeta vuelve el precio de lista y el cartel avisa cuánto se
        ahorraría el cliente pagando de la otra forma.
        """
        if not self._promos_pago:
            return
        descuentos = _descuentos_por_pago(self._cart_base, self._datos_pago, self._promos_pago,
                                          self.payment_type, self.payment_subtype)
        self.cart = _aplicar_descuentos_por_pago(self._cart_base, descuentos)
        monto = round(sum(m for m, _p in descuentos.values()), 2)
        self.descuento_pago_monto = monto
        self.total = round(self._total_base - monto, 2)

        por_promo = {}
        for m, p in descuentos.values():
            nombre = p.get('nombre') or 'Promo'
            por_promo[nombre] = por_promo.get(nombre, 0) + m
        self.descuento_pago_detalle = ' · '.join(
            f'{n}: -${v:,.2f}' for n, v in por_promo.items())

        self.total_lbl.setText(f'${self.total:,.2f}')
        if self._items_tbl is not None:
            for row, it in enumerate(self.cart):
                cell = self._items_tbl.item(row, 2)
                if cell is not None:
                    cell.setText(f'${float(it.get("subtotal", 0)):,.2f}')

        lbl = self._promo_pago_lbl
        if lbl is not None:
            if monto > 0:
                renglones = {}
                for m, p in descuentos.values():
                    cond = (f"{float(p.get('valor') or 0):g}% " if p.get('tipo') == 'percentage' else '')
                    clave = (f"{p.get('nombre') or 'Promo'} · {cond}pagando en "
                             f"{_texto_medios_pago(p)}")
                    renglones[clave] = renglones.get(clave, 0) + m
                texto = '<br>'.join(f'<b>{k}: -${v:,.2f}</b>' for k, v in renglones.items())
                lbl.setText(f'{texto}<br><span style="font-size:11px;">'
                            f'Sin el descuento: ${self._total_base:,.2f}</span>')
                lbl.setStyleSheet('background:#f0fdf4; color:#3d7a3a; border:1px solid #3d7a3a;'
                                  ' border-radius:6px; padding:5px 9px; font-size:12px;')
                lbl.setVisible(True)
            else:
                # ¿Cuánto se ahorraría pagando en efectivo? Así el cajero lo
                # puede ofrecer antes de pasar la tarjeta.
                posibles = {}
                for p in self._promos_pago:
                    for medio, sub in (('cash', 'Efectivo'), ('transfer', 'Transferencia')):
                        if _promo_vale_con_pago(p, medio, sub):
                            d = _descuentos_por_pago(self._cart_base, self._datos_pago, [p], medio, sub)
                            ahorro = round(sum(m for m, _q in d.values()), 2)
                            if ahorro > 0:
                                posibles[p.get('nombre') or 'Promo'] = (ahorro, _texto_medios_pago(p))
                            break
                if posibles:
                    lineas = [f'{n}: -${a:,.2f} pagando en {t}' for n, (a, t) in posibles.items()]
                    lbl.setText('Con este medio no hay descuento.<br>' + '<br>'.join(lineas))
                    lbl.setStyleSheet('background:#fff8eb; color:#8a5a00; border:1px solid #e0b062;'
                                      ' border-radius:6px; padding:5px 9px; font-size:12px;')
                    lbl.setVisible(True)
                else:
                    lbl.setVisible(False)

        if hasattr(self, 'change_lbl'):
            if self.payment_type == 'cash' and self._raw_amount:
                self._update_change()
        if hasattr(self, 'mix_status') and self.payment_type == 'mixed':
            self._update_mixed_status()

    @staticmethod
    def _fmt_input(raw: str) -> str:
        """Formatea el string crudo con separadores de miles, conservando el punto decimal."""
        if not raw:
            return ''
        if '.' in raw:
            int_part, dec_part = raw.split('.', 1)
        else:
            int_part, dec_part = raw, None
        try:
            formatted = f'{int(int_part):,}' if int_part else '0'
        except ValueError:
            formatted = int_part
        return f'{formatted}.{dec_part}' if dec_part is not None else formatted

    def _numpad_press(self, text):
        # En modo mixto el numpad va al campo activo
        if self.payment_type == 'mixed':
            buf_attr = ('_mixed_cash_raw' if self._mixed_focus == 'cash'
                        else '_mixed_transfer_raw')
            buf = getattr(self, buf_attr)
            if text == '.' and '.' in buf:
                return
            if text == '00' and not buf:
                return
            buf += text
            setattr(self, buf_attr, buf)
            target = (self.mix_cash_input if self._mixed_focus == 'cash'
                      else self.mix_transfer_input)
            target.setText(self._fmt_input(buf))
            self._update_mixed_status()
            return

        # Modo efectivo (transferencia ignora el numpad)
        if text == '.' and '.' in self._raw_amount:
            return
        if text == '00' and not self._raw_amount:
            return
        self._raw_amount += text
        self.amount_input.setText(self._fmt_input(self._raw_amount))
        self._update_change()

    def _numpad_delete(self):
        if self.payment_type == 'mixed':
            buf_attr = ('_mixed_cash_raw' if self._mixed_focus == 'cash'
                        else '_mixed_transfer_raw')
            buf = getattr(self, buf_attr)[:-1]
            setattr(self, buf_attr, buf)
            target = (self.mix_cash_input if self._mixed_focus == 'cash'
                      else self.mix_transfer_input)
            target.setText(self._fmt_input(buf))
            self._update_mixed_status()
            return
        self._raw_amount = self._raw_amount[:-1]
        self.amount_input.setText(self._fmt_input(self._raw_amount))
        self._update_change()

    def keyPressEvent(self, e):
        """Soporta teclado físico (numpad y teclado normal) en los 3 modos.

        - 0-9, '.', ',' → ingresan al campo activo (efectivo / transfer / cash).
        - Backspace / Delete → borran un caracter del campo activo.
        - Tab → en modo mixto, alterna entre Efectivo y Transferencia.
        - Enter → confirma.
        - Esc → cancela (default de QDialog).
        """
        from PyQt5.QtCore import Qt as _Qt
        key = e.key()
        text = e.text()
        # Enter / Return → confirmar
        if key in (_Qt.Key_Return, _Qt.Key_Enter):
            self._confirm()
            return
        # Backspace / Delete → borrar
        if key in (_Qt.Key_Backspace, _Qt.Key_Delete):
            self._numpad_delete()
            return
        # Tab en modo mixto → alterna entre los dos campos
        if key == _Qt.Key_Tab and self.payment_type == 'mixed':
            self._set_mixed_focus('transfer' if self._mixed_focus == 'cash' else 'cash')
            return
        # Coma o punto decimal
        if text in ('.', ','):
            self._numpad_press('.')
            return
        # Dígitos 0-9 (incluye numpad físico)
        if text and text.isdigit():
            self._numpad_press(text)
            return
        super().keyPressEvent(e)

    def _update_change(self):
        try:
            received = float(self._raw_amount) if self._raw_amount else 0.0
        except ValueError:
            received = 0.0
        change = received - self.total
        if change >= 0:
            self.change_lbl.setText(f'${change:,.2f}')
            self.change_lbl.setStyleSheet('color: #16a34a; font-size: 22px; font-weight: bold; background: transparent; border: none;')
            self.change_lbl.parent().setStyleSheet('QFrame { background: #f0fdf4; border: 2px solid #3d7a3a; border-radius: 10px; }')
        else:
            self.change_lbl.setText(f'Faltan ${abs(change):,.2f}')
            self.change_lbl.setStyleSheet('color: #a01616; font-size: 18px; font-weight: bold; background: transparent; border: none;')
            self.change_lbl.parent().setStyleSheet('QFrame { background: #fff5f5; border: 2px solid #a01616; border-radius: 10px; }')

    def _toggle_nota(self, checked):
        self._nota_input.setVisible(checked)
        if checked:
            self._nota_btn.setText('- Quitar nota')
            self._nota_input.setFocus()
        else:
            self._nota_btn.setText('+ Añadir nota a la factura')
            self._nota_input.clear()
        self.adjustSize()

    def _confirm(self):
        if self.payment_type == 'cash':
            try:
                received = float(self._raw_amount) if self._raw_amount else 0.0
            except ValueError:
                received = 0.0
            if received > 0 and received < self.total:
                QMessageBox.warning(self, 'Monto insuficiente',
                    f'El monto ingresado (${received:.2f}) es menor al total (${self.total:.2f})')
                return
            self.cash_received = received
            self.change_given = max(0.0, received - self.total)
            self.transfer_amount = 0.0
        elif self.payment_type == 'mixed':
            try:
                cash = float(self._mixed_cash_raw) if self._mixed_cash_raw else 0.0
            except ValueError:
                cash = 0.0
            try:
                tra = float(self._mixed_transfer_raw) if self._mixed_transfer_raw else 0.0
            except ValueError:
                tra = 0.0
            suma = round(cash + tra, 2)
            if abs(suma - self.total) > 0.01:
                QMessageBox.warning(
                    self, 'Pago mixto incompleto',
                    f'Efectivo (${cash:,.2f}) + Transferencia (${tra:,.2f}) '
                    f'= ${suma:,.2f}\n\nNo coincide con el total (${self.total:,.2f}).'
                )
                return
            if cash <= 0 or tra <= 0:
                QMessageBox.warning(
                    self, 'Pago mixto',
                    'En pago mixto ambos montos (efectivo y transferencia) deben ser mayores a cero.\n'
                    'Si solo querés un medio de pago, usá Efectivo o Transferencia.'
                )
                return
            self.cash_received = cash
            self.change_given = 0.0
            self.transfer_amount = tra
        else:
            self.cash_received = 0.0
            self.change_given = 0.0
            self.transfer_amount = 0.0
        self.nota_factura = self._nota_input.text().strip() if hasattr(self, '_nota_input') else ''
        self.accept()


class VariosItemDialog(QDialog):
    """Diálogo para agregar un item 'Varios' al carrito con observación opcional."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setWindowTitle('Agregar Varios')
        self.setMinimumSize(460, 320)

        self.product_name = ''
        self.unit_price   = 0.0
        self.qty          = 1
        self.observation  = ''

        layout = QVBoxLayout(self)
        layout.setContentsMargins(16, 16, 16, 16)
        layout.setSpacing(10)

        title = QLabel('Item genérico')
        title.setFont(QFont('Segoe UI', 13, QFont.Bold))
        title.setStyleSheet('color: #1c1c1e;')
        layout.addWidget(title)

        form = QFormLayout()
        form.setSpacing(8)

        self.name_input = QLineEdit()
        self.name_input.setFont(QFont('Segoe UI', 11))
        self.name_input.setPlaceholderText('Ej: Cuaderno rayado A4')
        form.addRow('Descripción:', self.name_input)

        self.price_input = QLineEdit()
        self.price_input.setPlaceholderText('Precio')
        self.price_input.setValidator(QIntValidator(0, 9_999_999, self))
        self.price_input.setFont(QFont('Segoe UI', 11))
        form.addRow('Precio unitario:', self.price_input)

        self.qty_input = CartQuantitySpinBox()
        self.qty_input.setRange(0.01, 99_999_999)
        self.qty_input.setValue(1)
        self.qty_input.setFont(QFont('Segoe UI', 11))
        form.addRow('Cantidad:', self.qty_input)

        layout.addLayout(form)

        # Toggle observación
        obs_row = QHBoxLayout()
        self.obs_toggle_btn = QPushButton('Agregar observación')
        self.obs_toggle_btn.setCheckable(True)
        self.obs_toggle_btn.setCursor(Qt.PointingHandCursor)
        self.obs_toggle_btn.setStyleSheet(
            'QPushButton { background: #fafaf7; color: #1c1c1e;'
            ' border: 1px solid #dcd6c8; padding: 6px 12px;'
            ' border-radius: 6px; font-size: 10pt; }'
            'QPushButton:checked { background: #fbeee5; border-color: #c1521f;'
            ' color: #a3441a; }'
            'QPushButton:hover { background: #dcd6c8; }'
        )
        self.obs_toggle_btn.clicked.connect(self._toggle_obs)
        obs_row.addWidget(self.obs_toggle_btn)
        obs_row.addStretch()
        layout.addLayout(obs_row)

        self.obs_edit = QTextEdit()
        self.obs_edit.setFont(QFont('Segoe UI', 10))
        self.obs_edit.setPlaceholderText('Ej: falta producto en stock, pedir al proveedor...')
        self.obs_edit.setFixedHeight(80)
        self.obs_edit.setVisible(False)
        layout.addWidget(self.obs_edit)

        btns = QDialogButtonBox(QDialogButtonBox.Ok | QDialogButtonBox.Cancel)
        btns.button(QDialogButtonBox.Ok).setText('Agregar al carrito')
        btns.button(QDialogButtonBox.Cancel).setText('Cancelar')
        btns.accepted.connect(self._on_ok)
        btns.rejected.connect(self.reject)
        layout.addWidget(btns)

        self.name_input.setFocus()

    def _toggle_obs(self):
        checked = self.obs_toggle_btn.isChecked()
        self.obs_edit.setVisible(checked)
        self.obs_toggle_btn.setText('Quitar observacion' if checked else 'Agregar observacion')
        if checked:
            self.obs_edit.setFocus()
        self.adjustSize()

    def _on_ok(self):
        name = self.name_input.text().strip()
        if not name:
            QMessageBox.warning(self, 'Varios', 'Ingresa una descripcion.')
            self.name_input.setFocus()
            return
        try:
            price = float(self.price_input.text().strip() or 0)
        except ValueError:
            price = 0.0
        if price <= 0:
            QMessageBox.warning(self, 'Varios', 'El precio debe ser mayor a cero.')
            self.price_input.setFocus()
            return
        self.product_name = name
        self.unit_price   = price
        self.qty          = float(self.qty_input.value())
        if self.obs_toggle_btn.isChecked():
            self.observation = self.obs_edit.toPlainText().strip()
        else:
            self.observation = ''
        self.accept()
