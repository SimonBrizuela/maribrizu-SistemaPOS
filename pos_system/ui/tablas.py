"""Llenar tablas sin que Qt recalcule el ancho de las columnas en cada celda."""
from contextlib import contextmanager

from PyQt5.QtCore import Qt
from PyQt5.QtWidgets import QHeaderView, QTableWidgetItem


@contextmanager
def llenando(tabla):
    """Congela el dibujo y los anchos automáticos mientras se carga la tabla.

    Con una columna en ResizeToContents, cada `setItem` vuelve a medir la tabla:
    28 presupuestos tardaban más de medio segundo. Acá se mide una vez, al final.
    """
    cabecera = tabla.horizontalHeader()
    automaticas = [c for c in range(tabla.columnCount())
                   if cabecera.sectionResizeMode(c) == QHeaderView.ResizeToContents]
    tabla.setUpdatesEnabled(False)
    for c in automaticas:
        cabecera.setSectionResizeMode(c, QHeaderView.Fixed)
    try:
        yield tabla
    finally:
        for c in automaticas:
            cabecera.setSectionResizeMode(c, QHeaderView.ResizeToContents)
        tabla.setUpdatesEnabled(True)


def alinear_cabecera(tabla, derecha=(), centro=()):
    """Cada título de columna sobre sus datos: los textos a la izquierda y los
    números a la derecha. Qt los centra todos y el título quedaba corrido."""
    for c in range(tabla.columnCount()):
        lado = Qt.AlignRight if c in derecha else Qt.AlignHCenter if c in centro else Qt.AlignLeft
        titulo = tabla.horizontalHeaderItem(c)
        if titulo is not None:
            titulo.setTextAlignment(lado | Qt.AlignVCenter)


def celda_plata(texto):
    celda = QTableWidgetItem(texto)
    celda.setTextAlignment(Qt.AlignRight | Qt.AlignVCenter)
    return celda
