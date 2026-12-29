"""Abrir direcciones https aunque Windows tenga un certificado viejo guardado.

En diciembre de 2026 GitHub pasó a Let's Encrypt y las PCs que tenían en
Windows una copia vencida de "ISRG Root X2" rechazaban la conexión
("certificate has expired"): el POS no encontraba sus propias actualizaciones.
"""
import logging
import ssl
import urllib.error
import urllib.request

logger = logging.getLogger(__name__)


def _es_de_certificado(error):
    return (isinstance(error, ssl.SSLCertVerificationError)
            or isinstance(getattr(error, 'reason', None), ssl.SSLCertVerificationError))


def abrir(pedido, timeout):
    """Como urllib.request.urlopen. Si el certificado no cierra con los de
    Windows, se verifica con los de certifi, que viajan con el programa. Nunca
    se abre sin verificar."""
    try:
        return urllib.request.urlopen(pedido, timeout=timeout)
    except (urllib.error.URLError, ssl.SSLCertVerificationError) as e:
        if not _es_de_certificado(e):
            raise
        try:
            import certifi
            contexto = ssl.create_default_context(cafile=certifi.where())
        except (ImportError, OSError):
            raise e
        logger.info('Certificados de Windows desactualizados: se verifica con los del programa')
        return urllib.request.urlopen(pedido, timeout=timeout, context=contexto)
