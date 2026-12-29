"""
Diálogo para emitir Facturas Electrónicas AFIP.
Permite ingresar datos del cliente y tipo de comprobante,
luego genera el PDF con generate_factura_afip().
"""
from PyQt5.QtWidgets import (
    QDialog, QVBoxLayout, QHBoxLayout, QFormLayout, QLabel,
    QPushButton, QLineEdit, QComboBox, QFrame, QMessageBox,
    QGroupBox, QDoubleSpinBox, QScrollArea, QWidget, QApplication,
    QPlainTextEdit, QTableWidget, QTableWidgetItem, QHeaderView,
    QAbstractItemView
)
from PyQt5.QtCore import Qt, QThread, QTimer, pyqtSignal
from PyQt5.QtGui import QFont
from datetime import datetime
import os
import platform
import subprocess
import logging
from pos_system.utils.firebase_sync import now_ar
from pos_system.utils.afip_wsfe import iva_contenido_de
from pos_system.ui.hilos import arrancar_hilo
from pos_system.ui.tablas import alinear_cabecera
from pos_system.utils.formato import plata

logger = logging.getLogger(__name__)


# ARCA numera por punto de venta y tipo. Si dos cajas facturan en el mismo
# segundo, las dos piden el último número, las dos piden el siguiente y ARCA
# le rechaza a una con el código 10016 ("no se corresponde con el próximo a
# autorizar"). Ese rechazo no emite nada, así que se puede volver a pedir el
# último y reintentar; antes terminaba en "¿generar la factura sin CAE?".
REINTENTOS_NUMERO = 3


def es_rechazo_de_numero(error) -> bool:
    """ARCA rechazó el número (otra caja tomó el mismo). Solo con el código
    entre corchetes de una respuesta de ARCA: un error de red con esos dígitos
    en un CUIT o un importe podía reintentar un comprobante ya autorizado."""
    texto = str(error)
    return '[10016]' in texto and ('rechazó el comprobante' in texto or 'Error cabecera' in texto)


class _CaeWorker(QThread):
    """Worker que consulta ultimo_comprobante y solicita_cae en background."""
    ok = pyqtSignal(dict)
    fail = pyqtSignal(object)   # emite la excepción completa (con traceback)

    def __init__(self, afip, tipo, pv, total, neto, iva_send, otros_send, cuit_rec, cond_iva_rec,
                 pendiente=None):
        super().__init__()
        self.pendiente = pendiente
        self.afip = afip
        self.tipo = tipo
        self.pv = pv
        self.total = total
        self.neto = neto
        self.iva_send = iva_send
        self.otros_send = otros_send
        self.cuit_rec = cuit_rec
        self.cond_iva_rec = cond_iva_rec

    def run(self):
        try:
            self.ok.emit(pedir_cae(self.afip, self.tipo, self.pv, self.total, self.neto,
                                   self.iva_send, self.otros_send, self.cuit_rec, self.cond_iva_rec,
                                   pendiente=self.pendiente))
        except Exception as e:
            self.fail.emit(e)


def recuperar_cae(afip, tipo, pv, nro, total, cuit_rec):
    """
    Si un pedido de CAE se cortó sin respuesta, ARCA pudo haberlo autorizado
    igual. Consulta ese número y, si es esta misma venta (mismo total y mismo
    cliente), devuelve su CAE como si hubiera salido bien. None si no quedó
    o si el número lo tiene otro comprobante.
    """
    from pos_system.utils.afip_wsfe import documento_receptor
    try:
        reg = afip.consultar_comprobante(tipo, pv, nro)
    except Exception as e:
        logger.warning(f'ARCA: no se pudo consultar el comprobante {pv}-{nro}: {e}')
        return None
    if not reg or not reg.get('cae'):
        return None
    _tipo_doc, doc_nro = documento_receptor(cuit_rec)
    if abs(float(reg.get('total') or 0) - float(total)) > 0.01 or int(reg.get('doc_nro') or 0) != doc_nro:
        return None
    logger.warning(f'ARCA: el comprobante {pv}-{nro} había quedado autorizado sin respuesta; se recupera su CAE')
    return {'cae': reg['cae'], 'vto_cae': reg['vto_cae'], 'nro_comprobante': int(nro),
            'resultado': 'A', 'recuperado': True}


def pedir_cae(afip, tipo, pv, total, neto, iva, otros, cuit_rec, cond_iva_rec,
              reintentos=REINTENTOS_NUMERO, esperar=None, pendiente=None):
    """Pide el próximo número y el CAE, reintentando si otra caja ganó el número.

    `pendiente` es el número de un intento anterior que quedó sin respuesta:
    antes de pedir uno nuevo se fija si ese quedó autorizado.
    """
    import time
    from pos_system.utils.afip_wsfe import AFIPSinRespuesta
    esperar = esperar or time.sleep
    if pendiente:
        recuperado = recuperar_cae(afip, tipo, pv, pendiente, total, cuit_rec)
        if recuperado:
            return recuperado
    for vuelta in range(reintentos + 1):
        nro = int(afip.ultimo_comprobante(tipo, pv)) + 1
        try:
            return afip.solicitar_cae(
                tipo_comprobante=tipo,
                punto_venta=pv,
                nro_comprobante=nro,
                importe_total=total,
                importe_neto_gravado=neto,
                importe_iva=iva,
                importe_otros=otros,
                concepto=1,
                cuit_receptor=cuit_rec,
                condicion_iva_receptor=cond_iva_rec,
            )
        except AFIPSinRespuesta as e:
            recuperado = recuperar_cae(afip, tipo, pv, nro, total, cuit_rec)
            if recuperado:
                return recuperado
            raise
        except Exception as e:
            if not es_rechazo_de_numero(e) or vuelta == reintentos:
                raise
            logger.warning(f'ARCA: el número {nro} lo tomó otra caja, se reintenta ({e})')
            esperar(0.4 * (vuelta + 1))


class _PadronWorker(QThread):
    """Worker que consulta el padrón AFIP en background para no frizar la UI."""
    ok   = pyqtSignal(str, object)   # (cuit, dict_o_None)
    fail = pyqtSignal(str, object)   # (cuit, exception)

    def __init__(self, cuit, cuit_emisor, cert_path, key_path, produccion):
        super().__init__()
        self.cuit = cuit
        self.cuit_emisor = cuit_emisor
        self.cert_path = cert_path
        self.key_path = key_path
        self.produccion = produccion

    def run(self):
        try:
            from pos_system.utils.afip_wsfe import AFIPPadron
            padron = AFIPPadron(
                cuit=self.cuit_emisor,
                cert_path=self.cert_path,
                key_path=self.key_path,
                produccion=self.produccion,
            )
            data = padron.consultar(self.cuit)
            self.ok.emit(self.cuit, data)
        except Exception as e:
            self.fail.emit(self.cuit, e)


class FacturaDialog(QDialog):
    """
    Diálogo para emitir una factura electrónica AFIP a partir de una venta.

    Parámetros:
        sale: dict con los datos de la venta (items, total, payment_type, etc.)
        auto_virtual: Si True, pre-completa como transferencia → Tipo B, Consumidor Final
        parent: widget padre
        perfil: dict con datos del perfil ARCA seleccionado
        cliente_data: dict con datos del cliente receptor
    """

    def __init__(self, parent=None, sale: dict = None, auto_virtual: bool = False,
                 perfil: dict = None, cliente_data: dict = None, notas: str = ''):
        super().__init__(parent)
        self.sale = sale or {}
        self.auto_virtual = auto_virtual
        self.perfil = perfil
        self.cliente_data = cliente_data
        self.pdf_path = None
        self.factura_emitida = None
        self._show_remito_after_emit = False
        self._notas_prefill = notas
        self.es_varios_2 = bool((sale or {}).get('is_varios_2'))
        self._setup_emisor_data()
        self.init_ui()
        if perfil:
            self._prefill_perfil(perfil)
        elif auto_virtual:
            self._prefill_virtual()
        if cliente_data:
            self._prefill_cliente(cliente_data)
        if self._notas_prefill:
            self.notas_input.setPlainText(self._notas_prefill)

    def _setup_emisor_data(self):
        """Carga datos del emisor desde la tabla config de la base de datos."""
        try:
            from pos_system.database.db_manager import DatabaseManager
            db = DatabaseManager()
            def cfg(key, default=''):
                res = db.execute_query("SELECT value FROM config WHERE key=?", (key,))
                return (res[0]['value'] or default) if res and res[0]['value'] else default
            self.emisor = {
                'cuit':               cfg('afip_cuit'),
                'razon_social':       cfg('afip_razon_social'),
                'domicilio':          cfg('afip_domicilio'),
                'localidad':          cfg('afip_localidad'),
                'telefono':           cfg('afip_telefono'),
                'email':              cfg('afip_email'),
                'ing_brutos':         cfg('afip_ing_brutos'),
                'inicio_actividades': cfg('afip_inicio_actividades'),
                'condicion_iva':      cfg('afip_condicion_iva', 'Resp. Inscripto'),
                'punto_venta':        int(cfg('afip_punto_venta', '1') or '1'),
            }
        except Exception:
            self.emisor = {
                'cuit': '', 'razon_social': '', 'domicilio': '',
                'localidad': '', 'telefono': '', 'email': '', 'ing_brutos': '',
                'inicio_actividades': '', 'condicion_iva': 'Resp. Inscripto',
                'punto_venta': 1,
            }

    def init_ui(self):
        self.setWindowTitle('Emitir factura electrónica AFIP')
        self.setModal(True)
        self.setWindowFlags(self.windowFlags() & ~Qt.WindowContextHelpButtonHint)

        # Tamaño adaptable a la pantalla
        screen = QApplication.primaryScreen().availableGeometry()
        w = max(480, min(560, int(screen.width() * 0.38)))
        h = max(420, min(680, int(screen.height() * 0.82)))
        self.resize(w, h)
        self.setMinimumSize(420, 380)

        # Layout externo: scroll + botones fijos abajo
        outer = QVBoxLayout(self)
        outer.setContentsMargins(0, 0, 0, 0)
        outer.setSpacing(0)

        # ── Encabezado fijo ───────────────────────────────────────────────
        header_w = QWidget()
        header_w.setObjectName('cabeceraFactura')
        header_w.setStyleSheet('QWidget#cabeceraFactura { background: #fafaf7; border-bottom: 1px solid #dcd6c8; }')
        header_lay = QVBoxLayout(header_w)
        header_lay.setContentsMargins(16, 12, 16, 10)
        header_lay.setSpacing(2)

        title = QLabel('Factura electrónica AFIP')
        title.setFont(QFont('Segoe UI', 13, QFont.Bold))
        title.setStyleSheet('color: #c1521f; background: transparent;')
        header_lay.addWidget(title)

        total = self.sale.get('total_amount', 0)
        total_lbl = QLabel(f'Total de la venta: <b>{plata(total)}</b>')
        total_lbl.setFont(QFont('Segoe UI', 10))
        total_lbl.setTextFormat(Qt.RichText)
        total_lbl.setStyleSheet('background: transparent;')
        header_lay.addWidget(total_lbl)

        outer.addWidget(header_w)

        # ── Área scrolleable ──────────────────────────────────────────────
        scroll = QScrollArea()
        scroll.setWidgetResizable(True)
        scroll.setFrameShape(QFrame.NoFrame)
        scroll.setHorizontalScrollBarPolicy(Qt.ScrollBarAlwaysOff)

        content = QWidget()
        main = QVBoxLayout(content)
        main.setSpacing(10)
        main.setContentsMargins(16, 12, 16, 12)

        # ── Items de la venta ────────────────────────────────────────────
        sale_items = self.sale.get('items', [])
        if sale_items:
            items_group = QGroupBox(f'Ítems ({len(sale_items)})')
            items_group.setFont(QFont('Segoe UI', 9, QFont.Bold))
            ig_layout = QVBoxLayout(items_group)
            ig_layout.setContentsMargins(8, 6, 8, 6)
            ig_layout.setSpacing(2)

            itbl = QTableWidget()
            itbl.setColumnCount(4)
            itbl.setHorizontalHeaderLabels(['Descripción', 'Cant.', 'Precio', 'Subtotal'])
            alinear_cabecera(itbl, derecha=(2, 3), centro=(1,))
            itbl.setRowCount(len(sale_items))
            itbl.verticalHeader().setVisible(False)
            itbl.setEditTriggers(QAbstractItemView.NoEditTriggers)
            itbl.setSelectionMode(QAbstractItemView.NoSelection)
            itbl.setFocusPolicy(Qt.NoFocus)
            itbl.setFont(QFont('Segoe UI', 9))
            itbl.horizontalHeader().setFont(QFont('Segoe UI', 9, QFont.Bold))
            itbl.horizontalHeader().setSectionResizeMode(0, QHeaderView.Stretch)
            itbl.horizontalHeader().setSectionResizeMode(1, QHeaderView.ResizeToContents)
            itbl.horizontalHeader().setSectionResizeMode(2, QHeaderView.ResizeToContents)
            itbl.horizontalHeader().setSectionResizeMode(3, QHeaderView.ResizeToContents)
            itbl.verticalHeader().setDefaultSectionSize(26)
            itbl.setStyleSheet('''
                QTableWidget { border: 1px solid #dcd6c8; border-radius: 4px; }
                QTableWidget::item { padding: 2px 4px; }
                QHeaderView::section { background: #fafaf7; padding: 3px; border: none; border-bottom: 1px solid #dcd6c8; }
            ''')

            for row, it in enumerate(sale_items):
                name = str(it.get('product_name') or it.get('descripcion') or it.get('name', ''))
                cant = float(it.get('quantity', 1) or 0)
                cant_str = str(int(cant)) if cant == int(cant) else f"{cant:.2f}".rstrip('0').rstrip('.')
                price = float(it.get('unit_price', 0))
                subtotal = float(it.get('subtotal', 0))
                itbl.setItem(row, 0, QTableWidgetItem(name))
                ci = QTableWidgetItem(cant_str)
                ci.setTextAlignment(Qt.AlignCenter)
                itbl.setItem(row, 1, ci)
                pi = QTableWidgetItem(plata(price))
                pi.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                itbl.setItem(row, 2, pi)
                si = QTableWidgetItem(plata(subtotal))
                si.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
                itbl.setItem(row, 3, si)

            table_h = 24 + 26 * min(len(sale_items), 5) + 4
            itbl.setFixedHeight(table_h)
            ig_layout.addWidget(itbl)
            main.addWidget(items_group)

        # ── Tipo de comprobante ───────────────────────────────────────────
        tipo_group = QGroupBox('Comprobante')
        tipo_group.setFont(QFont('Segoe UI', 9, QFont.Bold))
        tipo_layout = QFormLayout(tipo_group)
        tipo_layout.setSpacing(6)

        self.tipo_combo = QComboBox()
        self.tipo_combo.setFont(QFont('Segoe UI', 10))
        self.tipo_combo.addItems(['FAC. ELEC. B', 'FAC. ELEC. A', 'FAC. ELEC. C'])
        tipo_layout.addRow('Tipo:', self.tipo_combo)

        self.modalidad_input = QLineEdit('LOCAL')
        self.modalidad_input.setFont(QFont('Segoe UI', 10))
        tipo_layout.addRow('Modalidad:', self.modalidad_input)

        payment_type = self.sale.get('payment_type', 'cash')
        pago_text = self.sale.get('payment_subtype') or (
            'Transferencia' if payment_type == 'transfer' else 'Efectivo'
        )
        self.pago_input = QLineEdit(pago_text)
        self.pago_input.setFont(QFont('Segoe UI', 10))
        tipo_layout.addRow('Forma de pago:', self.pago_input)

        main.addWidget(tipo_group)

        # ── Datos del cliente ─────────────────────────────────────────────
        cliente_group = QGroupBox('Datos del Cliente')
        cliente_group.setFont(QFont('Segoe UI', 9, QFont.Bold))
        cliente_layout = QFormLayout(cliente_group)
        cliente_layout.setSpacing(6)

        self.cliente_input = QLineEdit('CONSUMIDOR FINAL')
        self.cliente_input.setFont(QFont('Segoe UI', 10))
        self.cliente_input.setPlaceholderText('Nombre o Razon Social')
        cliente_layout.addRow('Cliente:', self.cliente_input)

        self.cuit_cliente_input = QLineEdit('')
        self.cuit_cliente_input.setFont(QFont('Segoe UI', 10))
        self.cuit_cliente_input.setPlaceholderText('Ej: 20123456789 (vacío = Consumidor Final)')
        cliente_layout.addRow('CUIT Cliente:', self.cuit_cliente_input)

        # Label de estado del lookup al padrón AFIP (se actualiza al consultar)
        self.cuit_status_lbl = QLabel('')
        self.cuit_status_lbl.setFont(QFont('Segoe UI', 8))
        self.cuit_status_lbl.setStyleSheet('color:#6f6a5d; padding-left:2px;')
        cliente_layout.addRow('', self.cuit_status_lbl)
        # Disparar consulta al padrón cuando se termina de editar el CUIT
        self.cuit_cliente_input.editingFinished.connect(self._on_cuit_lookup)
        self._cuit_lookup_thread = None
        self._last_lookup_cuit = ''

        self.razon_social_cliente_input = QLineEdit('')
        self.razon_social_cliente_input.setFont(QFont('Segoe UI', 10))
        self.razon_social_cliente_input.setPlaceholderText('Razon Social legal (se autocompleta al consultar CUIT)')
        cliente_layout.addRow('Razon Social:', self.razon_social_cliente_input)

        self.domicilio_cliente_input = QLineEdit('')
        self.domicilio_cliente_input.setFont(QFont('Segoe UI', 10))
        self.domicilio_cliente_input.setPlaceholderText('Opcional')
        cliente_layout.addRow('Domicilio:', self.domicilio_cliente_input)

        self.condicion_iva_cliente = QComboBox()
        self.condicion_iva_cliente.setFont(QFont('Segoe UI', 10))
        self.condicion_iva_cliente.addItems([
            'Consumidor Final', 'Responsable Inscripto', 'Monotributista', 'Exento'
        ])
        cliente_layout.addRow('Condicion IVA:', self.condicion_iva_cliente)

        main.addWidget(cliente_group)

        # ── Datos AFIP (CAE) ──────────────────────────────────────────────
        afip_group = QGroupBox('Datos AFIP (CAE)')
        afip_group.setFont(QFont('Segoe UI', 9, QFont.Bold))
        afip_layout = QFormLayout(afip_group)
        afip_layout.setSpacing(6)

        self.cae_input = QLineEdit('')
        self.cae_input.setFont(QFont('Segoe UI', 10))
        self.cae_input.setPlaceholderText('CAE otorgado por AFIP (dejar vacío si no disponible)')
        afip_layout.addRow('CAE:', self.cae_input)

        self.vto_cae_input = QLineEdit('')
        self.vto_cae_input.setFont(QFont('Segoe UI', 10))
        self.vto_cae_input.setPlaceholderText('AAAAMMDD — Ej: 20260412')
        afip_layout.addRow('Vto. CAE:', self.vto_cae_input)

        iva_row = QHBoxLayout()
        self.iva_spin = QDoubleSpinBox()
        self.iva_spin.setFont(QFont('Segoe UI', 10))
        self.iva_spin.setMinimum(0)
        self.iva_spin.setMaximum(999999)
        self.iva_spin.setDecimals(2)
        total_val = float(self.sale.get('total_amount', 0))
        self.iva_spin.setValue(0.0)  # Monotributo: IVA = 0
        iva_row.addWidget(self.iva_spin)
        iva_auto_btn = QPushButton('21%')
        iva_auto_btn.setFixedWidth(48)
        iva_auto_btn.setToolTip('Calcular IVA 21% incluido')
        iva_auto_btn.clicked.connect(self._calc_iva_21)
        iva_row.addWidget(iva_auto_btn)
        self._iva_auto_btn = iva_auto_btn
        afip_layout.addRow('IVA Contenido ($):', iva_row)
        # Factura C: el monotributista no discrimina IVA, el campo queda en 0
        self.tipo_combo.currentTextChanged.connect(self._ajustar_iva_por_tipo)
        self._ajustar_iva_por_tipo(self.tipo_combo.currentText())

        main.addWidget(afip_group)

        # ── Observaciones ─────────────────────────────────────────────────
        notas_group = QGroupBox('Observaciones (opcional)')
        notas_group.setFont(QFont('Segoe UI', 9, QFont.Bold))
        notas_layout = QVBoxLayout(notas_group)
        notas_layout.setContentsMargins(8, 6, 8, 8)
        self.notas_input = QPlainTextEdit()
        self.notas_input.setFont(QFont('Segoe UI', 9))
        self.notas_input.setPlaceholderText('Aclaraciones o condiciones para incluir en la factura...')
        self.notas_input.setMaximumHeight(64)
        self.notas_input.setStyleSheet(
            'QPlainTextEdit { border: 1px solid #dcd6c8; border-radius: 4px; padding: 4px; }'
        )
        notas_layout.addWidget(self.notas_input)
        main.addWidget(notas_group)

        # Badge CAE
        if self.emisor.get('cert_path') and self.emisor.get('key_path'):
            badge = QLabel('CAE automático — se solicitará a AFIP al generar')
            badge.setStyleSheet(
                'background:#fbeee5; color:#c1521f; border:1px solid #dcd6c8;'
                'border-radius:6px; padding:6px 10px; font-size:10px;'
            )
            main.addWidget(badge)
        elif not self.emisor.get('cuit'):
            warn = QLabel('Configure los datos del emisor en Fiscal → Configuracion AFIP')
            warn.setStyleSheet('color: #a01616; font-size: 10px; padding: 4px;')
            warn.setWordWrap(True)
            main.addWidget(warn)
        else:
            badge = QLabel('Sin certificado — ingresa el CAE manualmente si lo tenes')
            badge.setStyleSheet(
                'background:#fbeee5; color:#b07020; border:1px solid #ffecb5;'
                'border-radius:6px; padding:6px 10px; font-size:10px;'
            )
            main.addWidget(badge)

        scroll.setWidget(content)
        outer.addWidget(scroll, 1)

        # ── Botones fijos abajo ───────────────────────────────────────────
        btn_bar = QWidget()
        btn_bar.setStyleSheet('background: #fafaf7; border-top: 1px solid #dcd6c8;')
        btn_row = QHBoxLayout(btn_bar)
        btn_row.setContentsMargins(16, 10, 16, 10)
        btn_row.setSpacing(8)

        cancel_btn = QPushButton('Cancelar')
        cancel_btn.setObjectName('btnSecondary')
        cancel_btn.setMinimumHeight(40)
        cancel_btn.setFont(QFont('Segoe UI', 10))
        cancel_btn.clicked.connect(self.reject)
        btn_row.addWidget(cancel_btn)

        preview_btn = QPushButton('Vista previa')
        preview_btn.setMinimumHeight(40)
        preview_btn.setFont(QFont('Segoe UI', 10))
        preview_btn.setToolTip('Generar PDF de vista previa sin guardar')
        preview_btn.setStyleSheet('''
            QPushButton {
                background: #fafaf7; color: #5a5448;
                border: 1px solid #dcd6c8; border-radius: 8px;
                padding: 0 10px;
            }
            QPushButton:hover { background: #ece8df; }
        ''')
        preview_btn.clicked.connect(self._preview_factura)
        btn_row.addWidget(preview_btn)

        remito_btn = QPushButton('Remito')
        remito_btn.setMinimumHeight(40)
        remito_btn.setFont(QFont('Segoe UI', 10))
        remito_btn.setToolTip('Generar el remito de entrega (para firmar al recibir la mercadería)')
        remito_btn.setStyleSheet('''
            QPushButton {
                background: #fff; color: #c1521f;
                border: 1.5px solid #c1521f; border-radius: 8px;
                padding: 0 12px; font-weight: 600;
            }
            QPushButton:hover { background: #fbeee7; }
        ''')
        remito_btn.clicked.connect(self._imprimir_remito)
        btn_row.addWidget(remito_btn)

        emit_btn = QPushButton('Generar Factura PDF')
        emit_btn.setMinimumHeight(44)
        emit_btn.setFont(QFont('Segoe UI', 11, QFont.Bold))
        emit_btn.setStyleSheet('''
            QPushButton {
                background: #c1521f; color: white;
                border: none; border-radius: 8px;
            }
            QPushButton:hover { background: #a3441a; }
        ''')
        emit_btn.clicked.connect(self._emit_factura)
        btn_row.addWidget(emit_btn, 2)

        outer.addWidget(btn_bar)

    def _prefill_perfil(self, perfil: dict):
        """Usa los datos del perfil como EMISOR. Para campos vacios en el perfil
        usa los valores del config global (self.emisor ya cargado por _setup_emisor_data)."""
        global_emisor = self.emisor
        self.emisor = {
            'cuit':               perfil.get('cuit', '') or global_emisor.get('cuit', ''),
            'razon_social':       perfil.get('razon_social') or perfil.get('nombre', '') or global_emisor.get('razon_social', ''),
            'domicilio':          perfil.get('domicilio', '') or global_emisor.get('domicilio', ''),
            'localidad':          perfil.get('localidad', '') or global_emisor.get('localidad', ''),
            'telefono':           perfil.get('telefono', '') or global_emisor.get('telefono', ''),
            'email':              perfil.get('email', '') or global_emisor.get('email', ''),
            'ing_brutos':         perfil.get('ing_brutos', '') or global_emisor.get('ing_brutos', ''),
            'inicio_actividades': perfil.get('inicio_actividades', '') or global_emisor.get('inicio_actividades', ''),
            'condicion_iva':      perfil.get('condicion_iva', 'Monotributista'),
            'punto_venta':        perfil.get('punto_venta', 1),
            'cert_path':          perfil.get('cert_path', ''),
            'key_path':           perfil.get('key_path', ''),
            'produccion':         bool(perfil.get('produccion', 0)),
            'nombre_perfil':      perfil.get('nombre', ''),
        }
        # Conectar el cambio de condicion IVA del receptor para recalcular tipo
        try:
            self.condicion_iva_cliente.currentTextChanged.disconnect(self._on_cond_iva_receptor_changed)
        except (TypeError, RuntimeError):
            pass
        self.condicion_iva_cliente.currentTextChanged.connect(self._on_cond_iva_receptor_changed)
        # Aplicar tipo segun emisor + receptor
        self._aplicar_tipo_factura_default()

    def _tipo_factura_default(self) -> str:
        """Default fijo: siempre FAC. ELEC. C sin importar emisor/receptor.
        El usuario puede cambiarlo manualmente desde el combo si necesita A o B."""
        return 'FAC. ELEC. C'

    def _aplicar_tipo_factura_default(self):
        """Setea el combo de tipo factura segun emisor + receptor."""
        try:
            self.tipo_combo.setCurrentText(self._tipo_factura_default())
        except Exception:
            pass

    def _on_cond_iva_receptor_changed(self, _txt=None):
        self._aplicar_tipo_factura_default()

    def _on_cuit_lookup(self):
        """
        Cuando el usuario termina de editar el CUIT, consulta el padrón AFIP en
        background y auto-rellena razón social, domicilio y condición IVA.
        Si el CUIT es válido y trae datos, también guarda el cliente en la DB
        local (tabla clientes_facturacion) para reusarlo después.
        """
        cuit = (self.cuit_cliente_input.text() or '').replace('-', '').replace(' ', '').strip()
        if not cuit:
            self.cuit_status_lbl.setText('')
            return
        if cuit.isdigit() and len(cuit) in (7, 8):
            self.cuit_status_lbl.setText('DNI: se factura con DNI (sin consulta al padrón)')
            self.cuit_status_lbl.setStyleSheet('color:#3d7a3a; padding-left:2px;')
            return
        if not cuit.isdigit() or len(cuit) != 11:
            self.cuit_status_lbl.setText('CUIT inválido (11 dígitos) o DNI (7-8)')
            self.cuit_status_lbl.setStyleSheet('color:#a01616; padding-left:2px;')
            return
        # Evitar re-lookup si el usuario sale y vuelve al mismo CUIT
        if cuit == self._last_lookup_cuit:
            return
        # Validar que el emisor tenga cert (si no, el padron no puede autenticar)
        cert_path = self.emisor.get('cert_path', '')
        key_path  = self.emisor.get('key_path', '')
        cuit_emi  = (self.emisor.get('cuit', '') or '').replace('-', '').replace(' ', '')
        if not (cert_path and key_path and cuit_emi):
            self.cuit_status_lbl.setText('Sin certificado AFIP — completalo manual')
            self.cuit_status_lbl.setStyleSheet('color:#a3441a; padding-left:2px;')
            return
        # Buscar primero en la DB local (sin gastar un roundtrip a AFIP si ya lo tenemos)
        try:
            from pos_system.database.db_manager import DatabaseManager
            _db = DatabaseManager()
            r = _db.execute_query(
                "SELECT * FROM clientes_facturacion WHERE cuit=? AND activo=1 LIMIT 1",
                (cuit,)
            )
            if r:
                self._apply_padron_result(cuit, {
                    'razon_social':  r[0].get('razon_social') or r[0].get('nombre', ''),
                    'domicilio':     r[0].get('domicilio', ''),
                    'localidad':     r[0].get('localidad', ''),
                    'condicion_iva': r[0].get('condicion_iva', ''),
                    'activo':        True,
                }, from_local=True)
                return
        except Exception:
            pass

        self._last_lookup_cuit = cuit
        self.cuit_status_lbl.setText('Consultando padrón AFIP...')
        self.cuit_status_lbl.setStyleSheet('color:#c1521f; padding-left:2px;')

        # Cortar worker previo si estaba corriendo
        prev = self._cuit_lookup_thread
        if prev and prev.isRunning():
            prev.ok.disconnect()
            prev.fail.disconnect()

        produccion = bool(self.emisor.get('produccion'))
        w = _PadronWorker(cuit, cuit_emi, cert_path, key_path, produccion)
        w.ok.connect(self._on_cuit_lookup_ok)
        w.fail.connect(self._on_cuit_lookup_fail)
        self._cuit_lookup_thread = w
        arrancar_hilo(w)

    def _on_cuit_lookup_ok(self, cuit, data):
        if data is None:
            self.cuit_status_lbl.setText('CUIT no encontrado en AFIP')
            self.cuit_status_lbl.setStyleSheet('color:#a3441a; padding-left:2px;')
            return
        self._apply_padron_result(cuit, data, from_local=False)
        # Guardar cliente en la DB local para futuros lookups
        try:
            self._save_cliente_facturacion(cuit, data)
        except Exception as e:
            logger.warning(f'No se pudo guardar cliente facturacion: {e}')

    def _on_cuit_lookup_fail(self, cuit, exc):
        msg = str(exc)
        if 'ws_sr_padron_a5' in msg or 'no autoriza' in msg.lower() or 'delegation' in msg.lower():
            self.cuit_status_lbl.setText('Cert sin permiso para el padrón — autorizalo en AFIP')
        else:
            self.cuit_status_lbl.setText(f'Error: {msg[:60]}')
        self.cuit_status_lbl.setStyleSheet('color:#a01616; padding-left:2px;')

    def _apply_padron_result(self, cuit, data, from_local=False):
        """Aplica el resultado del lookup a los campos del formulario."""
        razon = (data.get('razon_social') or '').strip()
        dom   = (data.get('domicilio') or '').strip()
        cond  = (data.get('condicion_iva') or '').strip()
        if razon:
            self.cliente_input.setText(razon)
            self.razon_social_cliente_input.setText(razon)
        if dom:
            loc = (data.get('localidad') or '').strip()
            self.domicilio_cliente_input.setText(f'{dom} - {loc}' if loc else dom)
        if cond:
            idx = self.condicion_iva_cliente.findText(cond)
            if idx >= 0:
                self.condicion_iva_cliente.setCurrentIndex(idx)
        # Recalcular el tipo de factura segun emisor + receptor
        self._aplicar_tipo_factura_default()
        suffix = ' (cache local)' if from_local else ''
        self.cuit_status_lbl.setText(f'OK: {razon[:40]}{suffix}')
        self.cuit_status_lbl.setStyleSheet('color:#3d7a3a; padding-left:2px;')

    def _save_cliente_facturacion(self, cuit, data):
        """Upsert del cliente en la tabla clientes_facturacion + sync a Firebase."""
        from pos_system.database.db_manager import DatabaseManager
        db = DatabaseManager()
        razon = (data.get('razon_social') or '').strip()
        dom   = (data.get('domicilio') or '').strip()
        loc   = (data.get('localidad') or '').strip()
        cond  = (data.get('condicion_iva') or '').strip()
        now = now_ar().strftime('%Y-%m-%d %H:%M:%S')
        existing = db.execute_query(
            "SELECT id FROM clientes_facturacion WHERE cuit=? LIMIT 1", (cuit,)
        )
        if existing:
            cliente_id = existing[0]['id']
            db.execute_update(
                "UPDATE clientes_facturacion SET nombre=?, razon_social=?, domicilio=?, "
                "localidad=?, condicion_iva=?, activo=1, updated_at=? WHERE id=?",
                (razon, razon, dom, loc, cond, now, cliente_id)
            )
        else:
            # firebase_id explícito como NULL: el UNIQUE permite múltiples NULL pero
            # solo un '' (default), así que pasamos NULL para evitar colisiones.
            cliente_id = db.execute_update(
                "INSERT INTO clientes_facturacion (firebase_id, nombre, razon_social, cuit, domicilio, "
                "localidad, condicion_iva, activo, created_at, updated_at) "
                "VALUES (NULL, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
                (razon, razon, cuit, dom, loc, cond, now, now)
            )
        # Subir el cliente a Firebase para que todas las PCs lo vean
        try:
            from pos_system.utils.firebase_sync import get_firebase_sync
            fb = get_firebase_sync()
            if fb and fb.enabled:
                fb.sync_cliente_individual({
                    'id':            cliente_id,
                    'nombre':        razon,
                    'razon_social':  razon,
                    'cuit':          cuit,
                    'domicilio':     dom,
                    'localidad':     loc,
                    'condicion_iva': cond or 'Consumidor Final',
                }, db_manager=db)
        except Exception as e:
            logger.warning(f'No se pudo sincronizar cliente facturacion a Firebase: {e}')

    def _prefill_cliente(self, cliente: dict):
        """Pre-rellena los datos del receptor con el cliente seleccionado."""
        nombre = cliente.get('razon_social') or cliente.get('nombre', '')
        cuit = cliente.get('cuit', '')
        domicilio = cliente.get('domicilio', '')
        cond_iva = cliente.get('condicion_iva', '')
        if nombre:
            self.cliente_input.setText(nombre)
            self.razon_social_cliente_input.setText(nombre)
        if cuit:
            self.cuit_cliente_input.setText(cuit)
        if domicilio:
            self.domicilio_cliente_input.setText(domicilio)
        if cond_iva:
            idx = self.condicion_iva_cliente.findText(cond_iva)
            if idx >= 0:
                self.condicion_iva_cliente.setCurrentIndex(idx)
        # Tipo factura segun emisor + receptor
        self._aplicar_tipo_factura_default()

    def _prefill_virtual(self):
        """Pre-rellena para pago virtual: Consumidor Final.
        El tipo de factura se decide por emisor + receptor."""
        # Respetar el subtype si fue seleccionado (T. DEBITO, T. CREDITO, etc.)
        subtype = self.sale.get('payment_subtype', '')
        if subtype and subtype != 'Efectivo':
            self.pago_input.setText(subtype)
        else:
            self.pago_input.setText('Transferencia')
        self.cliente_input.setText('CONSUMIDOR FINAL')
        self.cuit_cliente_input.clear()
        self._aplicar_tipo_factura_default()

    def _ajustar_iva_por_tipo(self, tipo):
        """En factura C el IVA contenido va en 0 y no se puede editar."""
        es_c = str(tipo or '').upper().endswith(' C')
        if es_c:
            self.iva_spin.setValue(0.0)
        self.iva_spin.setEnabled(not es_c)
        self._iva_auto_btn.setEnabled(not es_c)

    def _calc_iva_21(self):
        """Calcula IVA 21% incluido sobre el total."""
        total = float(self.sale.get('total_amount', 0))
        self.iva_spin.setValue(round(total - total / 1.21, 2))

    def _build_items_factura(self):
        """Devuelve la lista de items formateada para el PDF."""
        total = float(self.sale.get('total_amount', 0))
        items = []
        for it in self.sale.get('items', []):
            items.append({
                'cantidad':    float(it.get('quantity', 1) or 0),
                'descripcion': it.get('product_name', 'Producto'),
                'iva':         0.0,
                'precio':      float(it.get('unit_price', 0)),
                'importe':     float(it.get('subtotal', 0)),
            })
        if not items:
            items = [{'cantidad': 1, 'descripcion': 'Venta general', 'iva': 0.0, 'precio': total, 'importe': total}]
        return items

    def _preview_factura(self):
        """Genera un PDF de vista previa sin guardar en la base de datos."""
        from pos_system.utils.pdf_generator import PDFGenerator

        tipo = self.tipo_combo.currentText()
        nro_prev = self._get_next_nro_comprobante(tipo)
        pv_prev = self.emisor.get('punto_venta', 1)
        factura = {
            'cuit':               self.emisor.get('cuit', ''),
            'razon_social':       self.emisor.get('razon_social', ''),
            'domicilio':          self.emisor.get('domicilio', ''),
            'localidad':          self.emisor.get('localidad', ''),
            'telefono':           self.emisor.get('telefono', ''),
            'email':              self.emisor.get('email', ''),
            'ing_brutos':         self.emisor.get('ing_brutos', ''),
            'inicio_actividades': self.emisor.get('inicio_actividades', ''),
            'condicion_iva':      self.emisor.get('condicion_iva', 'Monotributista'),
            'tipo_comprobante':   tipo,
            'punto_venta':        pv_prev,
            'nro_comprobante':    nro_prev,
            'fecha':              now_ar().strftime('%d/%m/%Y'),
            'turno':              str(self.sale.get('id') or '').zfill(5),
            'pago':               self.pago_input.text().strip(),
            'modalidad':          self.modalidad_input.text().strip(),
            'cliente':            self.cliente_input.text().strip() or 'CONSUMIDOR FINAL',
            'cuit_receptor':      self.cuit_cliente_input.text().strip(),
            'razon_social_receptor': self.razon_social_cliente_input.text().strip(),
            'domicilio_receptor': self.domicilio_cliente_input.text().strip(),
            'condicion_iva_receptor': self.condicion_iva_cliente.currentText(),
            'items':              self._build_items_factura(),
            'total':              float(self.sale.get('total_amount', 0)),
            'iva_contenido':      iva_contenido_de(tipo, self.iva_spin.value()),
            'otros_impuestos':    0.0,
            'cae':                self.cae_input.text().strip(),
            'vto_cae':            self.vto_cae_input.text().strip(),
            'notas':              self.notas_input.toPlainText().strip(),
            'nombre_perfil':      self.emisor.get('nombre_perfil', self.emisor.get('razon_social', '')),
            'remito':             f'X-{str(pv_prev).zfill(5)}-{str(nro_prev).zfill(8)}',
        }

        try:
            pdf_path = PDFGenerator().generate_factura_afip_a4(factura)
            if platform.system() == 'Windows':
                os.startfile(pdf_path)
            elif platform.system() == 'Darwin':
                subprocess.Popen(['open', pdf_path])
            else:
                subprocess.Popen(['xdg-open', pdf_path])
        except Exception as e:
            QMessageBox.warning(self, 'Vista previa', f'No se pudo generar la vista previa:\n{e}')

    def _imprimir_remito(self):
        """Botón 'Remito'. Pregunta si emitir la factura AFIP (con CAE) y
        entregar el remito vinculado a ese comprobante, o generar solo el
        remito de entrega sin factura."""
        self._show_remito_after_emit = False
        box = QMessageBox(self)
        box.setWindowTitle('Remito de entrega')
        box.setIcon(QMessageBox.Question)
        box.setText('¿Cómo querés generar el remito?')
        box.setInformativeText(
            'Facturar en AFIP: emite la factura electrónica (con CAE) y te da '
            'el remito vinculado a ese comprobante.\n\n'
            'Dejar sin facturar: genera solo el remito de entrega, sin factura.'
        )
        btn_fact = box.addButton('Facturar en AFIP', QMessageBox.AcceptRole)
        btn_solo = box.addButton('Dejar sin facturar', QMessageBox.ActionRole)
        box.addButton('Cancelar', QMessageBox.RejectRole)
        box.setDefaultButton(btn_fact)
        box.exec_()
        clicked = box.clickedButton()

        if clicked is btn_fact:
            # El remito se muestra al final de _do_generate_pdf, ya con el
            # número y el CAE reales de la factura recién emitida.
            self._show_remito_after_emit = True
            self._emit_factura()
        elif clicked is btn_solo:
            self._show_remito_preview(vinculado=False)

    def _show_remito_preview(self, nro=None, cae='', tipo=None, vinculado=True):
        """Construye los datos del remito (Remito X, no fiscal) y abre la vista
        previa para imprimir/guardar. Si `vinculado`, referencia la factura
        (tipo, número y CAE) como comprobante asociado."""
        try:
            from pos_system.utils.ticket_printer import imprimir_remito

            if tipo is None:
                tipo = self.tipo_combo.currentText()
            pv = self.emisor.get('punto_venta', 1)
            if nro is None:
                nro = self._get_next_nro_comprobante(tipo)
            nro_fmt = f'{str(pv).zfill(5)}-{str(nro).zfill(8)}'

            cliente = {
                'razon_social':  self.razon_social_cliente_input.text().strip(),
                'nombre':        self.cliente_input.text().strip(),
                'cuit':          self.cuit_cliente_input.text().strip(),
                'domicilio':     self.domicilio_cliente_input.text().strip(),
                'condicion_iva': self.condicion_iva_cliente.currentText(),
            }

            factura_ref = ''
            if vinculado:
                factura_ref = f'{tipo} N° {nro_fmt}'
                if cae:
                    factura_ref += f'  ·  CAE {cae}'

            remito_meta = {
                'nro_remito':  nro_fmt,
                'letra':       'X',
                'fecha':       now_ar().strftime('%d/%m/%Y'),
                'factura_ref': factura_ref,
                'valorizado':  True,
            }

            imprimir_remito(self.sale, remito_meta=remito_meta, parent=self,
                            cliente=cliente)
        except Exception as e:
            logger.exception('Error generando remito')
            QMessageBox.warning(self, 'Remito', f'No se pudo generar el remito:\n{e}')

    def auto_emit(self):
        """
        Genera la factura como Consumidor Final sin mostrar el dialog.
        Pre-configura tipo C (Monotributo) y llama directamente a _emit_factura.
        """
        # Para monotributo: Factura C, Consumidor Final, sin IVA
        self.tipo_combo.setCurrentText('FAC. ELEC. C')
        self.cliente_input.setText('CONSUMIDOR FINAL')
        self.cuit_cliente_input.clear()
        self.condicion_iva_cliente.setCurrentIndex(0)  # Consumidor Final
        self.iva_spin.setValue(0.0)
        payment_type = self.sale.get('payment_type', 'cash')
        self.pago_input.setText('Transferencia' if payment_type == 'transfer' else 'Efectivo')
        self._emit_factura()

    def _get_next_nro_comprobante(self, tipo: str) -> int:
        """Obtiene el próximo número de comprobante para el tipo dado."""
        try:
            from pos_system.database.db_manager import DatabaseManager
            db = DatabaseManager()
            result = db.execute_query(
                "SELECT MAX(nro_comprobante) as max_nro FROM facturas WHERE tipo_comprobante = ?",
                (tipo,)
            )
            max_nro = result[0]['max_nro'] if result and result[0]['max_nro'] else 0
            return max_nro + 1
        except Exception:
            return 1

    def _emit_factura(self):
        """Genera el PDF. Si el perfil tiene cert+key, solicita CAE a AFIP en background."""
        cae = self.cae_input.text().strip()
        cert_path = self.emisor.get('cert_path', '')
        key_path  = self.emisor.get('key_path', '')

        # CAE cargado a mano (comprobante hecho en la web de ARCA): directo al PDF
        if cae:
            self._do_generate_pdf(cae, self.vto_cae_input.text().strip(), nro_from_afip=None)
            return

        # Sin CAE no hay factura: un PDF sin CAE no vale como comprobante y su
        # número choca después con uno real (pasó con la #175 y la #160 en agosto).
        if not (cert_path and key_path):
            QMessageBox.warning(
                self, 'Sin certificado de ARCA',
                'Este perfil no tiene el certificado de ARCA cargado, así que no se '
                'puede pedir el CAE.\n\nElegí otro perfil o, si la factura la hiciste '
                'en la web de ARCA, cargá el CAE a mano.'
            )
            return

        # Con certs: pedir CAE en thread (consulta nro a AFIP también)
        try:
            from pos_system.utils.afip_wsfe import AfipWsfe, AFIPSinRespuesta, calcular_iva_neto
        except ImportError as e:
            QMessageBox.critical(self, 'Dependencia faltante',
                                 f'No se puede pedir el CAE a ARCA:\n{e}')
            return

        tipo = self.tipo_combo.currentText()
        total = float(self.sale.get('total_amount', 0))
        iva = self.iva_spin.value()
        cuit_cliente = self.cuit_cliente_input.text().strip()
        cond_iva_cliente = self.condicion_iva_cliente.currentText()

        if tipo == 'FAC. ELEC. C':
            neto = total; iva_send = 0.0; otros_send = 0.0
        else:
            n, iva_calc = calcular_iva_neto(total, 21.0)
            neto = n; iva_send = iva if iva > 0 else iva_calc; otros_send = 0.0

        try:
            afip = AfipWsfe(
                cuit=self.emisor.get('cuit', ''),
                cert_path=cert_path,
                key_path=key_path,
                produccion=bool(self.emisor.get('produccion', False)),
            )
        except Exception as e:
            logger.exception('AFIP init error')
            try:
                from pos_system.utils.afip_error_reporter import report_afip_error
                report_afip_error(e, {
                    'etapa': 'init_AfipWsfe',
                    'cuit_emisor': self.emisor.get('cuit', ''),
                    'cert_path': cert_path,
                    'key_path': key_path,
                    'produccion': bool(self.emisor.get('produccion', False)),
                })
            except Exception:
                pass
            QMessageBox.critical(self, 'Error AFIP', f'No se pudo inicializar AFIP:\n{e}')
            return

        # Dialog de progreso modal
        prog = QDialog(self)
        prog.setWindowTitle('Solicitando CAE')
        prog.setModal(True)
        prog.setFixedSize(320, 110)
        prog.setWindowFlags(prog.windowFlags() & ~Qt.WindowContextHelpButtonHint & ~Qt.WindowCloseButtonHint)
        pl = QVBoxLayout(prog)
        pl.addWidget(QLabel('Conectando con AFIP, por favor esperá...'))
        pb_lbl = QLabel('')
        pb_lbl.setStyleSheet('color:#6f6a5d;font-size:11px;')
        pl.addWidget(pb_lbl)

        pv_emisor = int(self.emisor.get('punto_venta', 1))
        # Número de un intento anterior que quedó sin respuesta de ARCA, si es
        # el mismo comprobante: el worker se fija primero si quedó autorizado.
        pend = getattr(self, '_cae_pendiente', None)
        pendiente = pend[3] if pend and pend[:3] == (tipo, pv_emisor, total) else None

        worker = _CaeWorker(
            afip, tipo, pv_emisor,
            total, neto, iva_send, otros_send,
            cuit_cliente or None, cond_iva_cliente,
            pendiente=pendiente,
        )
        self._cae_worker = worker  # evitar GC

        def _ok(res):
            self._cae_pendiente = None
            prog.accept()
            self.cae_input.setText(str(res['cae']))
            self.vto_cae_input.setText(str(res['vto_cae']))
            self._do_generate_pdf(str(res['cae']), str(res['vto_cae']),
                                  nro_from_afip=int(res['nro_comprobante']))

        def _fail(exc):
            prog.accept()
            logger.error('AFIP CAE worker failed', exc_info=exc)
            try:
                from pos_system.utils.afip_error_reporter import report_afip_error
                report_afip_error(exc, {
                    'etapa': 'solicitar_cae',
                    'tipo_comprobante': tipo,
                    'punto_venta': self.emisor.get('punto_venta', 1),
                    'cuit_emisor': self.emisor.get('cuit', ''),
                    'cuit_receptor': cuit_cliente,
                    'cond_iva_receptor': cond_iva_cliente,
                    'total': total,
                    'neto': neto,
                    'iva': iva_send,
                    'produccion': bool(self.emisor.get('produccion', False)),
                })
            except Exception:
                pass
            if isinstance(exc, AFIPSinRespuesta) and exc.nro_comprobante:
                self._cae_pendiente = (tipo, pv_emisor, total, int(exc.nro_comprobante))
                aclaracion = ('ARCA no respondió. Al reintentar se fija primero si la '
                              'factura quedó hecha, así no sale dos veces.')
            else:
                aclaracion = 'La factura no se emitió.'
            resp = QMessageBox.question(
                self, 'Error ARCA',
                f'No se pudo obtener el CAE de ARCA:\n{exc}\n\n{aclaracion}\n\n¿Reintentar?',
                QMessageBox.Yes | QMessageBox.No, QMessageBox.Yes
            )
            if resp == QMessageBox.Yes:
                QTimer.singleShot(0, self._emit_factura)

        worker.ok.connect(_ok)
        worker.fail.connect(_fail)
        arrancar_hilo(worker)
        prog.exec_()

    def _do_generate_pdf(self, cae: str, vto_cae: str, nro_from_afip=None):
        """Genera el PDF, guarda la factura en DB y sincroniza a Firebase."""
        from pos_system.utils.pdf_generator import PDFGenerator
        from pos_system.database.db_manager import DatabaseManager

        tipo = self.tipo_combo.currentText()
        cliente = self.cliente_input.text().strip() or 'CONSUMIDOR FINAL'
        cuit_cliente = self.cuit_cliente_input.text().strip()
        razon_cliente = self.razon_social_cliente_input.text().strip()
        dom_cliente = self.domicilio_cliente_input.text().strip()
        cond_iva_cliente = self.condicion_iva_cliente.currentText()
        total = float(self.sale.get('total_amount', 0))
        iva = iva_contenido_de(tipo, self.iva_spin.value())
        nro = int(nro_from_afip) if nro_from_afip else self._get_next_nro_comprobante(tipo)

        nombre_perfil = self.emisor.get('nombre_perfil', self.emisor.get('razon_social', ''))

        pv = self.emisor.get('punto_venta', 1)
        factura = {
            # Emisor
            'cuit':               self.emisor.get('cuit', ''),
            'razon_social':       self.emisor.get('razon_social', ''),
            'domicilio':          self.emisor.get('domicilio', ''),
            'localidad':          self.emisor.get('localidad', ''),
            'telefono':           self.emisor.get('telefono', ''),
            'email':              self.emisor.get('email', ''),
            'ing_brutos':         self.emisor.get('ing_brutos', ''),
            'inicio_actividades': self.emisor.get('inicio_actividades', ''),
            'condicion_iva':      self.emisor.get('condicion_iva', 'Monotributista'),
            # Comprobante
            'tipo_comprobante':   tipo,
            'punto_venta':        pv,
            'nro_comprobante':    nro,
            'fecha':              now_ar().strftime('%d/%m/%Y %I:%M:%S %p'),
            'turno':              str(self.sale.get('id') or '').zfill(5),
            'pago':               self.pago_input.text().strip(),
            'modalidad':          self.modalidad_input.text().strip(),
            # Cliente / Receptor
            'cliente':                cliente,
            'cuit_receptor':          cuit_cliente,
            'razon_social_receptor':  razon_cliente,
            'domicilio_receptor':     dom_cliente,
            'condicion_iva_receptor': cond_iva_cliente,
            # Items
            'items':              self._build_items_factura(),
            # Totales
            'total':              total,
            'iva_contenido':      iva,
            'otros_impuestos':    0.0,
            # AFIP
            'cae':                cae,
            'vto_cae':            vto_cae,
            # Observaciones
            'notas':              self.notas_input.toPlainText().strip(),
            # Perfil emisor (para resumen webapp)
            'nombre_perfil':      nombre_perfil,
            # Remito conectado
            'remito':             f'X-{str(pv).zfill(5)}-{str(nro).zfill(8)}',
        }

        # Con CAE la factura ya existe en ARCA, salga o no el PDF de abajo:
        # quien abrió el diálogo tiene que enterarse igual, o la vuelve a emitir.
        if cae:
            self.factura_emitida = dict(factura)

        try:
            gen = PDFGenerator()
            self.pdf_path = gen.generate_factura_afip_a4(factura)

            # Guardar en tabla facturas local
            db = DatabaseManager()
            db.execute_update(
                """INSERT INTO facturas
                   (sale_id, tipo_comprobante, punto_venta, nro_comprobante, fecha,
                    cliente, cuit_cliente, cae, vto_cae, total, iva_contenido,
                    otros_impuestos, pdf_path, es_varios_2)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    self.sale.get('id'),
                    tipo,
                    self.emisor.get('punto_venta', 1),
                    nro,
                    now_ar().isoformat(),
                    cliente,
                    cuit_cliente,
                    cae,
                    vto_cae,
                    total,
                    iva,
                    0.0,
                    self.pdf_path,
                    1 if self.es_varios_2 else 0,
                )
            )

            # Sincronizar a Firebase para verlo en la webapp
            try:
                from pos_system.utils.firebase_sync import get_firebase_sync, now_ar_iso
                fb = get_firebase_sync()
                if fb and fb.enabled:
                    import threading
                    factura_fb = dict(factura)
                    factura_fb['sale_id'] = self.sale.get('id')
                    factura_fb['created_at'] = now_ar_iso()
                    factura_fb['es_varios_2'] = bool(self.es_varios_2)
                    # Factura de un pedido de la tienda: queda atada al pedido
                    # para poder encontrar una factura repetida.
                    if self.sale.get('pedido_tienda_id'):
                        factura_fb['pedido_id'] = str(self.sale.get('pedido_tienda_id'))
                        factura_fb['pedido_codigo'] = str(self.sale.get('pedido_tienda_codigo') or '')
                    threading.Thread(
                        target=lambda: fb.sync_factura(factura_fb), daemon=True
                    ).start()
            except Exception as e:
                import logging
                logging.getLogger(__name__).warning(f"sync_factura: {e}")
        except Exception as e:
            import traceback
            traceback.print_exc()
            QMessageBox.critical(self, 'Error', f'Error al generar PDF:\n{str(e)}')
            return

        # Lo que se emitió, para quien abrió el diálogo: el cobro de un pedido
        # de la tienda lo anota en el pedido y así ninguna otra caja lo vuelve
        # a facturar.
        self.factura_emitida = dict(factura)

        # PDF generado OK → confirmar y ofrecer abrir el PDF de la factura
        reply = QMessageBox.question(
            self, 'Factura generada',
            f'Factura generada correctamente.\n\nCAE: {cae}\nVto: {vto_cae}\n\n¿Abrir el PDF?',
            QMessageBox.Yes | QMessageBox.No, QMessageBox.Yes
        )
        if reply == QMessageBox.Yes:
            try:
                if platform.system() == 'Windows':
                    os.startfile(self.pdf_path)
                else:
                    subprocess.Popen(['xdg-open', self.pdf_path])
            except Exception:
                pass

        # Remito de entrega vinculado a la factura recién emitida (con el número
        # y el CAE reales). Si el usuario ya lo pidió desde el botón "Remito"
        # ("Facturar en AFIP"), se muestra directo; si llegó por "Generar
        # Factura PDF", se ofrece para que no quede oculto detrás de un botón.
        if getattr(self, '_show_remito_after_emit', False):
            self._show_remito_after_emit = False
            self._show_remito_preview(nro=nro, cae=cae, tipo=tipo, vinculado=True)
        else:
            r = QMessageBox.question(
                self, 'Remito de entrega',
                'La factura se generó correctamente.\n\n'
                '¿Generar también el remito de entrega (para que el cliente '
                'firme al recibir la mercadería)?',
                QMessageBox.Yes | QMessageBox.No, QMessageBox.Yes
            )
            if r == QMessageBox.Yes:
                self._show_remito_preview(nro=nro, cae=cae, tipo=tipo, vinculado=True)

        self.accept()
