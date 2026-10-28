import React, { useMemo, useState } from 'react';
import { RealEstateUnit } from '../../types';
import { formatUF } from '../../utils/format';
import type { Periodo } from '../../utils/analytics';
import { ventanaPeriodo, ventanaComparacion, delta, type Comparacion } from '../../utils/analiticaFiltros';
import { calcularFlujoPeriodo } from '../../utils/gestionKpis';
import { TarjetaKpi } from '../analitica/TarjetaKpi';

type PeriodoAcotado = Exclude<Periodo, 'all'>;

const ETIQUETA: Record<PeriodoAcotado, string> = { month: 'este mes', quarter: 'este trimestre', year: 'este año' };

/**
 * Qué pasó en el período (flujo, no acumulado): promesas, escrituras y recaudación, con
 * comparación opcional contra el período anterior o el mismo período del año anterior.
 * Reusa las ventanas de Resumen (analiticaFiltros) para que "este trimestre" signifique lo
 * mismo en las dos pantallas.
 */
export const FlujoPeriodo: React.FC<{ units: RealEstateUnit[] }> = ({ units }) => {
  const [periodo, setPeriodo] = useState<PeriodoAcotado>('month');
  const [comparacion, setComparacion] = useState<Comparacion>('prev');

  const { actual, previo } = useMemo(() => {
    const ahora = new Date();
    const v = ventanaPeriodo(periodo, 0, ahora)!;
    const vp = ventanaComparacion(periodo, comparacion, ahora);
    return { actual: calcularFlujoPeriodo(units, v), previo: vp ? calcularFlujoPeriodo(units, vp) : null };
  }, [units, periodo, comparacion]);

  const d = (k: keyof typeof actual) => (previo ? delta(actual[k], previo[k]) : null);
  const vs = comparacion === 'prev' ? 'vs período anterior' : comparacion === 'yoy' ? 'vs año anterior' : '';

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <label>
          <span className="text-[10px] font-bold text-gray-400 uppercase tracking-wide block mb-1">Período</span>
          <select value={periodo} onChange={ev => setPeriodo(ev.target.value as PeriodoAcotado)}
            className="px-3 py-2 text-sm border border-gray-200 rounded-lg outline-none focus:ring-2 focus:ring-blue-100 bg-white">
            <option value="month">Este mes</option>
            <option value="quarter">Este trimestre</option>
            <option value="year">Este año</option>
          </select>
        </label>
        <label>
          <span className="text-[10px] font-bold text-gray-400 uppercase tracking-wide block mb-1">Comparar contra</span>
          <select value={comparacion} onChange={ev => setComparacion(ev.target.value as Comparacion)}
            className="px-3 py-2 text-sm border border-gray-200 rounded-lg outline-none focus:ring-2 focus:ring-blue-100 bg-white">
            <option value="prev">Período anterior</option>
            <option value="yoy">Mismo período, año anterior</option>
            <option value="none">Sin comparación</option>
          </select>
        </label>
        <p className="text-[11px] text-gray-400 pb-2">{ETIQUETA[periodo]} · flujo, no acumulado</p>
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <TarjetaKpi label="Promesas" valor={String(actual.promesas)} delta={d('promesas')}
          sub={previo ? `${previo.promesas} ${vs}` : 'departamentos'} />
        <TarjetaKpi label="UF prometida" valor={formatUF(actual.ufPromesas)} delta={d('ufPromesas')}
          sub={previo ? `${formatUF(previo.ufPromesas)} ${vs}` : 'precio de venta'} />
        <TarjetaKpi label="Escrituras" valor={String(actual.escrituras)} delta={d('escrituras')}
          sub={previo ? `${previo.escrituras} ${vs}` : `${formatUF(actual.ufEscrituras)} UF`} />
        <TarjetaKpi label="UF recaudada" valor={formatUF(actual.recaudado)} delta={d('recaudado')}
          sub={previo ? `${formatUF(previo.recaudado)} ${vs}` : 'cuotas pagadas en el período'} />
      </div>
    </div>
  );
};
