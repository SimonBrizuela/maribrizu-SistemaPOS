"""Cómo se escribe y cómo se lee la plata en el POS, en un solo lugar.

Convivían tres formatos ($1148450.00, $1,148,450.00 y $1.148.450,00) y cada
campo leía lo tipeado a su manera: "1.500" en Varios 2 facturaba $1,50.
"""
import re
from datetime import datetime

_MILES = re.compile(r'^\d{1,3}(\.\d{3})+$')


def numero_ar(n) -> str:
    """1148450 -> '1.148.450' · 1500.5 -> '1.500,50'. Sin centavos si no hay."""
    try:
        v = round(float(n or 0), 2)
    except (TypeError, ValueError):
        v = 0.0
    if v == int(v):
        return f'{int(v):,}'.replace(',', '.')
    return f'{v:,.2f}'.replace(',', '@').replace('.', ',').replace('@', '.')


def plata(n) -> str:
    """Lo mismo con el signo pesos: '$1.500'."""
    return f'${numero_ar(n)}'


def leer_plata(texto):
    """Lee un importe tipeado a mano. None si está vacío o no es un número.

    La coma siempre es decimal. El punto es de miles cuando separa grupos de
    tres ("1.500", "1.234.567") y decimal en el resto ("12.5").
    """
    t = str(texto or '').strip().replace('$', '').replace(' ', '')
    if ',' in t:
        t = t.replace('.', '').replace(',', '.')
    elif _MILES.match(t):
        t = t.replace('.', '')
    if not re.match(r'^\d*\.?\d*$', t) or not any(c.isdigit() for c in t):
        return None
    return float(t)


def fecha_ar(texto, con_hora=True) -> str:
    """'2026-12-29T10:30:00' -> '29/12/2026 10:30'. Si no es una fecha, queda igual."""
    texto = str(texto or '').strip()
    try:
        dt = datetime.fromisoformat(texto.replace('T', ' ')[:16])
    except ValueError:
        return texto
    return dt.strftime('%d/%m/%Y %H:%M' if con_hora else '%d/%m/%Y')


def plural(palabra: str, n) -> str:
    """'unidad' → 'unidades', 'pack' → 'packs', salvo que sea uno solo."""
    if not palabra or float(n or 0) == 1:
        return palabra
    if palabra[-1].lower() in 'aeiou':
        return palabra + 's'
    if palabra[-1].lower() in 'dlnr':
        return palabra + 'es'
    return palabra if palabra[-1].lower() == 's' else palabra + 's'
