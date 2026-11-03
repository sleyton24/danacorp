import React, { useEffect, useMemo, useState } from 'react';
import { Target, Pencil, X } from 'lucide-react';
import { ProjectConfig } from '../../types';
import { formatUF } from '../../utils/format';
import { calcularAvanceMeta, type EstadoMeta, type KpisGestion, type MetasProyecto as Metas } from '../../utils/gestionKpis';

/** Carga las metas del proyecto. Lo usa la pantalla para que la exportación las incluya. */
export function useMetasProyecto(projectId: string | null | undefined) {
  const [metas, setMetas] = useState<Metas>({ metaUf: null, fechaObjetivoVenta: null });
  const [cargando, setCargando] = useState(true);

  useEffect(() => {
    const token = localStorage.getItem('dw_token');
    setMetas({ metaUf: null, fechaObjetivoVenta: null });
    if (!token || !projectId) { setCargando(false); return; }
    let vigente = true;
    setCargando(true);
    fetch(`/api/projects/${projectId}/config`, { headers: { Authorization: `Bearer ${token}` } })
      .then(r => (r.ok ? r.json() : null))
      .then((d: ProjectConfig | null) => {
        if (!vigente) return;
        setMetas({ metaUf: d?.metaUf ?? null, fechaObjetivoVenta: d?.fechaObjetivoVenta ?? null });
      })
      .catch(() => { /* sin metas: la tarjeta lo muestra como "sin meta" */ })
      .finally(() => { if (vigente) setCargando(false); });
    return () => { vigente = false; };
  }, [projectId]);

  return { metas, setMetas, cargando };
}

interface MetasProyectoProps {
  projectId: string;
  kpis: KpisGestion;
  metas: Metas;
  cargando: boolean;
  onMetasGuardadas: (metas: Metas) => void;
  /** Proyecto terminado: las metas se ven pero no se editan (el backend respondería 409). */
  soloLectura?: boolean;
  showToast?: (message: string, type?: 'success' | 'error' | 'warning') => void;
}

const fmt1 = (n: number) => n.toLocaleString('es-CL', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmtFecha = (d: Date) => d.toLocaleDateString('es-CL', { month: 'short', year: 'numeric' });

const ESTADO: Record<EstadoMeta, { texto: string; clase: string }> = {
  'sin-meta': { texto: 'Sin meta de plazo', clase: 'bg-gray-100 text-gray-500' },
  cumplida: { texto: 'Meta cumplida', clase: 'bg-emerald-100 text-emerald-700' },
  adelantado: { texto: 'Adelantado', clase: 'bg-emerald-100 text-emerald-700' },
  'en-ritmo': { texto: 'En ritmo', clase: 'bg-blue-100 text-blue-700' },
  atrasado: { texto: 'Atrasado', clase: 'bg-red-100 text-red-700' },
  vencida: { texto: 'Plazo vencido', clase: 'bg-red-100 text-red-700' },
};

/** Metas del proyecto (meta UF + fecha objetivo) y el ritmo real contra el requerido. */
export const MetasProyecto: React.FC<MetasProyectoProps> = ({ projectId, kpis, metas, cargando, onMetasGuardadas, soloLectura, showToast }) => {
  const [editando, setEditando] = useState(false);
  const [borradorUf, setBorradorUf] = useState('');
  const [borradorFecha, setBorradorFecha] = useState('');
  const [guardando, setGuardando] = useState(false);

  const avance = useMemo(() => calcularAvanceMeta(kpis, metas, new Date()), [kpis, metas]);
  const c = kpis.comercial;
  const estado = ESTADO[avance.estado];

  const abrirEdicion = () => {
    setBorradorUf(metas.metaUf ? String(metas.metaUf) : '');
    setBorradorFecha(metas.fechaObjetivoVenta ?? '');
    setEditando(true);
  };

  const guardar = async () => {
    const uf = borradorUf.trim() === '' ? null : Number(borradorUf.replace(/\./g, '').replace(',', '.'));
    if (uf !== null && !(Number.isFinite(uf) && uf > 0)) { showToast?.('La meta UF debe ser un número mayor que 0', 'error'); return; }
    const body = { metaUf: uf, fechaObjetivoVenta: borradorFecha || null };
    setGuardando(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/metas`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('dw_token') ?? ''}` },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { showToast?.(data.error || 'No se pudieron guardar las metas', 'error'); return; }
      onMetasGuardadas(body);
      setEditando(false);
      showToast?.('Metas guardadas', 'success');
    } catch {
      showToast?.('No se pudieron guardar las metas', 'error');
    } finally {
      setGuardando(false);
    }
  };

  const sinNingunaMeta = metas.metaUf === null && metas.fechaObjetivoVenta === null;

  return (
    <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-sm">
      <div className="flex items-center justify-between gap-2 mb-3">
        <div className="flex items-center gap-2">
          <Target className="w-4 h-4 text-indigo-600" />
          <p className="text-[11px] font-bold uppercase tracking-wide text-gray-400">Metas del proyecto</p>
          {!cargando && !sinNingunaMeta && (
            <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${estado.clase}`}>{estado.texto}</span>
          )}
        </div>
        {!soloLectura && !editando && (
          <button onClick={abrirEdicion} className="text-xs text-indigo-600 hover:text-indigo-800 flex items-center gap-1 min-h-[32px]">
            <Pencil className="w-3.5 h-3.5" /> {sinNingunaMeta ? 'Definir metas' : 'Editar'}
          </button>
        )}
      </div>

      {editando ? (
        <div className="flex flex-col sm:flex-row sm:items-end gap-3">
          <label className="flex-1">
            <span className="text-[10px] font-bold text-gray-400 uppercase tracking-wide block mb-1">Meta de venta (UF)</span>
            <input inputMode="decimal" value={borradorUf} onChange={ev => setBorradorUf(ev.target.value)}
              placeholder={`p.ej. ${Math.round(c.ufTotalProyecto)}`}
              className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg outline-none focus:ring-2 focus:ring-blue-100" />
          </label>
          <label className="flex-1">
            <span className="text-[10px] font-bold text-gray-400 uppercase tracking-wide block mb-1">Fecha objetivo fin de venta</span>
            <input type="date" value={borradorFecha} onChange={ev => setBorradorFecha(ev.target.value)}
              className="w-full px-3 py-2 text-sm border border-gray-200 rounded-lg outline-none focus:ring-2 focus:ring-blue-100" />
          </label>
          <div className="flex gap-2">
            <button onClick={() => setEditando(false)} disabled={guardando}
              className="px-3 py-2 text-sm rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 flex items-center gap-1">
              <X className="w-4 h-4" /> Cancelar
            </button>
            <button onClick={guardar} disabled={guardando}
              className="px-4 py-2 text-sm rounded-lg bg-indigo-600 text-white font-medium hover:bg-indigo-700 disabled:opacity-50">
              {guardando ? 'Guardando…' : 'Guardar'}
            </button>
          </div>
        </div>
      ) : cargando ? (
        <p className="text-sm text-gray-400">Cargando metas…</p>
      ) : sinNingunaMeta ? (
        <p className="text-sm text-gray-500">
          Sin metas definidas. Con una meta de UF y una fecha objetivo se calcula el ritmo de venta requerido y si el proyecto va atrasado o adelantado.
        </p>
      ) : (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <p className="text-[11px] text-gray-400">Meta UF</p>
            <p className="text-lg font-bold font-mono tabular-nums">
              {avance.metaUf !== null ? `${fmt1(avance.pctMetaUf ?? 0)}%` : '—'}
            </p>
            <p className="text-[11px] text-gray-400">
              {avance.metaUf !== null ? `${formatUF(c.ufVendida)} de ${formatUF(avance.metaUf)} UF` : 'sin meta de UF'}
            </p>
          </div>
          <div>
            <p className="text-[11px] text-gray-400">Plazo</p>
            <p className="text-lg font-bold font-mono tabular-nums">
              {avance.mesesRestantes === null ? '—' : avance.mesesRestantes <= 0 ? 'vencido' : `${fmt1(avance.mesesRestantes)} meses`}
            </p>
            <p className="text-[11px] text-gray-400">
              {metas.fechaObjetivoVenta ? `objetivo ${new Date(`${metas.fechaObjetivoVenta}T00:00:00`).toLocaleDateString('es-CL')}` : 'sin fecha objetivo'}
            </p>
          </div>
          <div>
            <p className="text-[11px] text-gray-400">Ritmo requerido vs real</p>
            <p className="text-lg font-bold font-mono tabular-nums">
              {avance.velocidadRequerida === null ? '—' : `${fmt1(avance.velocidadRequerida)} u/mes`}
            </p>
            <p className="text-[11px] text-gray-400">
              real {fmt1(c.velocidadMensual)} u/mes · quedan {avance.unidadesRestantes} deptos
              {avance.ufRequeridaMes !== null && avance.ufRequeridaMes > 0 ? ` · ${formatUF(avance.ufRequeridaMes)} UF/mes` : ''}
            </p>
          </div>
          <div>
            <p className="text-[11px] text-gray-400">Fin proyectado al ritmo actual</p>
            <p className="text-lg font-bold font-mono tabular-nums">
              {avance.unidadesRestantes === 0 ? 'vendido' : avance.fechaProyectadaFin ? fmtFecha(avance.fechaProyectadaFin) : '—'}
            </p>
            <p className="text-[11px] text-gray-400">
              {avance.fechaProyectadaFin || avance.unidadesRestantes === 0 ? 'según velocidad de los últimos 6 meses' : 'sin ventas recientes para proyectar'}
            </p>
          </div>
        </div>
      )}
    </div>
  );
};
