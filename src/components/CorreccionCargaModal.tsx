import React, { useMemo, useState } from 'react';
import { RealEstateUnit } from '../types';
import { AlertTriangle, Lock, X } from 'lucide-react';
import { AssetTagInput } from './AssetTagInput';

/**
 * Corrección de una unidad mal cargada en la carga de modelos (solo Admin): datos de
 * programa y, en departamentos, bodegas/estacionamientos vinculados. Guarda por
 * PATCH /api/units/:id/carga, que valida, exige motivo y deja el antes → después en la
 * bitácora. Las reglas viven en correccionCarga.ts (servidor).
 */

/** Parche de unidad que devuelve el servidor (id + campos que cambiaron). */
export type ParcheUnidad = Partial<RealEstateUnit> & { id: string };

interface Props {
  unit: RealEstateUnit;
  allUnits: RealEstateUnit[];
  onClose: () => void;
  onCorregido: (parches: ParcheUnidad[]) => void;
  showToast?: (message: string, type?: 'success' | 'error' | 'warning') => void;
}

const CAMPOS: Array<{ key: 'superficie' | 'terraza' | 'piso' | 'orientacion' | 'dormitorios' | 'banos'; label: string; numerico: boolean }> = [
  { key: 'superficie', label: 'Superficie (m²)', numerico: true },
  { key: 'terraza', label: 'Terraza (m²)', numerico: true },
  { key: 'piso', label: 'Piso', numerico: true },
  { key: 'orientacion', label: 'Orientación', numerico: false },
  { key: 'dormitorios', label: 'Dormitorios', numerico: true },
  { key: 'banos', label: 'Baños', numerico: true },
];

const ESTADOS_VENDIDOS = ['Reservado', 'Promesado', 'Escriturado'];
const ESTADOS_VINCULOS_BLOQUEADOS = ['Promesado', 'Escriturado'];

export const CorreccionCargaModal: React.FC<Props> = ({ unit, allUnits, onClose, onCorregido, showToast }) => {
  const [programa, setPrograma] = useState<Record<string, string>>(() =>
    Object.fromEntries(CAMPOS.map(c => [c.key, unit[c.key] == null ? '' : String(unit[c.key])])));
  const [estacionamientos, setEstacionamientos] = useState<string[]>(unit.estacionamientos ?? []);
  const [bodegas, setBodegas] = useState<string[]>(unit.bodegas ?? []);
  const [motivo, setMotivo] = useState('');
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const esDepto = unit.type === 'Departamento';
  const vinculosBloqueados = ESTADOS_VINCULOS_BLOQUEADOS.includes(unit.estado);

  // El selector descarta lo que ya está vinculado según allUnits: este depto tiene que
  // figurar con los vínculos en edición, o algo recién quitado no se podría re-agregar.
  const unidadesConEdicion = useMemo(
    () => allUnits.map(u => u.id === unit.id ? { ...u, bodegas, estacionamientos } : u),
    [allUnits, unit.id, bodegas, estacionamientos],
  );

  const guardar = async () => {
    if (!motivo.trim()) { setError('Indica el motivo de la corrección.'); return; }
    setGuardando(true);
    setError(null);
    try {
      const tok = localStorage.getItem('dw_token');
      const res = await fetch(`/api/units/${unit.id}/carga`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
        body: JSON.stringify({
          programa,
          ...(esDepto && !vinculosBloqueados ? { bodegas, estacionamientos } : {}),
          motivo: motivo.trim(),
        }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; cambios?: unknown[]; unidades?: ParcheUnidad[] };
      if (!res.ok) { setError(data.error || 'No se pudo guardar la corrección.'); return; }
      if (!data.cambios?.length) { showToast?.('No hay cambios que guardar', 'warning'); onClose(); return; }
      onCorregido(data.unidades ?? []);
      showToast?.(`Corrección guardada (${data.cambios.length} campo(s))`);
      onClose();
    } catch {
      setError('No se pudo conectar con el servidor. La corrección NO se guardó.');
    } finally {
      setGuardando(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col">
        <div className="p-6 border-b border-gray-100 flex items-start justify-between gap-4">
          <div>
            <h3 className="text-lg font-bold text-gray-900">Corregir datos de carga</h3>
            <p className="text-sm text-gray-500">{unit.type} {unit.numero} — solo para errores de la carga de modelos.</p>
          </div>
          <button onClick={onClose} className="p-1 text-gray-400 hover:text-gray-600 rounded"><X className="w-5 h-5" /></button>
        </div>

        <div className="p-6 space-y-6 overflow-y-auto">
          {ESTADOS_VENDIDOS.includes(unit.estado) && (
            <div className="flex gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>Unidad {unit.estado}: los documentos ya emitidos (cotizaciones, promesa) conservan los datos anteriores.</span>
            </div>
          )}

          <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
            {CAMPOS.map(c => (
              <label key={c.key} className="block">
                <span className="block text-[10px] font-black text-gray-400 uppercase tracking-widest mb-1">{c.label}</span>
                <input
                  type="text"
                  inputMode={c.numerico ? 'decimal' : 'text'}
                  value={programa[c.key]}
                  onChange={e => setPrograma(p => ({ ...p, [c.key]: e.target.value }))}
                  className="w-full border border-gray-200 rounded-xl px-3 py-2 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-100"
                />
              </label>
            ))}
          </div>

          {esDepto && (
            vinculosBloqueados ? (
              <div className="flex gap-2 p-3 rounded-xl bg-gray-50 border border-gray-200 text-gray-600 text-xs">
                <Lock className="w-4 h-4 shrink-0" />
                <span>Departamento {unit.estado}: sus estacionamientos y bodegas no se pueden modificar.</span>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <AssetTagInput label="Estacionamientos" type="Estacionamiento" allUnits={unidadesConEdicion} selectedUnits={estacionamientos} onChange={setEstacionamientos} />
                <AssetTagInput label="Bodegas" type="Bodega" allUnits={unidadesConEdicion} selectedUnits={bodegas} onChange={setBodegas} />
              </div>
            )
          )}

          <label className="block">
            <span className="block text-[10px] font-black text-gray-400 uppercase tracking-widest mb-1">Motivo (obligatorio)</span>
            <textarea
              value={motivo}
              onChange={e => setMotivo(e.target.value)}
              rows={2}
              placeholder="Ej: superficie mal digitada en el Excel de carga"
              className="w-full border border-gray-200 rounded-xl px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-blue-100"
            />
          </label>

          {error && <p className="text-sm text-red-600 font-bold">{error}</p>}
        </div>

        <div className="p-6 border-t border-gray-100 flex flex-col sm:flex-row gap-2 sm:justify-end">
          <button onClick={onClose} className="py-2.5 px-5 border border-gray-200 text-gray-500 rounded-xl font-bold text-sm hover:bg-gray-50 transition-colors">
            Cancelar
          </button>
          <button
            onClick={() => void guardar()}
            disabled={guardando}
            className="py-2.5 px-5 bg-blue-600 text-white rounded-xl font-bold text-sm hover:bg-blue-700 transition-colors disabled:opacity-50"
          >
            {guardando ? 'Guardando…' : 'Guardar corrección'}
          </button>
        </div>
      </div>
    </div>
  );
};
