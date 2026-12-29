"""
Sales History View - Full sales history with filters and detail view
"""
import logging
import os
import platform
import subprocess
from datetime import datetime, timedelta, timezone
from pos_system.utils.firebase_sync import now_ar

_TZ_AR = timezone(timedelta(hours=-3))

def _fmt_qty(q):
    """Formatea cantidades: 1.0 -> '1', 0.3 -> '0.3', 2.55 -> '2.55'."""
    q = float(q or 0)
    if q == int(q):
        return str(int(q))
    return f"{q:.2f}".rstrip('0').rstrip('.')

def _parse_ar(s):
    try:
        dt = datetime.fromisoformat(str(s))
    except (ValueError, TypeError):
        return datetime.now(_TZ_AR).replace(tzinfo=None)
    if dt.tzinfo is not None:
        return dt.astimezone(_TZ_AR).replace(tzinfo=None)
    return dt
from PyQt5.QtWidgets import (QWidget, QVBoxLayout, QHBoxLayout, QTableWidget,
                             QTableWidgetItem, QPushButton, QLabel, QComboBox,
                             QDialog, QFormLayout, QMessageBox, QHeaderView,
                             QDateEdit, QFrame, QSplitter, QGroupBox, QScrollArea,
                             QDialogButtonBox, QDoubleSpinBox, QStackedWidget)
from PyQt5.QtCore import Qt, QDate, QThread, pyqtSignal
from PyQt5.QtGui import QFont, QColor
from pos_system.ui.hilos import arrancar_hilo
from pos_system.ui.tablas import alinear_cabecera
from pos_system.ui.theme import COLORS as _T

# Constantes cacheadas para evitar instanciar QFont/QColor por cada celda
# durante refresh_data y _show_sale_detail (causa lag con cientos de ventas).
_FONT_BOLD_9     = QFont('Segoe UI', 9, QFont.Bold)
_FONT_NORMAL_9   = QFont('Segoe UI', 9)
_FONT_STRIKE_9   = QFont('Segoe UI', 9); _FONT_STRIKE_9.setStrikeOut(True)
_COLOR_GREEN     = QColor('#3d7a3a')
_COLOR_BLUE      = QColor('#c1521f')
_COLOR_RED       = QColor('#a01616')
_COLOR_GRAY      = QColor('#9b958a')
_COLOR_PURPLE    = QColor('#6b3fa0')
# Cómo se lee cada medio de pago en la lista y en el diálogo de edición. El
# Pago Mixto se mostraba como "Transferencia" y al editarlo se convertía en
# una: la venta perdía la mitad que se había cobrado en mano.
_ETIQUETA_PAGO = {'cash': 'Efectivo', 'transfer': 'Transferencia', 'mixed': 'Mixto'}
_COLOR_PAGO    = {'cash': _COLOR_GREEN, 'transfer': _COLOR_BLUE, 'mixed': _COLOR_PURPLE}
# Paginación: 30 ventas por página. Al llegar al fondo del scroll, la UI
# carga las siguientes 30 desde SQLite (que ya está sincronizado con Firebase
# en background). Así evitamos traer miles de filas a memoria y romper PCs
# de menor RAM. SQLite con LIMIT/OFFSET es O(1) por página para queries con
# fechas indexadas.
_PAGE_SIZE = 30
# Cuando el scroll está a < N filas del fondo, disparar la siguiente página.
# Pre-carga sutil para que el usuario no vea el "salto" al llegar al final.
_PREFETCH_THRESHOLD_ROWS = 5

from pos_system.models.sale import Sale
from pos_system.database.db_manager import DatabaseManager
from pos_system.utils.pdf_generator import PDFGenerator
from pos_system.utils.formato import plata

logger = logging.getLogger(__name__)


class _SalesLoaderThread(QThread):
    """Runs the sales query on a background thread so the UI never blocks.

    Emite `(sales, offset)` para que la UI distinga entre carga inicial
    (offset=0 → reemplazar tabla) y append (offset>0 → agregar filas).
    """
    results_ready = pyqtSignal(list, int)

    def __init__(self, sale_model, from_date, to_date, payment_type, limit,
                 offset=0, parent=None):
        super().__init__(parent)
        self._sale_model  = sale_model
        self._from_date   = from_date
        self._to_date     = to_date
        self._payment     = payment_type
        self._limit       = limit
        self._offset      = offset

    def run(self):
        try:
            sales = self._sale_model.get_all(
                start_date=self._from_date,
                end_date=self._to_date,
                payment_type=self._payment,
                limit=self._limit,
                offset=self._offset,
            )
        except Exception as e:
            logger.error(f"SalesLoaderThread: {e}")
            sales = []
        self.results_ready.emit(sales, self._offset)


class SalesHistoryView(QWidget):
    """Vista de historial completo de ventas con filtros"""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.db = DatabaseManager()
        self.sale_model = Sale(self.db)
        self.pdf_generator = PDFGenerator()

        # Estado de paginación. Se resetea con cada nueva búsqueda/filtro.
        self._page_offset = 0          # cuántas filas ya cargadas
        self._all_loaded  = False      # True cuando la última página vino vacía
        self._loading_more = False     # lock anti doble-disparo del scroll
        # Totales acumulados (para que el resumen siga siendo correcto al
        # agregar filas via scroll — sin re-sumar toda la tabla).
        self._total_sum = 0.0
        self._cash_sum  = 0.0
        self._transfer_sum = 0.0

        self.init_ui()

    def open_pdf(self, pdf_path):
        try:
            if platform.system() == 'Windows':
                os.startfile(pdf_path)
            elif platform.system() == 'Darwin':
                subprocess.run(['open', pdf_path])
            else:
                subprocess.run(['xdg-open', pdf_path])
        except Exception as e:
            logger.error(f"Error abriendo PDF: {e}")

    def init_ui(self):
        layout = QVBoxLayout(self)
        layout.setContentsMargins(20, 16, 20, 16)
        layout.setSpacing(12)

        # ── Header: título + subtítulo ──
        head_col = QVBoxLayout(); head_col.setSpacing(1); head_col.setContentsMargins(0, 0, 0, 0)
        title = QLabel('Historial de Ventas')
        title.setObjectName('tituloVista')
        head_col.addWidget(title)
        subtitle = QLabel('Buscá una venta, revisá su detalle y reimprimí o facturá desde acá.')
        subtitle.setStyleSheet(f'color:{_T["text_muted"]}; font-size:12px; background:transparent;')
        head_col.addWidget(subtitle)
        layout.addLayout(head_col)

        # ── Filtros — con scroll horizontal si la pantalla es chica ──
        filter_scroll = QScrollArea()
        filter_scroll.setWidgetResizable(True)
        filter_scroll.setMaximumHeight(64)
        filter_scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarAsNeeded)
        filter_scroll.setVerticalScrollBarPolicy(Qt.ScrollBarAlwaysOff)
        filter_scroll.setFrameShape(QFrame.NoFrame)
        filter_scroll.setStyleSheet('QScrollArea { background:transparent; border:none; }')

        filter_frame = QFrame()
        filter_frame.setObjectName('filtrosHist')
        filter_frame.setStyleSheet(
            f'QFrame#filtrosHist {{ background:{_T["surface"]}; border:1px solid {_T["border"]}; border-radius:8px; }}'
        )
        filter_layout = QHBoxLayout(filter_frame)
        filter_layout.setContentsMargins(12, 8, 12, 8)
        filter_layout.setSpacing(8)

        input_qss = (
            f"QDateEdit, QComboBox {{ border:1px solid {_T['border']}; border-radius:6px;"
            f" background:{_T['surface']}; padding:4px 10px; color:{_T['text']}; }}"
            f"QDateEdit:focus, QComboBox:focus {{ border-color:{_T['accent']}; }}"
            f"QComboBox::drop-down, QDateEdit::drop-down {{ border:none; width:20px; }}"
        )
        flabel_qss = f'color:{_T["text_muted"]}; font-size:11px; font-weight:600; background:transparent;'

        def _flabel(txt):
            l = QLabel(txt); l.setStyleSheet(flabel_qss); return l

        # Rango de fechas
        filter_layout.addWidget(_flabel('Desde'))
        self.from_date = QDateEdit()
        self.from_date.setCalendarPopup(True)
        self.from_date.setDate(QDate.currentDate().addDays(-30))
        self.from_date.setDisplayFormat('dd/MM/yyyy')
        self.from_date.setMinimumHeight(34); self.from_date.setMinimumWidth(118)
        self.from_date.setStyleSheet(input_qss)
        filter_layout.addWidget(self.from_date)

        filter_layout.addWidget(_flabel('Hasta'))
        self.to_date = QDateEdit()
        self.to_date.setCalendarPopup(True)
        self.to_date.setDate(QDate.currentDate())
        self.to_date.setDisplayFormat('dd/MM/yyyy')
        self.to_date.setMinimumHeight(34); self.to_date.setMinimumWidth(118)
        self.to_date.setStyleSheet(input_qss)
        filter_layout.addWidget(self.to_date)

        # Tipo de pago
        filter_layout.addWidget(_flabel('Pago'))
        self.payment_filter = QComboBox()
        self.payment_filter.addItem('Todos', None)
        self.payment_filter.addItem('Efectivo', 'cash')
        self.payment_filter.addItem('Transferencia', 'transfer')
        self.payment_filter.setMinimumHeight(34); self.payment_filter.setMinimumWidth(120)
        self.payment_filter.setStyleSheet(input_qss)
        filter_layout.addWidget(self.payment_filter)

        filter_layout.addSpacing(4)

        # Botones de rango rápido
        range_btn_style = (
            f"QPushButton {{ background:{_T['surface_alt']}; color:{_T['text_muted']};"
            f" border:1px solid {_T['border']}; border-radius:6px;"
            f" padding:4px 12px; font-size:11px; font-weight:700;"
            f" min-height:32px; min-width:52px; }}"
            f"QPushButton:hover {{ background:{_T['accent']}; color:white; border-color:{_T['accent']}; }}"
        )
        for label, slot in [('Hoy', self._set_today), ('7 días', self._set_week), ('30 días', self._set_month)]:
            btn = QPushButton(label)
            btn.setStyleSheet(range_btn_style)
            btn.setCursor(Qt.PointingHandCursor)
            btn.clicked.connect(slot)
            filter_layout.addWidget(btn)

        filter_layout.addStretch()

        search_btn = QPushButton('Buscar')
        search_btn.setCursor(Qt.PointingHandCursor)
        search_btn.setStyleSheet(
            f"QPushButton {{ background:{_T['accent']}; color:white; border:none;"
            f" border-radius:6px; padding:4px 20px; font-weight:700; min-height:34px; }}"
            f"QPushButton:hover {{ background:{_T['accent_hover']}; }}"
        )
        search_btn.clicked.connect(self.refresh_data)
        filter_layout.addWidget(search_btn)
        self._search_btn = search_btn

        filter_scroll.setWidget(filter_frame)
        layout.addWidget(filter_scroll)

        # ── Splitter: tabla ventas + detalle ──
        splitter = QSplitter(Qt.Vertical)
        splitter.setHandleWidth(8)
        splitter.setStyleSheet('QSplitter::handle { background:transparent; }')

        # ── Tabla principal de ventas (dentro de un stack con estado vacío) ──
        self.sales_table = QTableWidget()
        self.sales_table.setColumnCount(7)
        self.sales_table.setHorizontalHeaderLabels(
            ['ID', 'Fecha y Hora', 'Tipo de Pago', 'Total', 'Recibido', 'Vuelto', 'Descuento']
        )
        alinear_cabecera(self.sales_table, derecha=(3, 4, 5, 6), centro=(0, 2))
        self.sales_table.setSelectionBehavior(QTableWidget.SelectRows)
        self.sales_table.setSelectionMode(QTableWidget.SingleSelection)
        self.sales_table.setEditTriggers(QTableWidget.NoEditTriggers)
        self.sales_table.setAlternatingRowColors(True)
        self.sales_table.setShowGrid(False)
        self.sales_table.verticalHeader().setVisible(False)
        self.sales_table.setStyleSheet(self._table_qss())
        _sh = self.sales_table.horizontalHeader()
        _sh.setHighlightSections(False)
        _sh.setSectionResizeMode(0, QHeaderView.Fixed)
        _sh.setSectionResizeMode(1, QHeaderView.Stretch)
        for _c in (2, 3, 4, 5, 6):
            _sh.setSectionResizeMode(_c, QHeaderView.Fixed)
        self.sales_table.setColumnWidth(0, 76)
        self.sales_table.setColumnWidth(2, 130)
        self.sales_table.setColumnWidth(3, 120)
        self.sales_table.setColumnWidth(4, 110)
        self.sales_table.setColumnWidth(5, 100)
        self.sales_table.setColumnWidth(6, 116)
        # Una sola conexión: itemSelectionChanged. Antes había dos
        # (currentRowChanged + itemSelectionChanged) y ambas disparaban
        # _show_sale_detail en cada selección → get_by_id() x2 en cada click.
        self.sales_table.itemSelectionChanged.connect(self._on_selection_changed)

        # Stack: tabla (índice 0) ↔ estado vacío (índice 1)
        self._sales_stack = QStackedWidget()
        self._sales_stack.addWidget(self.sales_table)
        self._sales_stack.addWidget(self._build_empty_state())
        splitter.addWidget(self._sales_stack)

        # ── Panel de detalle ──
        detail_widget = QWidget()
        detail_layout = QVBoxLayout(detail_widget)
        detail_layout.setContentsMargins(0, 6, 0, 0)
        detail_layout.setSpacing(8)

        detail_header = QHBoxLayout(); detail_header.setSpacing(8)
        detail_title = QLabel('Detalle de la Venta')
        detail_title.setObjectName('tituloSeccion')
        detail_header.addWidget(detail_title)
        detail_header.addStretch()

        accent_btn_qss = (
            f"QPushButton {{ background:{_T['accent']}; color:white; border:none;"
            f" border-radius:6px; padding:6px 16px; font-weight:700; min-height:34px; }}"
            f"QPushButton:hover {{ background:{_T['accent_hover']}; }}"
            f"QPushButton:disabled {{ background:{_T['border']}; color:{_T['text_dim']}; }}"
        )
        quiet_btn_qss = (
            f"QPushButton {{ background:{_T['surface']}; color:{_T['text']};"
            f" border:1px solid {_T['border']}; border-radius:6px; padding:6px 16px;"
            f" font-weight:600; min-height:34px; }}"
            f"QPushButton:hover {{ background:{_T['surface_alt']}; border-color:{_T['text_dim']}; }}"
            f"QPushButton:disabled {{ background:{_T['surface']}; color:{_T['text_dim']};"
            f" border-color:{_T['border_soft']}; }}"
        )
        success_btn_qss = (
            f"QPushButton {{ background:{_T['success']}; color:white; border:none;"
            f" border-radius:6px; padding:6px 16px; font-weight:700; min-height:34px; }}"
            f"QPushButton:hover {{ background:#2f5e2c; }}"
            f"QPushButton:disabled {{ background:{_T['border']}; color:{_T['text_dim']}; }}"
        )

        self.edit_btn = QPushButton('Editar venta')
        self.edit_btn.setEnabled(False)
        self.edit_btn.setCursor(Qt.PointingHandCursor)
        self.edit_btn.setStyleSheet(quiet_btn_qss)
        self.edit_btn.clicked.connect(self._edit_current_sale)
        detail_header.addWidget(self.edit_btn)

        self.reprint_btn = QPushButton('Reimprimir ticket')
        self.reprint_btn.setEnabled(False)
        self.reprint_btn.setCursor(Qt.PointingHandCursor)
        self.reprint_btn.setStyleSheet(quiet_btn_qss)
        self.reprint_btn.clicked.connect(self._reprint_ticket)
        detail_header.addWidget(self.reprint_btn)

        self.facturar_btn = QPushButton('Facturar AFIP')
        self.facturar_btn.setEnabled(False)
        self.facturar_btn.setCursor(Qt.PointingHandCursor)
        self.facturar_btn.setStyleSheet(success_btn_qss)
        self.facturar_btn.setToolTip(
            'Emite una Factura Electrónica AFIP sobre esta venta histórica.\n'
            'Te pide elegir el perfil ARCA y el cliente — no tenés que volver\n'
            'a cargar los ítems.'
        )
        self.facturar_btn.clicked.connect(self._facturar_current_sale)
        detail_header.addWidget(self.facturar_btn)
        detail_layout.addLayout(detail_header)

        self.detail_table = QTableWidget()
        self.detail_table.setColumnCount(6)
        self.detail_table.setHorizontalHeaderLabels(['Producto', 'Precio Orig.', 'Precio Unit.', 'Cantidad', 'Descuento', 'Subtotal'])
        alinear_cabecera(self.detail_table, derecha=(1, 2, 4, 5), centro=(3,))
        self.detail_table.setEditTriggers(QTableWidget.NoEditTriggers)
        self.detail_table.setSelectionMode(QTableWidget.NoSelection)
        self.detail_table.setAlternatingRowColors(True)
        self.detail_table.setShowGrid(False)
        self.detail_table.verticalHeader().setVisible(False)
        self.detail_table.verticalHeader().setDefaultSectionSize(30)
        self.detail_table.setStyleSheet(self._table_qss())
        _dh = self.detail_table.horizontalHeader()
        _dh.setHighlightSections(False)
        _dh.setSectionResizeMode(0, QHeaderView.Stretch)
        for _c in (1, 2, 3, 4, 5):
            _dh.setSectionResizeMode(_c, QHeaderView.Fixed)
        self.detail_table.setColumnWidth(1, 110)
        self.detail_table.setColumnWidth(2, 110)
        self.detail_table.setColumnWidth(3, 90)
        self.detail_table.setColumnWidth(4, 128)
        self.detail_table.setColumnWidth(5, 120)
        detail_layout.addWidget(self.detail_table)

        splitter.addWidget(detail_widget)
        splitter.setStretchFactor(0, 1)
        splitter.setStretchFactor(1, 1)
        splitter.setSizes([420, 340])
        layout.addWidget(splitter, 1)

        # ── Resumen de totales (banner limpio, sin franja lateral) ──
        self.summary_label = QLabel('')
        self.summary_label.setTextFormat(Qt.RichText)
        self.summary_label.setStyleSheet(
            f'background:{_T["surface"]}; border:1px solid {_T["border"]};'
            f' border-radius:8px; padding:10px 16px; font-size:12px; color:{_T["text"]};'
        )
        self.summary_label.setFont(QFont('Segoe UI', 10, QFont.Bold))
        layout.addWidget(self.summary_label)

        self._current_sale_id = None
        self._loader_thread   = None

        # Scroll infinito: cuando el usuario llegue cerca del fondo de la tabla,
        # disparamos la carga de la siguiente página de 30. El listener filtra
        # por umbral (_PREFETCH_THRESHOLD_ROWS) para precargar antes del final.
        vbar = self.sales_table.verticalScrollBar()
        vbar.valueChanged.connect(self._on_table_scroll)

        self.refresh_data()

    def _table_qss(self):
        """Estilo compartido para las tablas (consistente con el carrito de Ventas)."""
        return (
            f"QTableWidget {{ border:1px solid {_T['border']}; border-radius:8px;"
            f" background:{_T['surface']}; alternate-background-color:{_T['surface_alt']};"
            f" gridline-color:{_T['border_soft']}; outline:none; }}"
            f"QTableWidget::item {{ padding:4px 10px; border:none; color:{_T['text']}; }}"
            f"QTableWidget::item:selected {{ background:{_T['accent_soft']}; color:{_T['text']}; }}"
            f"QHeaderView::section {{ background:{_T['surface_alt']}; color:{_T['text_muted']};"
            f" padding:8px 10px; border:none; border-bottom:1px solid {_T['border']};"
            f" font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.4px; }}"
            f"QScrollBar:vertical {{ background:transparent; width:10px; margin:2px; }}"
            f"QScrollBar::handle:vertical {{ background:{_T['border']}; border-radius:5px; min-height:30px; }}"
            f"QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical {{ height:0; }}"
        )

    def _build_empty_state(self):
        """Widget mostrado cuando no hay ventas en el rango."""
        w = QFrame()
        w.setStyleSheet(
            f"QFrame {{ background:{_T['surface']}; border:1px solid {_T['border']};"
            f" border-radius:8px; }}"
        )
        v = QVBoxLayout(w); v.setContentsMargins(20, 20, 20, 20); v.setSpacing(6)
        v.addStretch(1)
        icon = QLabel('🗂'); icon.setAlignment(Qt.AlignCenter)
        icon.setStyleSheet(f'font-size:30px; background:transparent; border:none; color:{_T["text_dim"]};')
        v.addWidget(icon)
        t = QLabel('No hay ventas en el rango seleccionado')
        t.setAlignment(Qt.AlignCenter)
        t.setStyleSheet(f'color:{_T["text"]}; font-size:14px; font-weight:700; background:transparent; border:none;')
        v.addWidget(t)
        s = QLabel('Probá ampliar las fechas o cambiar el filtro de pago.')
        s.setAlignment(Qt.AlignCenter)
        s.setStyleSheet(f'color:{_T["text_muted"]}; font-size:12px; background:transparent; border:none;')
        v.addWidget(s)
        v.addStretch(1)
        return w

    def _set_today(self):
        self.from_date.setDate(QDate.currentDate())
        self.to_date.setDate(QDate.currentDate())
        self.refresh_data()

    def _set_week(self):
        self.from_date.setDate(QDate.currentDate().addDays(-7))
        self.to_date.setDate(QDate.currentDate())
        self.refresh_data()

    def _set_month(self):
        self.from_date.setDate(QDate.currentDate().addDays(-30))
        self.to_date.setDate(QDate.currentDate())
        self.refresh_data()

    def refresh_data(self):
        """Carga inicial (página 1). Resetea offset, totales y limpia tabla."""
        # If a previous load is still running, ignore — it will populate when done.
        if self._loader_thread and self._loader_thread.isRunning():
            return

        self._page_offset = 0
        self._all_loaded = False
        self._loading_more = False
        self._total_sum = 0.0
        self._cash_sum  = 0.0
        self._transfer_sum = 0.0

        # Limpiar tabla antes de la primera página — evita parpadeo si tarda
        # y deja la grilla vacía mientras suena "Cargando...".
        self.sales_table.blockSignals(True)
        self.sales_table.setRowCount(0)
        self.sales_table.blockSignals(False)

        self._launch_page_load(offset=0, set_loading_label=True)

    def _load_more(self):
        """Carga la siguiente página de 30 (scroll infinito)."""
        if self._all_loaded or self._loading_more:
            return
        if self._loader_thread and self._loader_thread.isRunning():
            return
        self._loading_more = True
        self._launch_page_load(offset=self._page_offset, set_loading_label=False)

    def _launch_page_load(self, offset, set_loading_label):
        from_date    = self.from_date.date().toString('yyyy-MM-dd') + ' 00:00:00'
        to_date      = self.to_date.date().toString('yyyy-MM-dd') + ' 23:59:59'
        payment_type = self.payment_filter.currentData()

        if set_loading_label:
            self.summary_label.setText('Cargando...')
        self._search_btn.setEnabled(False)

        self._loader_thread = _SalesLoaderThread(
            self.sale_model, from_date, to_date, payment_type,
            limit=_PAGE_SIZE, offset=offset
        )
        self._loader_thread.results_ready.connect(self._on_sales_loaded)
        arrancar_hilo(self._loader_thread)

    def _on_table_scroll(self, value):
        """Listener del scrollbar: si el usuario llegó cerca del fondo, prefetch."""
        if self._all_loaded or self._loading_more:
            return
        vbar = self.sales_table.verticalScrollBar()
        # Disparar cuando le falta < umbral filas para llegar al final.
        # rowHeight es 36; usamos una estimación basada en el porcentaje
        # del scroll para no sumar trabajo en cada movimiento.
        max_val = vbar.maximum()
        if max_val <= 0:
            return
        # < 5 filas del fondo = ~85% del scroll para tablas razonables.
        if value >= max_val - (_PREFETCH_THRESHOLD_ROWS * 36):
            self._load_more()

    def _on_sales_loaded(self, sales, offset):
        self._search_btn.setEnabled(True)
        is_initial = (offset == 0)

        # Si la página vino vacía, marcamos "todo cargado" y salimos.
        if not sales:
            self._all_loaded = True
            self._loading_more = False
            if is_initial:
                # Caso especial: rango sin ventas — estado vacío + resumen en cero.
                self.sales_table.setRowCount(0)
                self._sales_stack.setCurrentIndex(1)   # mostrar estado vacío
                self._update_summary()
                # Limpiar detalle
                self.detail_table.setRowCount(0)
                self.reprint_btn.setEnabled(False)
                self.edit_btn.setEnabled(False)
                if hasattr(self, 'facturar_btn'):
                    self.facturar_btn.setEnabled(False)
                self._current_sale_id = None
            else:
                # Append vacío — actualizar el resumen para sacar el "+ cargar más".
                self._update_summary()
            return

        # Hay ventas → asegurar que se vea la tabla (no el estado vacío)
        self._sales_stack.setCurrentIndex(0)

        # Bloquear señales y repaints durante el populate — cada setItem
        # puede disparar selectionChanged → _show_sale_detail → query SQLite.
        tbl = self.sales_table
        tbl.blockSignals(True)
        tbl.setUpdatesEnabled(False)
        if is_initial:
            tbl.clearSelection()
        try:
            start_row = 0 if is_initial else tbl.rowCount()
            new_total_rows = start_row + len(sales)
            tbl.setRowCount(new_total_rows)

            for i, sale in enumerate(sales):
                row = start_row + i
                tbl.setRowHeight(row, 38)

                id_item = QTableWidgetItem(str(sale['id']))
                id_item.setTextAlignment(Qt.AlignCenter)
                id_item.setData(Qt.UserRole, sale['id'])
                tbl.setItem(row, 0, id_item)

                try:
                    dt = _parse_ar(sale['created_at'])
                    date_str = dt.strftime('%d/%m/%Y %H:%M:%S')
                except Exception:
                    date_str = sale['created_at']
                tbl.setItem(row, 1, QTableWidgetItem(date_str))

                ptype = sale['payment_type']
                ptype_label = _ETIQUETA_PAGO.get(ptype, 'Transferencia')
                ptype_item = QTableWidgetItem(ptype_label)
                ptype_item.setTextAlignment(Qt.AlignCenter)
                ptype_item.setForeground(_COLOR_PAGO.get(ptype, _COLOR_BLUE))
                tbl.setItem(row, 2, ptype_item)

                total = sale['total_amount']
                total_item = QTableWidgetItem(plata(total))
                total_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                total_item.setFont(_FONT_BOLD_9)
                tbl.setItem(row, 3, total_item)

                received = sale.get('cash_received', 0) or 0
                change = sale.get('change_given', 0) or 0
                rec_item = QTableWidgetItem(plata(received) if received > 0 else '-')
                rec_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                tbl.setItem(row, 4, rec_item)

                chg_item = QTableWidgetItem(plata(change) if change > 0 else '-')
                chg_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                tbl.setItem(row, 5, chg_item)

                discount = sale.get('discount', 0) or 0
                disc_item = QTableWidgetItem(f'-{plata(discount)}' if discount > 0 else '-')
                disc_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                if discount > 0:
                    disc_item.setForeground(_COLOR_RED)
                tbl.setItem(row, 6, disc_item)

                # Acumular totales en el estado de la vista (no en locales) para
                # que las páginas siguientes sumen sobre lo que ya había.
                self._total_sum += total
                if ptype == 'cash':
                    self._cash_sum += total
                else:
                    self._transfer_sum += total
        finally:
            tbl.setUpdatesEnabled(True)
            tbl.blockSignals(False)

        # Avanzar el offset para la próxima página.
        self._page_offset = offset + len(sales)
        # Si esta página vino corta, ya no hay más para pedir.
        if len(sales) < _PAGE_SIZE:
            self._all_loaded = True
        self._loading_more = False

        self._update_summary()

        if is_initial:
            # Limpiar detalle sólo al recargar desde cero.
            self.detail_table.setRowCount(0)
            self.reprint_btn.setEnabled(False)
            self.edit_btn.setEnabled(False)
            if hasattr(self, 'facturar_btn'):
                self.facturar_btn.setEnabled(False)
            self._current_sale_id = None

    def _update_summary(self):
        count = self.sales_table.rowCount()
        avg = self._total_sum / count if count > 0 else 0
        if self._all_loaded:
            hint = ''
        else:
            hint = ' <span style="color:#9b958a">· bajá para cargar más</span>'
        self.summary_label.setText(
            f'<b>{count}</b> ventas{hint}  |  '
            f'Total: <b>{plata(self._total_sum)}</b>  |  '
            f'Efectivo: <b>{plata(self._cash_sum)}</b>  |  '
            f'Virtual: <b>{plata(self._transfer_sum)}</b>  |  '
            f'Promedio: <b>{plata(avg)}</b>'
        )

    def _on_selection_changed(self):
        row = self.sales_table.currentRow()
        self._show_sale_detail(row)

    def _show_sale_detail(self, row):
        if row < 0:
            return
        id_item = self.sales_table.item(row, 0)
        if not id_item:
            return
        sale_id = id_item.data(Qt.UserRole)
        # Evitar re-cargar si ya está mostrado (la doble-conexión vieja causaba esto;
        # ahora con una sola conexión sigue siendo barato pero ahorra un get_by_id).
        if sale_id == self._current_sale_id:
            return
        self._current_sale_id = sale_id

        sale = self.sale_model.get_by_id(sale_id)
        if not sale:
            return

        items = sale.get('items', [])
        dt = self.detail_table
        dt.blockSignals(True)
        dt.setUpdatesEnabled(False)
        try:
            dt.setRowCount(len(items))
            for r, item in enumerate(items):
                dt.setRowHeight(r, 34)
                # Si el item tiene color de conjunto y el nombre no lo trae,
                # lo prefijamos para que quede visible en el detalle.
                _name = item['product_name'] or ''
                _color = (item.get('conjunto_color') or '').strip()
                if _color and not _name.startswith(f'[{_color}]'):
                    _name = f'[{_color}]  {_name}'
                dt.setItem(r, 0, QTableWidgetItem(_name))

                orig_price = item.get('original_price', 0) or item.get('unit_price', 0)
                orig_item = QTableWidgetItem(plata(orig_price))
                orig_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                if orig_price != item['unit_price']:
                    orig_item.setForeground(_COLOR_GRAY)
                    orig_item.setFont(_FONT_STRIKE_9)
                dt.setItem(r, 1, orig_item)

                price_item = QTableWidgetItem(plata(item['unit_price']))
                price_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                if orig_price != item['unit_price']:
                    price_item.setForeground(_COLOR_GREEN)
                dt.setItem(r, 2, price_item)

                qty_item = QTableWidgetItem(_fmt_qty(item['quantity']))
                qty_item.setTextAlignment(Qt.AlignCenter)
                dt.setItem(r, 3, qty_item)

                disc_amount = item.get('discount_amount', 0) or 0
                disc_type = item.get('discount_type', '') or ''
                disc_val = item.get('discount_value', 0) or 0
                if disc_amount > 0:
                    if disc_type == 'percentage':
                        disc_text = f"-{plata(disc_amount)} ({disc_val:.0f}%)"
                    else:
                        disc_text = f"-{plata(disc_amount)}"
                else:
                    disc_text = '-'
                disc_item = QTableWidgetItem(disc_text)
                disc_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                if disc_amount > 0:
                    disc_item.setForeground(_COLOR_RED)
                dt.setItem(r, 4, disc_item)

                sub_item = QTableWidgetItem(plata(item['subtotal']))
                sub_item.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                sub_item.setFont(_FONT_BOLD_9)
                dt.setItem(r, 5, sub_item)
        finally:
            dt.setUpdatesEnabled(True)
            dt.blockSignals(False)

        self.reprint_btn.setEnabled(True)
        self.edit_btn.setEnabled(True)
        if hasattr(self, 'facturar_btn'):
            self.facturar_btn.setEnabled(True)

    def _edit_current_sale(self):
        if not self._current_sale_id:
            return
        sale = self.sale_model.get_by_id(self._current_sale_id)
        if not sale:
            QMessageBox.warning(self, 'Venta', 'No se encontró la venta seleccionada.')
            return
        dlg = EditSaleDialog(self, sale=sale)
        if dlg.exec_() != QDialog.Accepted:
            return

        try:
            updated = self.sale_model.update(
                sale_id=self._current_sale_id,
                payment_type=dlg.new_payment_type,
                items_updates=dlg.items_updates,
            )
            if not updated:
                QMessageBox.critical(self, 'Error', 'No se pudo actualizar la venta.')
                return
        except Exception as e:
            QMessageBox.critical(self, 'Error', f'Error al actualizar la venta:\n{e}')
            return

        # Resync a Firebase (venta + detalle + historial + mensual + cierre)
        try:
            from pos_system.utils.firebase_sync import get_firebase_sync
            fb = get_firebase_sync()
            if fb:
                fb.resync_sale_after_edit(self._current_sale_id, self.db)
        except Exception as e:
            logger.warning(f"Firebase resync tras edición: {e}")

        # Refrescar UI local
        self.refresh_data()
        # Refrescar otras vistas (cash_view, dashboard, etc.)
        try:
            w = self.parent()
            while w is not None and not hasattr(w, 'refresh_all_views'):
                w = w.parent()
            if w is not None:
                w.refresh_all_views()
        except Exception:
            pass

        QMessageBox.information(self, 'Venta actualizada',
            f"Venta #{self._current_sale_id} actualizada.\n"
            f"Nuevo total: {plata(updated['total_amount'])}\n"
            f"Pago: {_ETIQUETA_PAGO.get(updated['payment_type'], 'Transferencia')}")

    def _facturar_current_sale(self):
        """Abre el FacturaDialog para emitir factura AFIP sobre una venta histórica.

        Flujo:
          1. Pre-diálogo: pide elegir perfil ARCA + cliente (de la BD local).
          2. Abre el FacturaDialog con todo pre-cargado (items, total, perfil,
             cliente, tipo C por defecto).
          3. El usuario solo confirma y emite.
        """
        if not self._current_sale_id:
            QMessageBox.information(self, 'Sin selección',
                'Seleccioná una venta del historial para facturar.')
            return
        sale = self.sale_model.get_by_id(self._current_sale_id)
        if not sale:
            QMessageBox.warning(self, 'Venta', 'No se encontró la venta seleccionada.')
            return
        if not sale.get('items'):
            QMessageBox.warning(self, 'Sin ítems',
                'La venta no tiene ítems registrados — no se puede facturar.')
            return

        # Paso 1: pedir perfil + cliente
        pre = _PreFacturaDialog(self)
        if pre.exec_() != QDialog.Accepted:
            return
        perfil = pre.selected_perfil
        cliente_data = pre.selected_cliente  # puede ser None (Consumidor Final)

        if not perfil:
            QMessageBox.warning(self, 'Sin perfil',
                'Necesitás elegir un perfil ARCA para facturar.')
            return

        # Paso 2: abrir FacturaDialog con todo precargado
        try:
            from pos_system.ui.factura_dialog import FacturaDialog
            auto_virt = (sale.get('payment_type') == 'transfer')
            dlg = FacturaDialog(
                self, sale=sale, auto_virtual=auto_virt,
                perfil=perfil, cliente_data=cliente_data,
            )
            dlg.exec_()
            self.refresh_data()
        except Exception as e:
            logger.exception('Error abriendo FacturaDialog desde historial')
            QMessageBox.critical(self, 'Error',
                f'No se pudo abrir el diálogo de facturación:\n{e}')

    def _reprint_ticket(self):
        if not self._current_sale_id:
            return
        sale = self.sale_model.get_by_id(self._current_sale_id)
        if not sale:
            return
        try:
            cajero_name = (sale.get('cajero')
                           or sale.get('username')
                           or sale.get('turno_nombre')
                           or '')
            # Impresión nativa Qt: abre el diálogo de impresión de Windows
            # con la lista de impresoras instaladas. No hay PDF intermedio
            # ni dependencia de visor — funciona en cualquier PC con PyQt5.
            from pos_system.utils.ticket_printer import imprimir_ticket_no_fiscal
            imprimir_ticket_no_fiscal(
                sale,
                parent=self,
                cajero_name=cajero_name,
                cliente_name='Consumidor Final',
            )
        except Exception as e:
            QMessageBox.critical(self, 'Error', f'No se pudo imprimir el ticket: {e}')


class EditSaleDialog(QDialog):
    """Editar método de pago y precios unitarios de una venta existente."""

    def __init__(self, parent=None, sale=None):
        super().__init__(parent)
        self.sale = sale or {}
        self.items = list(self.sale.get('items') or [])
        self._spins = {}
        self._subtotal_labels = {}
        self.new_payment_type = str(self.sale.get('payment_type') or 'cash')
        self.items_updates = []

        self.setWindowTitle(f"Editar venta #{self.sale.get('id', '')}")
        self.setMinimumSize(720, 460)
        self._build_ui()
        self._recalc_total()

    def _section_label(self, txt):
        l = QLabel(txt)
        l.setStyleSheet(
            f"color:{_T['text_muted']}; font-size:10px; font-weight:700;"
            f" letter-spacing:0.5px; background:transparent;"
        )
        return l

    def _build_ui(self):
        self.setStyleSheet(f"QDialog {{ background:{_T['bg']}; }}")
        layout = QVBoxLayout(self)
        layout.setContentsMargins(18, 16, 18, 16)
        layout.setSpacing(12)

        # ── Encabezado: Venta #id + meta (fecha · pago) ──
        head_col = QVBoxLayout(); head_col.setSpacing(1); head_col.setContentsMargins(0, 0, 0, 0)
        header = QLabel(f"Venta #{self.sale.get('id', '')}")
        header.setFont(QFont('Segoe UI', 15, QFont.Bold))
        header.setStyleSheet(f'color:{_T["text"]}; background:transparent;')
        head_col.addWidget(header)
        try:
            _dt = _parse_ar(self.sale.get('created_at')).strftime('%d/%m/%Y %H:%M')
        except Exception:
            _dt = str(self.sale.get('created_at') or '')
        _pl = _ETIQUETA_PAGO.get(self.new_payment_type, 'Transferencia')
        meta = QLabel(f"{_dt}  ·  {_pl}")
        meta.setStyleSheet(f'color:{_T["text_muted"]}; font-size:12px; background:transparent;')
        head_col.addWidget(meta)
        layout.addLayout(head_col)

        # ── Método de pago (label de sección + combo, sin GroupBox) ──
        layout.addWidget(self._section_label('MÉTODO DE PAGO'))
        pay_row = QHBoxLayout(); pay_row.setContentsMargins(0, 0, 0, 0); pay_row.setSpacing(8)
        self.pay_combo = QComboBox()
        self.pay_combo.addItem('Efectivo', 'cash')
        self.pay_combo.addItem('Transferencia', 'transfer')
        # Mixto está en la lista para que una venta que se cobró mitad y mitad
        # no se convierta sola en transferencia al abrir este diálogo.
        self.pay_combo.addItem('Mixto', 'mixed')
        _orden = {'cash': 0, 'transfer': 1, 'mixed': 2}
        self.pay_combo.setCurrentIndex(_orden.get(self.new_payment_type, 1))
        self.pay_combo.setMinimumHeight(34); self.pay_combo.setMinimumWidth(200)
        self.pay_combo.setStyleSheet(
            f"QComboBox {{ border:1px solid {_T['border']}; border-radius:6px;"
            f" background:{_T['surface']}; padding:4px 10px; color:{_T['text']}; }}"
            f"QComboBox:focus {{ border-color:{_T['accent']}; }}"
            f"QComboBox::drop-down {{ border:none; width:20px; }}"
        )
        self.pay_combo.currentIndexChanged.connect(self._on_payment_changed)
        pay_row.addWidget(self.pay_combo)
        pay_row.addStretch()
        layout.addLayout(pay_row)

        # ── Items ──
        layout.addWidget(self._section_label(f'ÍTEMS ({len(self.items)})'))

        self.table = QTableWidget()
        self.table.setColumnCount(5)
        self.table.setHorizontalHeaderLabels(['Producto', 'Cant.', 'Precio unit.', 'Desc.', 'Subtotal'])
        alinear_cabecera(self.table, derecha=(2, 4), centro=(1, 3))
        self.table.setRowCount(len(self.items))
        self.table.verticalHeader().setVisible(False)
        self.table.verticalHeader().setDefaultSectionSize(44)
        self.table.setEditTriggers(QTableWidget.NoEditTriggers)
        self.table.setSelectionMode(QTableWidget.NoSelection)
        self.table.setShowGrid(False)
        self.table.setStyleSheet(
            f"QTableWidget {{ border:1px solid {_T['border']}; border-radius:8px;"
            f" background:{_T['surface']}; gridline-color:{_T['border_soft']}; outline:none; }}"
            f"QTableWidget::item {{ padding:2px 10px; border:none; color:{_T['text']}; }}"
            f"QHeaderView::section {{ background:{_T['surface_alt']}; color:{_T['text_muted']};"
            f" padding:7px 10px; border:none; border-bottom:1px solid {_T['border']};"
            f" font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.4px; }}"
        )
        hdr = self.table.horizontalHeader()
        hdr.setHighlightSections(False)
        hdr.setSectionResizeMode(0, QHeaderView.Stretch)
        hdr.setSectionResizeMode(1, QHeaderView.Fixed)
        hdr.setSectionResizeMode(2, QHeaderView.Fixed)
        hdr.setSectionResizeMode(3, QHeaderView.Fixed)
        hdr.setSectionResizeMode(4, QHeaderView.Fixed)
        self.table.setColumnWidth(1, 64)
        self.table.setColumnWidth(2, 148)
        self.table.setColumnWidth(3, 96)
        self.table.setColumnWidth(4, 116)

        for row, it in enumerate(self.items):
            name_item = QTableWidgetItem(str(it.get('product_name') or ''))
            name_item.setFlags(name_item.flags() & ~Qt.ItemIsEditable)
            self.table.setItem(row, 0, name_item)

            qty = float(it.get('quantity') or 0)
            qty_item = QTableWidgetItem(_fmt_qty(qty))
            qty_item.setTextAlignment(Qt.AlignCenter)
            qty_item.setFlags(qty_item.flags() & ~Qt.ItemIsEditable)
            self.table.setItem(row, 1, qty_item)

            spin = QDoubleSpinBox()
            spin.setDecimals(2)
            spin.setRange(0.0, 9_999_999.99)
            spin.setSingleStep(100.0)
            spin.setValue(float(it.get('unit_price') or 0))
            spin.setPrefix('$ ')
            spin.setAlignment(Qt.AlignRight | Qt.AlignVCenter)
            spin.setButtonSymbols(QDoubleSpinBox.NoButtons)
            spin.setFixedHeight(32)
            spin.setStyleSheet(
                f"QDoubleSpinBox {{ background:{_T['surface']};"
                f" border:1px solid {_T['border']}; border-radius:6px;"
                f" padding:2px 10px; font-family:'Consolas', monospace;"
                f" font-weight:700; font-size:13px; color:{_T['text']}; }}"
                f"QDoubleSpinBox:focus {{ border-color:{_T['accent']}; }}"
            )
            # Wrapper con margen chico: el spin (32px) entra holgado en la fila
            # (44px) sin clipearse — el problema anterior era 40px en fila de 54
            # con 16px de margen (40+16 > 54).
            wrap = QWidget()
            wrap.setObjectName('celdaPrecio')
            wrap.setStyleSheet('QWidget#celdaPrecio { background: transparent; }')
            wlay = QHBoxLayout(wrap)
            wlay.setContentsMargins(8, 5, 8, 5)
            wlay.setSpacing(0)
            wlay.addWidget(spin)
            spin.valueChanged.connect(self._recalc_total)
            self._spins[int(it.get('id'))] = spin
            self.table.setCellWidget(row, 2, wrap)

            disc = float(it.get('discount_amount') or 0)
            disc_item = QTableWidgetItem(plata(disc) if disc else '-')
            disc_item.setTextAlignment(Qt.AlignCenter)
            disc_item.setFlags(disc_item.flags() & ~Qt.ItemIsEditable)
            self.table.setItem(row, 3, disc_item)

            sub_lbl = QTableWidgetItem(plata(float(it.get('subtotal') or 0)))
            sub_lbl.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
            sub_lbl.setFlags(sub_lbl.flags() & ~Qt.ItemIsEditable)
            self.table.setItem(row, 4, sub_lbl)
            self._subtotal_labels[int(it.get('id'))] = (row, float(it.get('discount_amount') or 0), qty)

        layout.addWidget(self.table, stretch=1)

        # ── Total (con divisoria arriba) ──
        divider = QFrame(); divider.setFrameShape(QFrame.HLine)
        divider.setStyleSheet(f'background:{_T["border"]}; border:none; max-height:1px;')
        layout.addWidget(divider)

        total_row = QHBoxLayout(); total_row.setContentsMargins(2, 0, 2, 0)
        total_row.addStretch()
        tl = QLabel('TOTAL')
        tl.setStyleSheet(
            f"color:{_T['text_muted']}; font-size:10px; font-weight:700;"
            f" letter-spacing:0.6px; background:transparent;"
        )
        total_row.addWidget(tl)
        self.total_lbl = QLabel('$0.00')
        self.total_lbl.setFont(QFont('Segoe UI', 18, QFont.Bold))
        self.total_lbl.setStyleSheet(
            f'color:{_T["text"]}; margin-left:10px; background:transparent;'
            f" font-family:'JetBrains Mono', Consolas, monospace;"
        )
        total_row.addWidget(self.total_lbl)
        layout.addLayout(total_row)

        # ── Botones ──
        btn_row = QHBoxLayout(); btn_row.setSpacing(8)
        btn_row.addStretch()
        cancel_btn = QPushButton('Cancelar')
        cancel_btn.setCursor(Qt.PointingHandCursor)
        cancel_btn.setMinimumHeight(40); cancel_btn.setMinimumWidth(120)
        cancel_btn.setStyleSheet(
            f"QPushButton {{ background:{_T['surface']}; color:{_T['text_muted']};"
            f" border:1px solid {_T['border']}; border-radius:8px; font-weight:600; padding:0 16px; }}"
            f"QPushButton:hover {{ background:{_T['surface_alt']}; color:{_T['text']}; }}"
        )
        cancel_btn.clicked.connect(self.reject)
        btn_row.addWidget(cancel_btn)

        save_btn = QPushButton('Guardar')
        save_btn.setCursor(Qt.PointingHandCursor)
        save_btn.setDefault(True)
        save_btn.setMinimumHeight(40); save_btn.setMinimumWidth(150)
        save_btn.setStyleSheet(
            f"QPushButton {{ background:{_T['accent']}; color:white; border:none;"
            f" border-radius:8px; font-weight:700; padding:0 20px; }}"
            f"QPushButton:hover {{ background:{_T['accent_hover']}; }}"
        )
        save_btn.clicked.connect(self._on_accept)
        btn_row.addWidget(save_btn)
        layout.addLayout(btn_row)

    def _on_payment_changed(self, _idx):
        self.new_payment_type = str(self.pay_combo.currentData() or 'cash')

    def _recalc_total(self):
        total = 0.0
        for iid, spin in self._spins.items():
            row, _disc, qty = self._subtotal_labels[iid]
            # El precio de la fila ya tiene el descuento adentro.
            sub = float(spin.value()) * qty
            if sub < 0:
                sub = 0.0
            self.table.item(row, 4).setText(plata(sub))
            total += sub
        self.total_lbl.setText(plata(total))

    def _on_accept(self):
        updates = []
        for it in self.items:
            iid = int(it.get('id'))
            new_price = float(self._spins[iid].value())
            old_price = float(it.get('unit_price') or 0)
            if abs(new_price - old_price) > 0.005:
                updates.append({'id': iid, 'unit_price': new_price})
        self.items_updates = updates
        self.accept()


class _PreFacturaDialog(QDialog):
    """Diálogo previo a FacturaDialog: pide elegir perfil ARCA + cliente.

    - Perfil: combo cargado desde perfiles_facturacion (activos).
    - Cliente: combo cargado desde clientes_facturacion (activos) +
      opción "Sin cliente (Consumidor Final)".
    - El cliente seleccionado pre-rellena la próxima pantalla con CUIT,
      razón social, domicilio y condición IVA — sin gastar lookup AFIP.
    """

    def __init__(self, parent=None):
        super().__init__(parent)
        self.selected_perfil  = None
        self.selected_cliente = None
        self._perfiles = []
        self._clientes = []
        self._load_data()
        self._build_ui()

    def _load_data(self):
        try:
            from pos_system.database.db_manager import DatabaseManager
            db = DatabaseManager()
            self._perfiles = db.execute_query(
                "SELECT * FROM perfiles_facturacion "
                "WHERE COALESCE(activo,1) = 1 ORDER BY nombre"
            ) or []
            self._clientes = db.execute_query(
                "SELECT * FROM clientes_facturacion WHERE activo = 1 "
                "ORDER BY nombre"
            ) or []
        except Exception:
            self._perfiles = []
            self._clientes = []

    def _build_ui(self):
        self.setWindowTitle('Facturar AFIP — Datos previos')
        self.setModal(True)
        self.setMinimumWidth(480)

        from PyQt5.QtWidgets import QFormLayout
        layout = QVBoxLayout(self)
        layout.setContentsMargins(20, 18, 20, 18)
        layout.setSpacing(12)

        title = QLabel('Datos para emitir factura')
        title.setFont(QFont('Segoe UI', 13, QFont.Bold))
        title.setStyleSheet('color: #c1521f;')
        layout.addWidget(title)

        sub = QLabel('Elegí el perfil ARCA emisor y el cliente. Los ítems y el total '
                     'se traen automáticamente de la venta seleccionada.')
        sub.setFont(QFont('Segoe UI', 9))
        sub.setStyleSheet('color: #6f6a5d;')
        sub.setWordWrap(True)
        layout.addWidget(sub)

        form = QFormLayout()
        form.setSpacing(10)

        # ── Perfil ARCA ───────────────────────────────────────────────
        self.perfil_combo = QComboBox()
        self.perfil_combo.setFont(QFont('Segoe UI', 11))
        self.perfil_combo.setMinimumHeight(36)
        if not self._perfiles:
            self.perfil_combo.addItem('— sin perfiles cargados —', None)
        else:
            for p in self._perfiles:
                cuit = (p.get('cuit') or '').strip()
                pv = int(p.get('punto_venta') or 1)
                label = f"{p.get('nombre', '?')}  ·  CUIT {cuit}  ·  PV {pv}"
                self.perfil_combo.addItem(label, int(p['id']))
        form.addRow(QLabel('Perfil ARCA emisor:'), self.perfil_combo)

        # ── Cliente: combo + botón "+ Nuevo" ──────────────────────────
        self.cliente_combo = QComboBox()
        self.cliente_combo.setFont(QFont('Segoe UI', 11))
        self.cliente_combo.setMinimumHeight(36)
        self._refrescar_clientes_combo()
        cli_row = QHBoxLayout()
        cli_row.setSpacing(6)
        cli_row.addWidget(self.cliente_combo, 1)
        btn_nuevo = QPushButton('+ Nuevo')
        btn_nuevo.setMinimumHeight(36)
        btn_nuevo.setCursor(Qt.PointingHandCursor)
        btn_nuevo.setToolTip('Cargar un cliente nuevo (busca el CUIT en el padrón AFIP)')
        btn_nuevo.setStyleSheet(
            'QPushButton { background:#ffffff; color:#1c1c1e; border:1px solid #dcd6c8;'
            ' border-radius:8px; padding:0 14px; font-weight:bold; }'
            'QPushButton:hover { background:#fafaf7; border-color:#c1521f; }'
        )
        btn_nuevo.clicked.connect(self._on_nuevo_cliente)
        cli_row.addWidget(btn_nuevo)
        form.addRow(QLabel('Cliente:'), cli_row)

        layout.addLayout(form)

        # ── Botones ────────────────────────────────────────────────────
        btns = QHBoxLayout()
        btns.addStretch()

        cancel = QPushButton('Cancelar')
        cancel.setMinimumHeight(36)
        cancel.setCursor(Qt.PointingHandCursor)
        cancel.setStyleSheet(
            'QPushButton { background:#fafaf7; color:#6f6a5d;'
            ' border:1px solid #dcd6c8; border-radius:8px; padding:0 18px; }'
            'QPushButton:hover { background:#ece8df; }'
        )
        cancel.clicked.connect(self.reject)
        btns.addWidget(cancel)

        ok = QPushButton('Continuar')
        ok.setMinimumHeight(36)
        ok.setCursor(Qt.PointingHandCursor)
        ok.setFont(QFont('Segoe UI', 10, QFont.Bold))
        ok.setStyleSheet(
            'QPushButton { background:#3d7a3a; color:white; border:none;'
            ' border-radius:8px; padding:0 22px; }'
            'QPushButton:hover { background:#2f5e2c; }'
        )
        ok.clicked.connect(self._on_accept)
        btns.addWidget(ok)
        layout.addLayout(btns)

    def _refrescar_clientes_combo(self):
        """Recarga el combo de clientes desde la base local."""
        try:
            from pos_system.database.db_manager import DatabaseManager
            db = DatabaseManager()
            self._clientes = db.execute_query(
                "SELECT * FROM clientes_facturacion WHERE activo = 1 "
                "ORDER BY nombre"
            ) or []
        except Exception:
            self._clientes = []
        if not hasattr(self, 'cliente_combo') or self.cliente_combo is None:
            return
        self.cliente_combo.blockSignals(True)
        prev_id = self.cliente_combo.currentData()
        self.cliente_combo.clear()
        self.cliente_combo.addItem('Sin cliente (Consumidor Final)', None)
        for c in self._clientes:
            cuit = (c.get('cuit') or '').strip()
            nombre = (c.get('razon_social') or c.get('nombre') or '—')
            label = f"{nombre}  ·  CUIT {cuit}" if cuit else nombre
            self.cliente_combo.addItem(label, int(c['id']))
        if prev_id is not None:
            for i in range(self.cliente_combo.count()):
                if self.cliente_combo.itemData(i) == prev_id:
                    self.cliente_combo.setCurrentIndex(i)
                    break
        self.cliente_combo.blockSignals(False)

    def _on_nuevo_cliente(self):
        """Abre ClientePerfilDialog para crear cliente con lookup AFIP."""
        try:
            from pos_system.ui.cliente_perfil_dialog import ClientePerfilDialog
            dlg = ClientePerfilDialog(self)
            if dlg.exec_() != QDialog.Accepted:
                return
            nuevo = getattr(dlg, 'selected_cliente', None)
            if not nuevo:
                return
            self._refrescar_clientes_combo()
            cuit_nuevo = (nuevo.get('cuit') or '').strip()
            if cuit_nuevo:
                for i, c in enumerate(self._clientes, start=1):
                    if (c.get('cuit') or '').strip() == cuit_nuevo:
                        self.cliente_combo.setCurrentIndex(i)
                        break
        except Exception as e:
            QMessageBox.critical(self, 'Error',
                f'No se pudo abrir el diálogo de cliente:\n{e}')

    def _on_accept(self):
        pid = self.perfil_combo.currentData()
        if not pid:
            QMessageBox.warning(self, 'Perfil',
                'Elegí un perfil ARCA antes de continuar.')
            return
        perfil = next((dict(p) for p in self._perfiles if int(p['id']) == int(pid)), None)
        if not perfil:
            QMessageBox.warning(self, 'Perfil', 'No se encontró el perfil seleccionado.')
            return
        self.selected_perfil = perfil
        cid = self.cliente_combo.currentData()
        if cid:
            self.selected_cliente = next(
                (dict(c) for c in self._clientes if int(c['id']) == int(cid)),
                None
            )
        else:
            self.selected_cliente = None
        self.accept()
