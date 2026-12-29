"""Llenar tablas sin que Qt recalcule el ancho de las columnas en cada celda."""
from contextlib import contextmanager

from PyQt5.QtWidgets import QHeaderView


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
