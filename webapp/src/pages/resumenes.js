import { collection, getDocs, query, orderBy, where, limit } from 'firebase/firestore';
import { getCached, peekCacheValue } from '../cache.js';
import { getFechaInicio, isVentaVarios2, isItemVarios2 } from '../config.js';
import { getSaleNumberMap, displayNumForVenta } from '../sale_numbers.js';
import { alertDialog, escHtml } from '../components/dialogs.js';
// Una venta con Pago Mixto deja una parte en el cajón y otra en el banco:
// `repartoDeItem` es quien sabe cuánto va a cada lado. Gemelo en Python.
import { repartoDeItem } from '../medios_de_pago.js';
// Lo fraccionado llega con el nombre decorado y la cantidad en la presentación
// vendida: hay que leerlo antes de armar el top de productos.
import { parseNombreItem, buscarPorNombre, unidadesDelRenglon } from '../nombre_item.js';

export async function renderResumenes(container, db) {
  // Shell vacío al toque: stat cards arriba + tabla con headers reales.
  const _statCard = (label, color) => `
    <div style="background:var(--surface);border-radius:12px;padding:18px;box-shadow:0 1px 4px rgba(0,0,0,0.08);border-left:4px solid ${color}">
      <div style="font-size:11px;color:var(--text-muted);font-weight:600;text-transform:uppercase;letter-spacing:.5px">${label}</div>
      <div style="font-size:24px;font-weight:700;color:var(--text-muted);margin-top:6px">—</div>
      <div style="font-size:12px;color:var(--text-muted);margin-top:2px">&nbsp;</div>
    </div>`;
  container.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px;flex-wrap:wrap;gap:12px">
      <h2 style="margin:0;font-size:20px;font-weight:700">📊 Resúmenes Mensuales</h2>
      <div style="display:flex;gap:8px">
        <button class="skel" style="height:36px;width:140px;border-radius:8px" disabled></button>
        <button class="skel" style="height:36px;width:140px;border-radius:8px" disabled></button>
      </div>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;margin-bottom:24px">
      ${_statCard('Total Acumulado', '#0d6efd')}
      ${_statCard('Total Ventas', '#198754')}
      ${_statCard('Mejor Mes', '#f59e0b')}
    </div>
    <div class="table-card">
      <div class="table-card-header">
        <h3>📅 Detalle por Mes</h3>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr>
            <th>Mes</th>
            <th style="text-align:center"># Ventas</th>
            <th>Total</th>
            <th>Efectivo</th>
            <th>Transferencia</th>
            <th>Descuentos</th>
            <th>Ticket Prom.</th>
          </tr></thead>
          <tbody>
            ${Array(6).fill('<tr><td colspan="7" style="padding:6px 12px"><div class="skel" style="height:28px;border-radius:6px"></div></td></tr>').join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  const fechaInicioStr = await getFechaInicio(db);
  const [inicioYear, inicioMonth] = fechaInicioStr.split('-').map(Number);

  // Fuente única: `ventas_por_dia` (mismo dataset que Historial Diario). Antes tomábamos
  // total/efectivo/transferencia desde la colección `ventas`, pero quedaba inconsistente
  // con Historial cuando `ventas` no tenía todos los registros sincronizados.
  // descuento se mantiene desde `ventas` (no está a nivel de item).
  const [itemsRaw, ventasRaw] = await Promise.all([
    getCached('historial:ventas_dia:v3', async () => {
      const snap = await getDocs(query(collection(db, 'ventas_por_dia'), orderBy('fecha', 'desc')));
      return snap.docs.map(d => {
        const data  = d.data();
        const parts = d.id.split('_');
        const pcId  = parts.length >= 3 ? parts.slice(0, -2).join('_') : '';
        return { ...data, _pc_id: pcId };
      });
    }, { ttl: 60 * 1000 }),
    // Todas las ventas del store: `ventas:lista` son solo las últimas 500 y los
    // descuentos de los meses anteriores salían en $ 0.
    getCached('dashboard:ventas', async () => {
      const snap = await getDocs(query(collection(db, 'ventas'), orderBy('created_at', 'desc')));
      return snap.docs.map(d => ({ id: d.id, ...d.data() }));
    }, { memOnly: true }),
  ]);

  const fechaInicio = new Date(fechaInicioStr + 'T00:00:00-03:00');
  const monthNames = ['enero','febrero','marzo','abril','mayo','junio',
                      'julio','agosto','septiembre','octubre','noviembre','diciembre'];

  // El catálogo, para traducir las presentaciones del top de productos. Si el
  // store todavía no lo tiene, el resumen sale igual sin la conversión.
  const catPorNombre = {};
  for (const p of (peekCacheValue('catalogo:all') || [])) {
    const n = String(p?.nombre || '').toUpperCase().trim();
    if (n && !catPorNombre[n]) catPorNombre[n] = p;
  }

  const itemsFiltrados = itemsRaw.filter(v => {
    if (v.deleted === true) return false;
    if (isItemVarios2(v)) return false;
    const f = (v.fecha || '').split('/').reverse().join('-');
    return f >= fechaInicioStr;
  });
  const ventasFiltradas = ventasRaw.filter(v =>
    v.deleted !== true && !isVentaVarios2(v) && parseArDate(v.created_at) >= fechaInicio
  );

  // Agrupar por YYYY-MM
  const mesesMap = {};
  const getMes = (anio, mes_num) => {
    const key = `${anio}-${String(mes_num).padStart(2,'0')}`;
    if (!mesesMap[key]) {
      mesesMap[key] = {
        anio, mes_num,
        mes_nombre: `${monthNames[mes_num-1]} ${anio}`,
        total: 0, efectivo: 0, transferencia: 0, descuentos_total: 0,
        _ventas: new Set(),  // unique (pc_id|num_venta) — recuento real de ventas
        _prods: {},
      };
    }
    return mesesMap[key];
  };

  // Agregados de monto/pago/conteo y top productos desde ventas_por_dia (single source).
  for (const it of itemsFiltrados) {
    const [dd, mm, yy] = (it.fecha || '').split('/');
    if (!yy || !mm) continue;
    const g = getMes(Number(yy), Number(mm));
    const sub = Number(it.subtotal || 0);
    const parte = repartoDeItem(it);
    g.total += sub;
    g.transferencia += parte.transferencia;
    g.efectivo      += parte.efectivo;
    g._ventas.add(`${it._pc_id || ''}|${it.num_venta}`);

    // Por el nombre limpio y con las unidades traducidas: agrupar por el
    // renglón decorado partía el mismo producto en varias filas del top, y
    // sumar "1 rollo(s)" con "2 m" daba un 3 que no significa nada.
    const crudo = it.producto || it.product_name || '?';
    const name = String(parseNombreItem(crudo).base || crudo).trim() || '?';
    if (!g._prods[name]) g._prods[name] = { producto: name, cantidad: 0, total: 0 };
    g._prods[name].cantidad += unidadesDelRenglon(
      { producto: crudo, cantidad: it.cantidad ?? 1 },
      buscarPorNombre(catPorNombre, crudo),
    );
    g._prods[name].total    += sub;
  }

  // Descuentos: solo este campo se toma de `ventas` (no está a nivel de item en ventas_por_dia).
  for (const v of ventasFiltradas) {
    const dt = parseArDate(v.created_at);
    const arStr = dt.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    const [y, m] = arStr.split('-').map(Number);
    const g = getMes(y, m);
    g.descuentos_total += Number(v.discount || 0);
  }

  const meses = Object.values(mesesMap).map(g => {
    const numVentas = g._ventas.size;
    return {
      anio: g.anio,
      mes_num: g.mes_num,
      mes_nombre: g.mes_nombre,
      num_ventas: numVentas,
      total: g.total,
      efectivo: g.efectivo,
      transferencia: g.transferencia,
      descuentos_total: g.descuentos_total,
      ticket_promedio: numVentas > 0 ? g.total / numVentas : 0,
      top_productos: Object.values(g._prods).sort((a,b) => b.total - a.total).slice(0, 10),
    };
  }).filter(m => {
    if (m.anio > inicioYear) return true;
    if (m.anio < inicioYear) return false;
    return m.mes_num >= inicioMonth;
  }).sort((a, b) => b.anio - a.anio || b.mes_num - a.mes_num);

  // Totales generales
  const totalGeneral = meses.reduce((a, m) => a + (m.total || 0), 0);
  const totalVentas  = meses.reduce((a, m) => a + (m.num_ventas || 0), 0);
  const mejorMes     = meses.reduce((best, m) => (!best || m.total > best.total) ? m : best, null);

  container.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:20px;flex-wrap:wrap;gap:12px">
      <h2 style="margin:0;font-size:20px;font-weight:700;color:var(--text-strong)">📊 Resúmenes Mensuales</h2>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button id="btnExportCSV" style="background:#198754;color:white;border:none;border-radius:8px;padding:8px 18px;font-weight:600;cursor:pointer;display:flex;align-items:center;gap:6px;font-size:13px">
          <span class="material-icons" style="font-size:16px">table_chart</span> Exportar Excel
        </button>
        <button id="btnExportPDF" style="background:#dc3545;color:white;border:none;border-radius:8px;padding:8px 18px;font-weight:600;cursor:pointer;display:flex;align-items:center;gap:6px;font-size:13px">
          <span class="material-icons" style="font-size:16px">picture_as_pdf</span> Exportar PDF
        </button>
      </div>
    </div>

    <!-- Tarjetas resumen -->
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;margin-bottom:24px">
      <div style="background:var(--surface);border-radius:12px;padding:18px;box-shadow:0 1px 4px rgba(0,0,0,0.08);border-left:4px solid #0d6efd">
        <div style="font-size:11px;color:var(--text-muted);font-weight:600;text-transform:uppercase;letter-spacing:.5px">Total Acumulado</div>
        <div style="font-size:24px;font-weight:700;color:var(--text-strong);margin-top:6px">$${fmt(totalGeneral)}</div>
        <div style="font-size:12px;color:var(--text-muted);margin-top:2px">${meses.length} meses registrados</div>
      </div>
      <div style="background:var(--surface);border-radius:12px;padding:18px;box-shadow:0 1px 4px rgba(0,0,0,0.08);border-left:4px solid #198754">
        <div style="font-size:11px;color:var(--text-muted);font-weight:600;text-transform:uppercase;letter-spacing:.5px">Total Ventas</div>
        <div style="font-size:24px;font-weight:700;color:var(--tint-green-fg);margin-top:6px">${totalVentas.toLocaleString('es-AR')}</div>
        <div style="font-size:12px;color:var(--text-muted);margin-top:2px">transacciones totales</div>
      </div>
      <div style="background:var(--surface);border-radius:12px;padding:18px;box-shadow:0 1px 4px rgba(0,0,0,0.08);border-left:4px solid #f59e0b">
        <div style="font-size:11px;color:var(--text-muted);font-weight:600;text-transform:uppercase;letter-spacing:.5px">Mejor Mes</div>
        <div style="font-size:20px;font-weight:700;color:var(--text-strong);margin-top:6px">${mejorMes ? mejorMes.mes_nombre : '-'}</div>
        <div style="font-size:12px;color:var(--text-muted);margin-top:2px">${mejorMes ? '$' + fmt(mejorMes.total) : '-'}</div>
      </div>
    </div>

    <!-- Tabla de meses -->
    <div class="table-card" id="printable">
      <div class="table-card-header">
        <h3>📅 Detalle por Mes</h3>
      </div>
      <div class="table-wrap">
        <table id="tablaResumenes">
          <thead><tr>
            <th>Mes</th>
            <th style="text-align:center"># Ventas</th>
            <th>Total</th>
            <th>Efectivo</th>
            <th>Transferencia</th>
            <th>Descuentos</th>
            <th>Ticket Prom.</th>
          </tr></thead>
          <tbody>
            ${meses.length === 0 ? `<tr><td colspan="7" style="text-align:center;padding:40px;color:var(--text-muted)">Sin datos mensuales aún. Los resúmenes se generan automáticamente al realizar ventas.</td></tr>` :
            meses.map((m, i) => `
              <tr class="mes-row" data-idx="${i}" style="cursor:pointer" title="Click para ver top productos">
                <td><b style="color:var(--text-strong)">${capFirst(m.mes_nombre || '-')}</b></td>
                <td style="text-align:center"><span class="badge badge-blue">${m.num_ventas || 0}</span></td>
                <td><b style="color:var(--tint-green-fg)">$${fmt(m.total)}</b></td>
                <td>$${fmt(m.efectivo)}</td>
                <td>$${fmt(m.transferencia)}</td>
                <td style="color:var(--tint-red-fg)">${(m.descuentos_total || 0) > 0 ? '-$' + fmt(m.descuentos_total) : '-'}</td>
                <td>$${fmt(m.ticket_promedio)}</td>
              </tr>
              <tr class="mes-detail" id="detail-${i}" style="display:none">
                <td colspan="7" style="background:var(--surface-2);padding:16px">
                  <b style="color:var(--text-muted)">🏆 Top productos de ${capFirst(m.mes_nombre || '')}:</b>
                  <div style="margin-top:10px;display:flex;flex-wrap:wrap;gap:8px">
                    ${(m.top_productos || []).length === 0 ? '<span style="color:var(--text-muted)">Sin datos</span>' :
                    (m.top_productos || []).map((p, j) => `
                      <div style="background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:8px 14px;min-width:140px">
                        <div style="font-size:11px;color:var(--text-muted)">#${j+1}</div>
                        <div style="font-weight:600;color:var(--text-strong);font-size:13px">${p.producto || '-'}</div>
                        <div style="font-size:12px;color:var(--tint-green-fg);margin-top:2px">$${fmt(p.total)} · ${p.cantidad} un.</div>
                      </div>
                    `).join('')}
                  </div>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  // Toggle detalles al hacer click en fila de mes
  container.querySelectorAll('.mes-row').forEach(row => {
    row.addEventListener('click', () => {
      const idx = row.dataset.idx;
      const detail = document.getElementById(`detail-${idx}`);
      const isOpen = detail.style.display !== 'none';
      // Cerrar todos
      container.querySelectorAll('.mes-detail').forEach(d => d.style.display = 'none');
      container.querySelectorAll('.mes-row').forEach(r => r.style.background = '');
      if (!isOpen) {
        detail.style.display = '';
        row.style.background = 'var(--tint-blue-bg)';
      }
    });
  });

  // Exportar Excel (.xls) \u2014 HTML que Excel parsea con formato (negrita, totales, n\u00FAmeros).
  // Mejor que CSV: respeta formato es-AR, headers destacados y fila de totales sin
  // depender de la config regional del Excel del usuario.
  document.getElementById('btnExportCSV').addEventListener('click', () => {
    const ahora = new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
    const fechaSlug = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
    const periodoStr = meses.length > 0
      ? `${capFirst(meses[meses.length-1].mes_nombre)} \u2014 ${capFirst(meses[0].mes_nombre)}`
      : 'Sin datos';
    const totalGen = meses.reduce((a, m) => a + (m.total || 0), 0);
    const efectivoGen = meses.reduce((a, m) => a + (m.efectivo || 0), 0);
    const transferGen = meses.reduce((a, m) => a + (m.transferencia || 0), 0);
    const descuentosGen = meses.reduce((a, m) => a + (m.descuentos_total || 0), 0);
    const ventasGen = meses.reduce((a, m) => a + (m.num_ventas || 0), 0);
    const ticketGen = ventasGen > 0 ? totalGen / ventasGen : 0;

    // mso-number-format hace que Excel trate la celda como n\u00FAmero (no texto)
    const numFmt = 'mso-number-format:"#,##0.00"';
    const intFmt = 'mso-number-format:"0"';
    const cellStyle = 'padding:6px 10px;border:1px solid #d0d7de;font-family:Calibri,Arial,sans-serif;font-size:11pt';
    const headStyle = `${cellStyle};background:#1a3a5c;color:#fff;font-weight:700;text-align:center`;
    const totStyle  = `${cellStyle};background:var(--surface-3);font-weight:700;border-top:2px solid #1a3a5c`;

    const dataRows = meses.map((m, i) => {
      const bg = i % 2 === 0 ? 'var(--surface)' : 'var(--surface-2)';
      const cs = `${cellStyle};background:${bg}`;
      return `
        <tr>
          <td style="${cs};font-weight:600">${capFirst(m.mes_nombre || '-')}</td>
          <td style="${cs};text-align:center;${intFmt}">${m.num_ventas || 0}</td>
          <td style="${cs};text-align:right;${numFmt};color:var(--tint-green-fg);font-weight:600">${(m.total||0).toFixed(2)}</td>
          <td style="${cs};text-align:right;${numFmt}">${(m.efectivo||0).toFixed(2)}</td>
          <td style="${cs};text-align:right;${numFmt}">${(m.transferencia||0).toFixed(2)}</td>
          <td style="${cs};text-align:right;${numFmt};color:var(--tint-red-fg)">${(m.descuentos_total||0).toFixed(2)}</td>
          <td style="${cs};text-align:right;${numFmt}">${(m.ticket_promedio||0).toFixed(2)}</td>
        </tr>`;
    }).join('');

    const html = `<!DOCTYPE html>
<html xmlns:o="urn:schemas-microsoft-com:office:office"
      xmlns:x="urn:schemas-microsoft-com:office:excel"
      xmlns="http://www.w3.org/TR/REC-html40">
<head>
  <meta charset="UTF-8">
  <!--[if gte mso 9]><xml>
    <x:ExcelWorkbook><x:ExcelWorksheets><x:ExcelWorksheet>
      <x:Name>Res\u00FAmenes Mensuales</x:Name>
      <x:WorksheetOptions><x:DisplayGridlines/></x:WorksheetOptions>
    </x:ExcelWorksheet></x:ExcelWorksheets></x:ExcelWorkbook>
  </xml><![endif]-->
  <style>
    table { border-collapse:collapse; }
    .title { font-family:Calibri,Arial,sans-serif; font-size:18pt; font-weight:700; color:#1a3a5c; }
    .subtitle { font-family:Calibri,Arial,sans-serif; font-size:10pt; color:var(--text-muted); }
  </style>
</head>
<body>
  <table>
    <tr><td colspan="7" class="title" style="padding:10px 0">Res\u00FAmenes Mensuales</td></tr>
    <tr><td colspan="7" class="subtitle">Per\u00EDodo: ${periodoStr}</td></tr>
    <tr><td colspan="7" class="subtitle">Generado: ${ahora}</td></tr>
    <tr><td colspan="7" style="height:8px"></td></tr>
    <tr>
      <th style="${headStyle};text-align:left">Mes</th>
      <th style="${headStyle}"># Ventas</th>
      <th style="${headStyle}">Total</th>
      <th style="${headStyle}">Efectivo</th>
      <th style="${headStyle}">Transferencia</th>
      <th style="${headStyle}">Descuentos</th>
      <th style="${headStyle}">Ticket Prom.</th>
    </tr>
    ${dataRows || `<tr><td colspan="7" style="${cellStyle};text-align:center;color:var(--text-muted)">Sin datos</td></tr>`}
    <tr>
      <td style="${totStyle}">TOTAL GENERAL</td>
      <td style="${totStyle};text-align:center;${intFmt}">${ventasGen}</td>
      <td style="${totStyle};text-align:right;${numFmt};color:var(--tint-green-fg)">${totalGen.toFixed(2)}</td>
      <td style="${totStyle};text-align:right;${numFmt}">${efectivoGen.toFixed(2)}</td>
      <td style="${totStyle};text-align:right;${numFmt}">${transferGen.toFixed(2)}</td>
      <td style="${totStyle};text-align:right;${numFmt};color:var(--tint-red-fg)">${descuentosGen.toFixed(2)}</td>
      <td style="${totStyle};text-align:right;${numFmt}">${ticketGen.toFixed(2)}</td>
    </tr>
  </table>
</body>
</html>`;

    const blob = new Blob(['\uFEFF' + html], { type: 'application/vnd.ms-excel;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `resumenes_mensuales_${fechaSlug}.xls`;
    a.click();
    URL.revokeObjectURL(url);
  });

  // Exportar PDF profesional
  document.getElementById('btnExportPDF').addEventListener('click', async () => {
    const btn = document.getElementById('btnExportPDF');
    btn.disabled = true;
    btn.innerHTML = '<span class="material-icons" style="font-size:16px;vertical-align:middle">hourglass_top</span> Generando...';

    try {
      const [ventasRaw, ventasDiaRaw, saleNumMap] = await Promise.all([
        // Lo que ya tiene el store: todas las ventas (antes, las últimas 500) y
        // los renglones con su PC. Antes eran dos descargas completas de
        // ventas_por_dia por clic, por el SDK.
        getCached('dashboard:ventas', async () => {
          const snap = await getDocs(query(collection(db, 'ventas'), orderBy('created_at', 'desc')));
          return snap.docs.map(d => ({ id: d.id, ...d.data() }));
        }, { memOnly: true }),
        getCached('historial:ventas_dia:v3', async () => {
          const snap = await getDocs(query(collection(db, 'ventas_por_dia'), orderBy('fecha_dt', 'desc')));
          return snap.docs.map(d => {
            const parts = d.id.split('_');
            return { ...d.data(), _pc_id: parts.length >= 3 ? parts.slice(0, -2).join('_') : '' };
          });
        }),
        getSaleNumberMap(db),
      ]);

      const fechaInicio = new Date(fechaInicioStr + 'T00:00:00-03:00');
      const ventas    = ventasRaw.filter(v => v.deleted !== true && !isVentaVarios2(v) && parseArDate(v.created_at) >= fechaInicio);
      const ventasDia = ventasDiaRaw.filter(v => {
        if (v.deleted === true) return false;
        if (isItemVarios2(v)) return false;
        const f = (v.fecha || '').split('/').reverse().join('-');
        return f >= fechaInicioStr;
      });

      // Agrupar items por pc_id + num_venta (evita colisiones entre PCs con mismo contador local)
      // ventasDiaRaw tiene doc.id disponible; ventasDia (ya filtrado) lo perdió, pero como solo
      // se usa el saleId de v.sale_id de ventas, reconstruimos el map desde el snapshot crudo.
      const itemsPorVenta = {};
      ventasDiaRaw.forEach(data => {
        if (data.deleted === true) return;
        if (isItemVarios2(data)) return;
        if ((data.fecha || '').split('/').reverse().join('-') < fechaInicioStr) return;
        const pcId  = data._pc_id || '';
        const key   = pcId ? `${pcId}_${data.num_venta}` : String(data.num_venta);
        if (!itemsPorVenta[key]) itemsPorVenta[key] = [];
        itemsPorVenta[key].push(data);
      });

      // Agrupar ventas por mes
      const ventasPorMes = {};
      ventas.forEach(v => {
        const dt = parseArDate(v.created_at);
        const arStr = dt.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
        const mesKey = arStr.slice(0, 7); // "YYYY-MM"
        if (!ventasPorMes[mesKey]) ventasPorMes[mesKey] = [];
        ventasPorMes[mesKey].push({ ...v, _dt: dt });
      });

      const ahora = new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
      const totalGeneral2 = meses.reduce((a, m) => a + (m.total || 0), 0);
      const totalVentas2  = meses.reduce((a, m) => a + (m.num_ventas || 0), 0);
      const periodoStr = meses.length > 0
        ? `${capFirst(meses[meses.length-1].mes_nombre)} ${meses[meses.length-1].anio} — ${capFirst(meses[0].mes_nombre)} ${meses[0].anio}`
        : 'Todos los períodos';

      let html = `<!DOCTYPE html><html><head>
      <meta charset="UTF-8">
      <title>Informe de Ventas</title>
      <style>
        * { margin:0; padding:0; box-sizing:border-box; }
        body { font-family:'Segoe UI',Arial,sans-serif; color:#222; background:var(--surface); font-size:12px; }

        /* PORTADA */
        .portada { page-break-after:always; padding:80px 60px; display:flex; flex-direction:column; height:100vh; }
        .portada .top-bar { width:100%; height:6px; background:#1a3a5c; margin-bottom:60px; }
        .portada .empresa { font-size:13px; color:var(--text-muted); letter-spacing:1px; text-transform:uppercase; margin-bottom:6px; }
        .portada h1 { font-size:32px; font-weight:700; color:#1a3a5c; margin-bottom:4px; letter-spacing:-0.5px; }
        .portada .subtitulo { font-size:14px; color:var(--text-muted); margin-bottom:50px; }
        .portada .info-bloque { border-left:4px solid #1a3a5c; padding-left:20px; margin-bottom:40px; }
        .portada .info-bloque p { font-size:13px; color:var(--text); margin-bottom:6px; }
        .portada .info-bloque p b { color:#1a3a5c; }
        .portada .resumen-tabla { width:100%; border-collapse:collapse; margin-top:20px; }
        .portada .resumen-tabla td { padding:12px 16px; border:1px solid #dde3eb; font-size:13px; }
        .portada .resumen-tabla td:first-child { color:var(--text-muted); width:50%; }
        .portada .resumen-tabla td:last-child { font-weight:700; color:#1a3a5c; font-size:15px; }
        .portada .resumen-tabla tr:nth-child(odd) td { background:var(--surface-2); }
        .portada .bottom { margin-top:auto; font-size:10px; color:var(--text-muted); border-top:1px solid var(--border); padding-top:14px; display:flex; justify-content:space-between; }

        /* PÁGINAS */
        .page { padding:28px 35px; }
        .page-header { display:flex; justify-content:space-between; align-items:flex-end; border-bottom:2px solid #1a3a5c; padding-bottom:10px; margin-bottom:20px; }
        .page-header .titulo { font-size:16px; font-weight:700; color:#1a3a5c; }
        .page-header .meta { font-size:10px; color:var(--text-muted); text-align:right; }

        .section-label { font-size:10px; font-weight:700; color:#1a3a5c; text-transform:uppercase; letter-spacing:1px; margin:20px 0 8px; border-bottom:1px solid #dde3eb; padding-bottom:4px; }

        /* TABLA RESUMEN */
        .t { width:100%; border-collapse:collapse; font-size:11px; }
        .t th { background:#1a3a5c; color:white; padding:8px 10px; text-align:left; font-size:10px; font-weight:600; text-transform:uppercase; letter-spacing:0.4px; }
        .t th.r { text-align:right; }
        .t td { padding:8px 10px; border-bottom:1px solid #eaecef; }
        .t td.r { text-align:right; }
        .t tr:nth-child(even) td { background:var(--surface-2); }
        .t .tot td { background:var(--surface-3); font-weight:700; border-top:1px solid #b0bec5; }

        /* MES ENCABEZADO */
        .mes-hdr { page-break-before:always; margin-bottom:16px; padding:14px 18px; background:var(--surface-2); border-left:5px solid #1a3a5c; display:flex; justify-content:space-between; align-items:center; }
        .mes-hdr .mes-nombre { font-size:15px; font-weight:700; color:#1a3a5c; }
        .mes-hdr .mes-stats { display:flex; gap:28px; }
        .mes-hdr .mes-stats div { text-align:right; }
        .mes-hdr .mes-stats .lbl { font-size:9px; color:var(--text-muted); text-transform:uppercase; letter-spacing:0.5px; }
        .mes-hdr .mes-stats .val { font-size:13px; font-weight:700; color:#1a3a5c; }

        /* TOP PRODUCTOS */
        .top-tabla { width:100%; border-collapse:collapse; font-size:11px; margin-bottom:16px; }
        .top-tabla th { background:#3d5a80; color:white; padding:6px 10px; text-align:left; font-size:10px; }
        .top-tabla th.r { text-align:right; }
        .top-tabla td { padding:6px 10px; border-bottom:1px solid #eaecef; }
        .top-tabla td.r { text-align:right; }
        .top-tabla tr:nth-child(even) td { background:var(--surface-2); }

        /* TABLA VENTAS */
        .vt { width:100%; border-collapse:collapse; font-size:10.5px; }
        .vt th { background:#3d5a80; color:white; padding:6px 9px; text-align:left; font-size:9.5px; font-weight:600; text-transform:uppercase; letter-spacing:0.3px; }
        .vt th.r { text-align:right; }
        .vt td { padding:5px 9px; border-bottom:1px solid var(--border); vertical-align:top; }
        .vt td.r { text-align:right; }
        .vt .vr td { background:var(--surface-2); font-weight:600; color:#1a3a5c; border-top:1px solid #d0d8e4; }
        .vt .ir td { color:var(--text-muted); padding-left:22px; font-size:10px; }
        .vt .sr td { background:var(--tint-green-bg); font-weight:700; color:#2d6a4f; font-size:10px; border-top:1px dashed #b7d7c2; }
        .vt .tmr td { background:#1a3a5c; color:white; font-weight:700; font-size:11px; padding:8px 9px; }
        .ef { color:#2d6a4f; font-weight:600; }
        .tr2 { color:#1a3a5c; font-weight:600; }

        .page-footer { margin-top:20px; padding-top:8px; border-top:1px solid var(--border); display:flex; justify-content:space-between; font-size:9px; color:var(--text-muted); }
        @media print { body { -webkit-print-color-adjust:exact; print-color-adjust:exact; } }
      </style></head><body>`;

      // PORTADA
      html += `<div class="portada">
        <div class="top-bar"></div>
        <div class="empresa">Sistema de Punto de Venta</div>
        <h1>Informe de Ventas</h1>
        <div class="subtitulo">Reporte consolidado por período</div>
        <div class="info-bloque">
          <p><b>Período:</b> ${periodoStr}</p>
          <p><b>Fecha de emisión:</b> ${ahora}</p>
          <p><b>Meses incluidos:</b> ${meses.length}</p>
        </div>
        <table class="resumen-tabla">
          <tr><td>Total recaudado</td><td>$${fmt(totalGeneral2)}</td></tr>
          <tr><td>Total de ventas realizadas</td><td>${totalVentas2.toLocaleString('es-AR')}</td></tr>
          <tr><td>Ticket promedio general</td><td>$${fmt(totalGeneral2/(totalVentas2||1))}</td></tr>
          <tr><td>Total cobrado en efectivo</td><td>$${fmt(meses.reduce((a,m)=>a+(m.efectivo||0),0))}</td></tr>
          <tr><td>Total cobrado por transferencia</td><td>$${fmt(meses.reduce((a,m)=>a+(m.transferencia||0),0))}</td></tr>
        </table>
        <div class="bottom">
          <span>Documento generado automáticamente — uso interno</span>
          <span>${ahora}</span>
        </div>
      </div>`;

      // RESUMEN POR MES
      html += `<div class="page">
        <div class="page-header">
          <div class="titulo">Resumen por Mes</div>
          <div class="meta">Período: ${periodoStr}<br>Emitido: ${ahora}</div>
        </div>
        <table class="t"><thead><tr>
          <th>Mes</th><th>Año</th><th class="r"># Ventas</th><th class="r">Total</th><th class="r">Efectivo</th><th class="r">Transferencia</th><th class="r">Descuentos</th><th class="r">Ticket Prom.</th>
        </tr></thead><tbody>
        ${meses.map(m => `<tr>
          <td><b>${capFirst(m.mes_nombre||'-')}</b></td>
          <td>${m.anio||''}</td>
          <td class="r">${m.num_ventas||0}</td>
          <td class="r"><b>$${fmt(m.total)}</b></td>
          <td class="r">$${fmt(m.efectivo)}</td>
          <td class="r">$${fmt(m.transferencia)}</td>
          <td class="r">${(m.descuentos_total||0)>0?'-$'+fmt(m.descuentos_total):'-'}</td>
          <td class="r">$${fmt(m.ticket_promedio)}</td>
        </tr>`).join('')}
        <tr class="tot">
          <td colspan="2"><b>TOTAL GENERAL</b></td>
          <td class="r"><b>${totalVentas2}</b></td>
          <td class="r"><b>$${fmt(totalGeneral2)}</b></td>
          <td class="r">$${fmt(meses.reduce((a,m)=>a+(m.efectivo||0),0))}</td>
          <td class="r">$${fmt(meses.reduce((a,m)=>a+(m.transferencia||0),0))}</td>
          <td class="r">-$${fmt(meses.reduce((a,m)=>a+(m.descuentos_total||0),0))}</td>
          <td class="r">$${fmt(totalGeneral2/(totalVentas2||1))}</td>
        </tr></tbody></table>
        <div class="page-footer"><span>Informe de Ventas — uso interno</span><span>${ahora}</span></div>
      </div>`;

      // DETALLE POR MES
      for (const mes of meses) {
        const mesKey = `${mes.anio}-${String(mes.mes_num).padStart(2,'0')}`;
        const ventasDelMes = (ventasPorMes[mesKey] || []).sort((a,b) => a._dt - b._dt);

        html += `<div class="page">
          <div class="page-header">
            <div class="titulo">${capFirst(mes.mes_nombre||'-')} ${mes.anio||''}</div>
            <div class="meta">
              Total: <b>$${fmt(mes.total)}</b> &nbsp;|&nbsp;
              Ventas: <b>${mes.num_ventas||0}</b> &nbsp;|&nbsp;
              Ticket prom.: <b>$${fmt(mes.ticket_promedio)}</b>
            </div>
          </div>`;

        if ((mes.top_productos||[]).length > 0) {
          html += `<div class="section-label">Productos más vendidos</div>
          <table class="top-tabla"><thead><tr>
            <th>#</th><th>Producto</th><th class="r">Unidades</th><th class="r">Total</th>
          </tr></thead><tbody>
          ${mes.top_productos.slice(0,6).map((p,j) => `<tr>
            <td>${j+1}</td>
            <td>${p.producto||'-'}</td>
            <td class="r">${p.cantidad}</td>
            <td class="r">$${fmt(p.total)}</td>
          </tr>`).join('')}
          </tbody></table>`;
        }

        html += `<div class="section-label">Detalle de ventas</div>`;

        if (!ventasDelMes.length) {
          html += `<p style="color:var(--text-muted);font-size:11px;padding:10px 0">Sin ventas registradas para este período.</p>`;
        } else {
          html += `<table class="vt"><thead><tr>
            <th># Vta</th><th>Fecha</th><th>Hora</th><th>Producto</th><th>Categoría</th>
            <th class="r">Cant.</th><th class="r">P. Unit.</th><th class="r">Subtotal</th><th>Pago</th><th>Cajero</th>
          </tr></thead><tbody>`;

          for (const v of ventasDelMes) {
            const saleId    = v.sale_id || v.id;
            const numGlobal = displayNumForVenta(v, saleNumMap);
            const key       = v.pc_id ? `${v.pc_id}_${saleId}` : String(saleId);
            const items     = itemsPorVenta[key] || [];
            const dt     = v._dt;
            const fecha  = dt.toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
            const hora   = dt.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Argentina/Buenos_Aires' });
            const esCash = v.payment_type === 'cash';
            const pago   = esCash ? 'Efectivo' : 'Transferencia';
            const cajero = v.cajero || v.username || '-';

            if (items.length > 0) {
              items.forEach((item, idx) => {
                html += `<tr class="${idx===0?'vr':'ir'}">
                  <td>${idx===0?`#${numGlobal}`:''}</td>
                  <td>${idx===0?fecha:''}</td>
                  <td>${idx===0?hora:''}</td>
                  <td>${item.producto||item.product_name||'-'}</td>
                  <td>${item.categoria||'-'}</td>
                  <td class="r">${item.cantidad||1}</td>
                  <td class="r">$${fmt(item.precio_unitario||item.unit_price)}</td>
                  <td class="r">$${fmt(item.subtotal)}</td>
                  <td>${idx===0?`<span class="${esCash?'ef':'tr2'}">${pago}</span>`:''}</td>
                  <td>${idx===0?cajero:''}</td>
                </tr>`;
              });
              html += `<tr class="sr">
                <td colspan="7" class="r">Subtotal venta #${numGlobal}</td>
                <td class="r">$${fmt(v.total_amount)}</td><td colspan="2"></td>
              </tr>`;
            } else {
              html += `<tr class="vr">
                <td>#${numGlobal}</td><td>${fecha}</td><td>${hora}</td>
                <td colspan="4" style="color:var(--text-muted);font-style:italic;font-weight:400">Sin detalle de productos</td>
                <td class="r">$${fmt(v.total_amount)}</td>
                <td><span class="${esCash?'ef':'tr2'}">${pago}</span></td><td>${cajero}</td>
              </tr>`;
            }
          }

          html += `<tr class="tmr">
            <td colspan="7" class="r">TOTAL ${(mes.mes_nombre||'').toUpperCase()} ${mes.anio||''}</td>
            <td class="r">$${fmt(mes.total)}</td><td colspan="2"></td>
          </tr></tbody></table>`;
        }

        html += `<div class="page-footer">
          <span>Informe de Ventas — ${capFirst(mes.mes_nombre||'')} ${mes.anio||''}</span>
          <span>${ahora}</span>
        </div></div>`;
      }

      html += `</body></html>`;

      const win = window.open('', '_blank');
      win.document.write(html);
      win.document.close();
      win.addEventListener('load', () => setTimeout(() => win.print(), 500));

    } catch(e) {
      alertDialog({ title: 'Error', message: 'No se pudo generar el PDF: ' + escHtml(e.message), type: 'error' });
      console.error(e);
    } finally {
      btn.disabled = false;
      btn.innerHTML = '<span class="material-icons" style="font-size:16px">picture_as_pdf</span> Exportar PDF';
    }
  });
}

// created_at se guarda con timezone AR (-03:00) → Firestore lo almacena como UTC correcto → no necesita compensación
// Maneja: Timestamp live (.toDate), Timestamp de localStorage ({ seconds, nanoseconds }), ISO string
function parseArDate(raw) {
  if (!raw) return new Date(NaN);
  if (typeof raw.toDate === 'function') return raw.toDate();
  if (typeof raw === 'object' && raw.seconds !== undefined)
    return new Date(raw.seconds * 1000 + Math.floor((raw.nanoseconds || 0) / 1e6));
  return new Date(raw);
}

function fmt(n) {
  return Number(n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function capFirst(str) {
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : str;
}
