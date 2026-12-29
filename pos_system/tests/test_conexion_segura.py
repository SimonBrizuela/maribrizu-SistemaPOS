"""Un certificado vencido guardado en Windows no puede dejar al POS sin actualizarse."""
import ssl
import urllib.error

import pytest

from pos_system.utils import conexion_segura as cs


class _Red:
    def __init__(self, *respuestas):
        self.respuestas = list(respuestas)
        self.contextos = []

    def __call__(self, pedido, timeout=None, context=None):
        self.contextos.append(context)
        r = self.respuestas.pop(0)
        if isinstance(r, Exception):
            raise r
        return r


def _vencido():
    return urllib.error.URLError(ssl.SSLCertVerificationError(1, 'certificate has expired'))


def test_si_windows_anda_no_cambia_nada(monkeypatch):
    red = _Red('ok')
    monkeypatch.setattr(cs.urllib.request, 'urlopen', red)
    assert cs.abrir('https://x', 5) == 'ok'
    assert red.contextos == [None]


def test_certificado_vencido_reintenta_verificando_igual(monkeypatch):
    red = _Red(_vencido(), 'ok')
    monkeypatch.setattr(cs.urllib.request, 'urlopen', red)
    assert cs.abrir('https://x', 5) == 'ok'
    contexto = red.contextos[1]
    assert contexto.verify_mode == ssl.CERT_REQUIRED and contexto.check_hostname


@pytest.mark.parametrize('error', [
    urllib.error.URLError(TimeoutError('sin red')),
    urllib.error.HTTPError('https://x', 500, 'mal', {}, None),
])
def test_los_demas_errores_no_se_reintentan(monkeypatch, error):
    red = _Red(error)
    monkeypatch.setattr(cs.urllib.request, 'urlopen', red)
    with pytest.raises(type(error)):
        cs.abrir('https://x', 5)
    assert len(red.contextos) == 1


def test_si_tampoco_cierra_con_los_propios_falla(monkeypatch):
    monkeypatch.setattr(cs.urllib.request, 'urlopen', _Red(_vencido(), _vencido()))
    with pytest.raises(urllib.error.URLError):
        cs.abrir('https://x', 5)


def test_el_actualizador_encuentra_la_version_nueva(monkeypatch):
    import io
    import json
    import threading
    from pos_system.utils import updater
    cuerpo = json.dumps({'tag_name': 'v9.9.9', 'assets': [
        {'name': 'SistemaPOS_Setup.exe', 'browser_download_url': 'https://x/s.exe'}]}).encode()
    monkeypatch.setattr(cs.urllib.request, 'urlopen', _Red(_vencido(), io.BytesIO(cuerpo)))
    listo, visto = threading.Event(), []
    updater.check_for_updates('3.0.80', 'a/b', lambda hay, info: (visto.append((hay, info)), listo.set()))
    assert listo.wait(5)
    assert visto[0][0] is True and visto[0][1]['download_url'] == 'https://x/s.exe'
