import React, { useEffect, useState } from 'react';
import { Project } from '../types';
import { AlertTriangle, FileSpreadsheet, Loader2, Lock, X } from 'lucide-react';
import * as XLSX from 'xlsx';
import { parsearPlantillaModelos } from '../utils/cargaModelos';

/**
 * Reimportación de la carga de modelos sobre un proyecto existente (solo Admin), para
 * corregir una carga que vino mal entera. Solo se habilita con el proyecto 100% limpio:
 * sin clientes, ventas, cotizaciones ni solicitudes — el servidor lo vuelve a verificar.
 *
 * Flujo: Excel (misma plantilla que la creación) → vista previa de diferencias calculada
 * por el servidor → motivo → aplicar todo o nada. No crea ni borra unidades.
 */

interface Props {
  project: Project;
  onClose: () => void;
  onAplicado: () => Promise<void> | void;
  showToast?: (message: string, type?: 'success' | 'error' | 'warning') => void;
}

interface Plan {
  cambios: Array<{ unitId: string; type: string; numero: string; cambios: Array<{ campo: string; antes: unknown; despues: unknown }> }>;
  errores: string[];
  noIncluidas: number;
  liberadas: string[];
}

const ETIQUETAS: Record<string, string> = {
  precioLista: 'Precio lista (UF)', superficie: 'Superficie', terraza: 'Terraza', piso: 'Piso',
  orientacion: 'Orientación', dormitorios: 'Dormitorios', banos: 'Baños',
  bodegas: 'Bodegas', estacionamientos: 'Estacionamientos',
};

const mostrar = (v: unknown) =>
  v == null || v === '' ? '—' : Array.isArray(v) ? (v.length ? v.join(', ') : '—') : String(v);

export const ReimportacionModal: React.FC<Props> = ({ project, onClose, onAplicado, showToast }) => {
  const [motivosBloqueo, setMotivosBloqueo] = useState<string[] | null>(null);
  const [archivo, setArchivo] = useState<string | null>(null);
  const [filas, setFilas] = useState<unknown[] | null>(null);
  const [erroresExcel, setErroresExcel] = useState<string[]>([]);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [motivo, setMotivo] = useState('');
  const [ocupado, setOcupado] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const headers = () => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('dw_token') || ''}` });

  useEffect(() => {
    fetch(`/api/projects/${project.id}/reimportacion`, { headers: headers() })
      .then(r => r.json())
      .then((d: { habilitada?: boolean; motivos?: string[] }) => setMotivosBloqueo(d.habilitada ? [] : (d.motivos ?? ['No se pudo verificar el proyecto.'])))
      .catch(() => setMotivosBloqueo(['No se pudo conectar con el servidor.']));
  }, [project.id]);

  const enviar = async (aplicar: boolean, filasEnvio: unknown[]) => {
    const res = await fetch(`/api/projects/${project.id}/reimportar-unidades`, {
      method: 'POST', headers: headers(),
      body: JSON.stringify({ filas: filasEnvio, aplicar, motivo: motivo.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, data: data as Plan & { error?: string; aplicados?: number } };
  };

  const leerArchivo = (file: File) => {
    setArchivo(file.name);
    setPlan(null); setError(null); setErroresExcel([]); setFilas(null);
    const reader = new FileReader();
    reader.onload = async (e) => {
      try {
        const wb = XLSX.read(new Uint8Array(e.target?.result as ArrayBuffer), { type: 'array' });
        const json = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
        const { units, errors } = parsearPlantillaModelos(json as any[]);
        if (errors.length > 0) {
          // +2: fila 1 son los encabezados y sheet_to_json indexa desde 0.
          setErroresExcel(errors.map(er => `Fila ${er.row + 2} · ${er.col}: ${er.message}`));
          return;
        }
        const nuevas = units.map(u => ({
          type: u.type, numero: u.numero, precioLista: u.precioLista,
          superficie: u.superficie, terraza: u.terraza, piso: u.piso, orientacion: u.orientacion,
          dormitorios: u.dormitorios, banos: u.banos,
          bodegas: u.bodegas, estacionamientos: u.estacionamientos,
        }));
        setFilas(nuevas);
        setOcupado(true);
        const { ok, data } = await enviar(false, nuevas);
        if (!ok) setError(data.error || 'No se pudo calcular la vista previa.');
        else setPlan(data);
      } catch {
        setError('No se pudo leer el Excel (¿está dañado o protegido con contraseña?).');
      } finally {
        setOcupado(false);
      }
    };
    reader.readAsArrayBuffer(file);
  };

  const aplicar = async () => {
    if (!filas || !plan) return;
    if (!motivo.trim()) { setError('Indica el motivo de la corrección.'); return; }
    setOcupado(true); setError(null);
    try {
      const { ok, data } = await enviar(true, filas);
      if (!ok) { setError(data.error || 'No se aplicó ningún cambio.'); if (data.errores) setPlan(data); return; }
      await onAplicado();
      showToast?.(`Reimportación aplicada: ${data.aplicados ?? 0} unidad(es) corregidas`);
      onClose();
    } catch {
      setError('No se pudo conectar con el servidor. No se aplicó ningún cambio.');
    } finally {
      setOcupado(false);
    }
  };

  const totalCampos = plan?.cambios.reduce((n, c) => n + c.cambios.length, 0) ?? 0;

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col">
        <div className="p-6 border-b border-gray-100 dark:border-gray-700 flex items-start justify-between gap-4">
          <div>
            <h3 className="font-bold text-lg text-gray-900 dark:text-white">Reimportar unidades desde Excel</h3>
            <p className="text-sm text-gray-500">{project.nombre} — misma plantilla que la carga de modelos. No crea ni borra unidades.</p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600"><X className="w-5 h-5" /></button>
        </div>

        <div className="p-6 space-y-5 overflow-y-auto">
          {motivosBloqueo === null && (
            <div className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="w-4 h-4 animate-spin" /> Verificando el proyecto…</div>
          )}

          {motivosBloqueo && motivosBloqueo.length > 0 && (
            <div className="flex gap-3 p-4 rounded-xl bg-gray-50 border border-gray-200 text-sm text-gray-700">
              <Lock className="w-5 h-5 shrink-0 text-gray-500" />
              <div>
                <p className="font-bold mb-1">La reimportación solo se permite con el proyecto 100% limpio.</p>
                <ul className="list-disc pl-5 space-y-0.5">{motivosBloqueo.map(m => <li key={m}>{m}</li>)}</ul>
                <p className="mt-2 text-xs text-gray-500">Corrige unidad por unidad desde su ficha (botón "Corregir datos de carga").</p>
              </div>
            </div>
          )}

          {motivosBloqueo && motivosBloqueo.length === 0 && (
            <>
              <label className="flex items-center gap-3 p-4 border-2 border-dashed border-gray-200 rounded-xl cursor-pointer hover:border-blue-300 hover:bg-blue-50/30">
                <FileSpreadsheet className="w-6 h-6 text-blue-500" />
                <span className="text-sm font-medium text-gray-700 dark:text-gray-200">{archivo ?? 'Seleccionar Excel (.xlsx)'}</span>
                <input type="file" accept=".xlsx,.xls" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) leerArchivo(f); e.target.value = ''; }} />
              </label>

              {ocupado && !plan && <div className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="w-4 h-4 animate-spin" /> Comparando con el proyecto…</div>}

              {erroresExcel.length > 0 && (
                <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700">
                  <p className="font-bold mb-1">El Excel tiene errores de formato:</p>
                  <ul className="list-disc pl-5 space-y-0.5 max-h-40 overflow-y-auto">{erroresExcel.map((m, i) => <li key={i}>{m}</li>)}</ul>
                </div>
              )}

              {plan && plan.errores.length > 0 && (
                <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700">
                  <p className="font-bold mb-1">No se puede aplicar: corrige el Excel y vuelve a cargarlo.</p>
                  <ul className="list-disc pl-5 space-y-0.5 max-h-40 overflow-y-auto">{plan.errores.map((m, i) => <li key={i}>{m}</li>)}</ul>
                </div>
              )}

              {plan && plan.errores.length === 0 && (
                <div className="space-y-3">
                  <p className="text-sm text-gray-700 dark:text-gray-200">
                    <strong>{plan.cambios.length}</strong> unidad(es) con cambios ({totalCampos} campo(s)).
                    {plan.noIncluidas > 0 && <> {plan.noIncluidas} unidad(es) del proyecto no vienen en el Excel y no se tocan.</>}
                    {plan.liberadas.length > 0 && <> {plan.liberadas.length} bodega(s)/estacionamiento(s) quedan sin departamento y pasan a Libre Asignación.</>}
                  </p>
                  {plan.cambios.length > 0 && (
                    <div className="border border-gray-200 rounded-xl overflow-hidden max-h-72 overflow-y-auto">
                      <table className="w-full text-xs">
                        <thead className="bg-gray-50 text-gray-500 uppercase sticky top-0">
                          <tr><th className="text-left px-3 py-2">Unidad</th><th className="text-left px-3 py-2">Campo</th><th className="text-left px-3 py-2">Antes</th><th className="text-left px-3 py-2">Después</th></tr>
                        </thead>
                        <tbody>
                          {plan.cambios.flatMap(c => c.cambios.map((d, i) => (
                            <tr key={`${c.unitId}-${d.campo}`} className="border-t border-gray-100">
                              <td className="px-3 py-1.5 font-bold text-gray-700">{i === 0 ? `${c.type} ${c.numero}` : ''}</td>
                              <td className="px-3 py-1.5 text-gray-600">{ETIQUETAS[d.campo] ?? d.campo}</td>
                              <td className="px-3 py-1.5 text-red-600 line-through">{mostrar(d.antes)}</td>
                              <td className="px-3 py-1.5 text-green-700 font-bold">{mostrar(d.despues)}</td>
                            </tr>
                          )))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {plan.cambios.length > 0 && (
                    <>
                      <div className="flex gap-2 p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs">
                        <AlertTriangle className="w-4 h-4 shrink-0" />
                        <span>Se aplica todo o nada. La columna Atributo no se reimporta: se corrige en las observaciones de cada ficha.</span>
                      </div>
                      <label className="block">
                        <span className="block text-[10px] font-black text-gray-400 uppercase tracking-widest mb-1">Motivo (obligatorio)</span>
                        <textarea value={motivo} onChange={e => setMotivo(e.target.value)} rows={2}
                          placeholder="Ej: el Excel de carga original tenía las superficies del piso 3 corridas"
                          className="w-full border border-gray-200 rounded-xl px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-blue-100" />
                      </label>
                    </>
                  )}
                </div>
              )}

              {error && <p className="text-sm text-red-600 font-bold">{error}</p>}
            </>
          )}
        </div>

        <div className="p-6 border-t border-gray-100 dark:border-gray-700 flex flex-col sm:flex-row gap-2 sm:justify-end">
          <button onClick={onClose} className="py-2.5 px-5 border border-gray-200 text-gray-500 rounded-xl font-bold text-sm hover:bg-gray-50 transition-colors">
            {plan && plan.cambios.length > 0 ? 'Cancelar' : 'Cerrar'}
          </button>
          {plan && plan.errores.length === 0 && plan.cambios.length > 0 && (
            <button onClick={() => void aplicar()} disabled={ocupado}
              className="py-2.5 px-5 bg-blue-600 text-white rounded-xl font-bold text-sm hover:bg-blue-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-2">
              {ocupado && <Loader2 className="w-4 h-4 animate-spin" />} Aplicar {plan.cambios.length} unidad(es)
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
