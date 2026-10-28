import React, { useMemo } from 'react';
import { TrendingUp, Wallet, FileSignature, AlertTriangle, CalendarRange } from 'lucide-react';
import { RealEstateUnit } from '../types';
import { formatUF } from '../utils/format';
import { calcularKpisGestion } from '../utils/gestionKpis';
import { TarjetaKpi } from './analitica/TarjetaKpi';
import { MetasProyecto } from './gestion/MetasProyecto';
import { FlujoPeriodo } from './gestion/FlujoPeriodo';

interface ProjectManagementViewProps {
  units: RealEstateUnit[];
  projectId?: string | null;
  projectName?: string;
  /** Proyecto terminado: metas en solo lectura. */
  terminado?: boolean;
  onSelectUnit?: (unit: RealEstateUnit) => void;
  showToast?: (message: string, type?: 'success' | 'error' | 'warning') => void;
}

const fmt = formatUF;
// Conteos/mes y porcentajes: 1 decimal. Los montos en UF usan formatUF (2 dec).
const fmt1 = (n: number) => n.toLocaleString('es-CL', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const etiquetaMes = (yyyymm: string) => {
  const [y, m] = yyyymm.split('-');
  return `${MESES[Number(m) - 1]} ${y.slice(2)}`;
};

const Seccion: React.FC<{ titulo: string; icono: React.ElementType; children: React.ReactNode }> = ({ titulo, icono: Icono, children }) => (
  <section className="space-y-3">
    <h3 className="text-sm font-bold text-gray-700 flex items-center gap-2"><Icono className="w-4 h-4 text-indigo-600" />{titulo}</h3>
    {children}
  </section>
);

/** Barra de avance con meta implícita del 100%. */
const Avance: React.FC<{ label: string; pct: number; detalle: string; color: string }> = ({ label, pct, detalle, color }) => (
  <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-sm">
    <div className="flex justify-between items-baseline">
      <p className="text-[11px] font-bold uppercase tracking-wide text-gray-400">{label}</p>
      <span className="text-sm font-bold font-mono tabular-nums">{fmt1(pct)}%</span>
    </div>
    <div className="h-2 bg-gray-100 rounded-full mt-2 overflow-hidden">
      <div className="h-full rounded-full" style={{ width: `${Math.min(100, pct)}%`, backgroundColor: color }} />
    </div>
    <p className="text-[11px] text-gray-400 mt-1">{detalle}</p>
  </div>
);

/**
 * Gestión del Proyecto (solo Admin): tablero ejecutivo del proyecto actual con los KPIs
 * de negocio — avance comercial, ingresos/cobranza y escrituración. Todo es acumulado
 * salvo la velocidad de venta (promedio de los últimos 6 meses) y la serie mensual.
 */
export const ProjectManagementView: React.FC<ProjectManagementViewProps> = ({ units, projectId, projectName, terminado, onSelectUnit, showToast }) => {
  const k = useMemo(() => calcularKpisGestion(units, new Date()), [units]);
  const { comercial: c, cobranza: cb, escrituracion: e } = k;
  const maxSerie = Math.max(1, ...c.serie.map(p => Math.max(p.ventas, p.escrituras)));

  return (
    <div className="space-y-6 animate-fade-in pb-10">
      <div>
        <h2 className="text-2xl font-bold text-gray-800">Gestión del Proyecto{projectName ? ` · ${projectName}` : ''}</h2>
        <p className="text-gray-500 text-sm mt-1">KPIs de negocio: avance comercial, ingresos y cobranza, y escrituración.</p>
      </div>

      {/* Titulares */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Avance label="Unidades vendidas" pct={c.pctVendido} color="#4338ca"
          detalle={`${c.vendidas} de ${c.totalDeptos} deptos · ${c.reservadas} reservados · ${c.disponibles} disponibles`} />
        <Avance label="UF vendida" pct={c.pctUfVendida} color="#6366f1"
          detalle={`${fmt(c.ufVendida)} de ${fmt(c.ufTotalProyecto)} UF del proyecto`} />
        <Avance label="Escriturado" pct={e.pctEscriturado} color="#059669"
          detalle={`${e.escrituradas} escrituras · ${e.porEscriturar} promesas por escriturar`} />
      </div>

      {projectId && <MetasProyecto key={projectId} projectId={projectId} kpis={k} soloLectura={terminado} showToast={showToast} />}

      <Seccion titulo="En el período" icono={CalendarRange}>
        <FlujoPeriodo units={units} />
      </Seccion>

      <Seccion titulo="Avance comercial" icono={TrendingUp}>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <TarjetaKpi label="Velocidad de venta" valor={`${fmt1(c.velocidadMensual)} u/mes`} sub="promedio últimos 6 meses (promesas)" />
          <TarjetaKpi label="UF vendida / mes" valor={fmt(c.velocidadUfMensual)} sub="promedio últimos 6 meses" />
          <TarjetaKpi label="UF/m² vendido" valor={fmt(c.ufM2Vendido)} sub={`stock ${fmt(c.ufM2Stock)} UF/m²`} />
          <TarjetaKpi label="Meses para agotar stock"
            valor={c.mesesParaAgotar === null ? '—' : fmt1(c.mesesParaAgotar)}
            sub={c.mesesParaAgotar === null ? 'sin ventas en los últimos 6 meses' : `${c.disponibles} disponibles al ritmo actual`} />
        </div>

        <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-sm">
          <div className="flex items-baseline justify-between mb-3">
            <p className="text-[11px] font-bold uppercase tracking-wide text-gray-400">Ventas y escrituras por mes</p>
            <div className="flex gap-4 text-[11px] text-gray-500">
              <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-sm bg-indigo-500 inline-block" />Promesas</span>
              <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-sm bg-emerald-500 inline-block" />Escrituras</span>
            </div>
          </div>
          {c.serie.every(p => p.ventas === 0 && p.escrituras === 0) && (
            <p className="text-[11px] text-gray-400 mb-2">Sin promesas ni escrituras con fecha en los últimos 12 meses.</p>
          )}
          <div className="flex items-end gap-1 sm:gap-2 h-40">
            {c.serie.map((p, i) => (
              <div key={p.mes} className="flex-1 flex flex-col items-center justify-end h-full min-w-0"
                title={`${etiquetaMes(p.mes)}: ${p.ventas} promesas (${fmt(p.ufVentas)} UF) · ${p.escrituras} escrituras`}>
                <div className="flex items-end gap-0.5 w-full justify-center h-full">
                  <div className="w-1/3 bg-indigo-500 rounded-t" style={{ height: `${(p.ventas / maxSerie) * 100}%` }} />
                  <div className="w-1/3 bg-emerald-500 rounded-t" style={{ height: `${(p.escrituras / maxSerie) * 100}%` }} />
                </div>
                {/* En móvil 12 etiquetas no caben: se muestra un mes por medio, terminando en el actual. */}
                <span className={`text-[10px] text-gray-400 mt-1 whitespace-nowrap ${(c.serie.length - 1 - i) % 2 ? 'invisible sm:visible' : ''}`}>{etiquetaMes(p.mes)}</span>
              </div>
            ))}
          </div>
        </div>
      </Seccion>

      <Seccion titulo="Ingresos y cobranza" icono={Wallet}>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <TarjetaKpi label="UF recaudadas" valor={fmt(cb.recaudado)} sub={`${fmt1(cb.pctRecaudado)}% de la UF colocada`} />
          <TarjetaKpi label="UF por recaudar" valor={fmt(cb.porRecaudarPlan)} sub="cuotas pendientes en planes de pago" />
          <TarjetaKpi label="UF vencida" valor={fmt(cb.vencido)} sub={`${cb.unidadesConVencido} unidades con cuotas vencidas`} />
          <TarjetaKpi label="Saldo fuera de plan" valor={fmt(cb.saldoSinPlan)} sub="UF colocada sin cuotas (crédito / escritura)" />
        </div>

        {k.morosas.length > 0 && (
          <div className="bg-white border border-gray-200 rounded-2xl shadow-sm overflow-hidden">
            <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-500" />
              <h4 className="text-xs font-bold text-gray-700">Cobranza vencida por unidad</h4>
            </div>
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-[11px] uppercase text-gray-400">
                <tr>
                  <th className="px-4 py-2 text-left font-semibold">Unidad</th>
                  <th className="px-4 py-2 text-left font-semibold">Estado</th>
                  <th className="px-4 py-2 text-right font-semibold">Cuotas</th>
                  <th className="px-4 py-2 text-right font-semibold">UF vencida</th>
                </tr>
              </thead>
              <tbody>
                {k.morosas.slice(0, 15).map(m => (
                  <tr key={m.unit.id} onClick={() => onSelectUnit?.(m.unit)}
                    className={`border-t border-gray-100 ${onSelectUnit ? 'cursor-pointer hover:bg-gray-50' : ''}`}>
                    <td className="px-4 py-2 font-mono">{m.unit.type === 'Departamento' ? '' : `${m.unit.type} `}{m.unit.numero}</td>
                    <td className="px-4 py-2 text-gray-600">{m.unit.estado}</td>
                    <td className="px-4 py-2 text-right font-mono">{m.cuotas}</td>
                    <td className="px-4 py-2 text-right font-mono text-red-600">{fmt(m.vencido)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Seccion>

      <Seccion titulo="Escrituración" icono={FileSignature}>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <TarjetaKpi label="UF escriturada" valor={fmt(e.ufEscriturada)} sub={`${e.escrituradas} deptos escriturados`} />
          <TarjetaKpi label="UF por escriturar" valor={fmt(e.ufPorEscriturar)} sub={`${e.porEscriturar} promesas vigentes`} />
          <TarjetaKpi label="Crédito aprobado" valor={`${e.conCreditoAprobado} / ${e.porEscriturar}`} sub="promesas listas para escriturar" />
          <TarjetaKpi label="Plazo promesa → escritura"
            valor={e.plazoPromedioDias === null ? '—' : `${e.plazoPromedioDias} días`} sub="promedio de lo escriturado" />
        </div>
      </Seccion>
    </div>
  );
};
