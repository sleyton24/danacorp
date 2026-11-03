import { formatUF } from './format';
import { cargarXlsx, descargarXlsx } from './xlsxDescarga';
import type { AvanceMeta, KpisGestion, ProcesoVenta, MetasProyecto } from './gestionKpis';

/**
 * Exportación de la pantalla Gestión del Proyecto. `filasReporte` es pura (testeable);
 * Excel y PDF cargan su librería recién al exportar (import dinámico) para no sumar
 * xlsx/jspdf a la carga inicial de la app.
 */

export interface FilaReporte { seccion: string; indicador: string; valor: string }

const n1 = (n: number) => n.toLocaleString('es-CL', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const pct = (n: number | null) => (n === null ? '—' : `${n1(n)}%`);
const dias = (n: number | null) => (n === null ? '—' : `${n} días`);

const ESTADO_META: Record<AvanceMeta['estado'], string> = {
  'sin-meta': 'Sin meta de plazo', cumplida: 'Meta cumplida', adelantado: 'Adelantado',
  'en-ritmo': 'En ritmo', atrasado: 'Atrasado', vencida: 'Plazo vencido',
};

export function filasReporte(k: KpisGestion, p: ProcesoVenta, metas: MetasProyecto, avance: AvanceMeta): FilaReporte[] {
  const { comercial: c, cobranza: cb, escrituracion: e } = k;
  const f: FilaReporte[] = [];
  const add = (seccion: string, indicador: string, valor: string) => f.push({ seccion, indicador, valor });

  add('Avance comercial', 'Unidades vendidas', `${c.vendidas} de ${c.totalDeptos} (${pct(c.pctVendido)})`);
  add('Avance comercial', 'Reservadas / disponibles', `${c.reservadas} / ${c.disponibles}`);
  add('Avance comercial', 'UF vendida', `${formatUF(c.ufVendida)} de ${formatUF(c.ufTotalProyecto)} (${pct(c.pctUfVendida)})`);
  add('Avance comercial', 'Velocidad de venta (prom. 6 meses)', `${n1(c.velocidadMensual)} u/mes · ${formatUF(c.velocidadUfMensual)} UF/mes`);
  add('Avance comercial', 'UF/m² vendido / stock', `${formatUF(c.ufM2Vendido)} / ${formatUF(c.ufM2Stock)}`);
  add('Avance comercial', 'Meses para agotar stock', c.mesesParaAgotar === null ? '—' : n1(c.mesesParaAgotar));

  add('Metas', 'Meta UF', metas.metaUf === null ? '—' : `${formatUF(metas.metaUf)} (${pct(avance.pctMetaUf)} logrado)`);
  add('Metas', 'Fecha objetivo fin de venta', metas.fechaObjetivoVenta ?? '—');
  add('Metas', 'Estado', ESTADO_META[avance.estado]);
  add('Metas', 'Ritmo requerido', avance.velocidadRequerida === null ? '—' : `${n1(avance.velocidadRequerida)} u/mes`);

  add('Ingresos y cobranza', 'UF recaudadas', `${formatUF(cb.recaudado)} (${pct(cb.pctRecaudado)} de lo colocado)`);
  add('Ingresos y cobranza', 'UF por recaudar (planes de pago)', formatUF(cb.porRecaudarPlan));
  add('Ingresos y cobranza', 'UF vencida', `${formatUF(cb.vencido)} · ${cb.unidadesConVencido} unidades`);
  add('Ingresos y cobranza', 'Saldo fuera de plan', formatUF(cb.saldoSinPlan));

  add('Escrituración', 'UF escriturada', `${formatUF(e.ufEscriturada)} · ${e.escrituradas} deptos`);
  add('Escrituración', 'UF por escriturar', `${formatUF(e.ufPorEscriturar)} · ${e.porEscriturar} promesas`);
  add('Escrituración', 'Promesas con crédito aprobado', `${e.conCreditoAprobado} / ${e.porEscriturar}`);

  add('Proceso de venta', 'Reserva → promesa', dias(p.reservaAPromesaDias));
  add('Proceso de venta', 'Promesa → escritura', dias(p.promesaAEscrituraDias));
  add('Proceso de venta', 'Reservas vencidas', `${p.reservasVencidas} de ${p.reservasVigentes}`);
  add('Proceso de venta', 'Tasa de desistimiento', `${pct(p.tasaDesistimiento)} (${p.desistidos} desistidos, ${p.cerrados} cerrados)`);
  add('Proceso de venta', 'Descuento promedio sobre lista', `${pct(p.descuentoPromedioPct)} · ${formatUF(p.ufCedida)} UF cedidas`);
  return f;
}

const nombreArchivo = (proyecto: string, ext: string) =>
  `Gestion_${proyecto.replace(/[^\w-]+/g, '_')}_${new Date().toISOString().slice(0, 10)}.${ext}`;

export async function exportarExcel(proyecto: string, filas: FilaReporte[], k: KpisGestion) {
  const XLSX = await cargarXlsx();
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(
    filas.map(r => ({ Sección: r.seccion, Indicador: r.indicador, Valor: r.valor })),
  ), 'KPIs');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(
    k.comercial.serie.map(p => ({ Mes: p.mes, Promesas: p.ventas, 'UF prometida': Math.round(p.ufVentas * 100) / 100, Escrituras: p.escrituras })),
  ), 'Serie mensual');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(
    k.morosas.map(m => ({ Unidad: m.unit.numero, Tipo: m.unit.type, Estado: m.unit.estado, 'Cuotas vencidas': m.cuotas, 'UF vencida': Math.round(m.vencido * 100) / 100 })),
  ), 'Cobranza vencida');
  descargarXlsx(XLSX, wb, nombreArchivo(proyecto, 'xlsx'));
}

export async function exportarPdf(proyecto: string, filas: FilaReporte[], k: KpisGestion) {
  const [{ default: jsPDF }, { default: autoTable }] = await Promise.all([import('jspdf'), import('jspdf-autotable')]);
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  doc.setFontSize(14);
  doc.text(`Gestión del Proyecto · ${proyecto}`, 15, 18);
  doc.setFontSize(9);
  doc.setTextColor(120);
  doc.text(`Generado el ${new Date().toLocaleDateString('es-CL')}`, 15, 24);
  doc.setTextColor(0);

  const th = { fillColor: [67, 56, 202] as [number, number, number], fontSize: 8, fontStyle: 'bold' as const };
  autoTable(doc, {
    startY: 30, head: [['Sección', 'Indicador', 'Valor']],
    body: filas.map(r => [r.seccion, r.indicador, r.valor]),
    styles: { fontSize: 8, cellPadding: 1.8 }, headStyles: th, margin: { left: 15, right: 15 },
  });
  if (k.morosas.length > 0) {
    const y = (doc as unknown as { lastAutoTable: { finalY: number } }).lastAutoTable.finalY + 8;
    autoTable(doc, {
      startY: y, head: [['Unidad', 'Estado', 'Cuotas vencidas', 'UF vencida']],
      body: k.morosas.map(m => [`${m.unit.type === 'Departamento' ? '' : m.unit.type + ' '}${m.unit.numero}`, m.unit.estado, String(m.cuotas), formatUF(m.vencido)]),
      styles: { fontSize: 8, cellPadding: 1.8 }, headStyles: th, margin: { left: 15, right: 15 },
    });
  }
  doc.save(nombreArchivo(proyecto, 'pdf'));
}
