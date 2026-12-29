"""Arrancar un QThread sin que se pueda destruir mientras corre.

Si un QThread se destruye con el trabajo a medias, Qt no tira un error: cierra el
programa entero. Pasaba al salir del POS con el Historial cargando y al buscar
otro CUIT mientras ARCA todavía contestaba por el anterior.
"""
import threading
import time

from PyQt5.QtWidgets import QApplication

_vivos = set()
_lock = threading.Lock()
_app_avisada = None


def arrancar_hilo(hilo):
    """Arranca `hilo` y lo guarda hasta que termine, aunque se cierre la pantalla
    que lo pidió. El hilo no tiene que tener `parent`: se iría con él."""
    global _app_avisada
    app = QApplication.instance()
    with _lock:
        for h in [h for h in _vivos if h.isFinished()]:
            _vivos.discard(h)
        _vivos.add(hilo)
        if app is not None and app is not _app_avisada:
            app.aboutToQuit.connect(esperar_hilos)
            _app_avisada = app
    hilo.start()


def esperar_hilos(segundos: float = 4):
    """Al salir: deja terminar lo que esté corriendo, con un tope."""
    limite = time.monotonic() + segundos
    with _lock:
        corriendo = [h for h in _vivos if h.isRunning()]
    for h in corriendo:
        h.quit()  # la escucha remota espera órdenes para siempre: hay que cortarla
    for h in corriendo:
        h.wait(max(0, int((limite - time.monotonic()) * 1000)))
