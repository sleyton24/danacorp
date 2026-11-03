import React, { useState, useEffect } from 'react';
import { User, Project, ProjectConfig } from '../types';
import { Check, Settings2, AlertCircle, Building } from 'lucide-react';

// Vive en Admin. proyectos (antes estaba dentro de Admin. perfiles, mezclada con los usuarios).
// ── P4: Project Configuration Section (full spec) ─────────────────────────
type ProjectCfg = {
  jefeMaxPct: number;
  supervisorMaxPct: number;
  bonoPiePct: number;
  vigenciaCotizacionDias: number;
  duracionReservaDias: number;
  horasSolicitudAprobacionReserva: number; // plazo (h) para aprobar la solicitud de reserva
  // SSilva PDF fields
  reservaCLP: number;
  direccionProyecto: string;
  comunaProyecto: string;
  ciudadProyecto: string;
  nombreInmobiliaria: string;
  cantidadCuotasPie: number;
};
const DEFAULT_CFG: ProjectCfg = {
  jefeMaxPct: 3, supervisorMaxPct: 8, bonoPiePct: 10, vigenciaCotizacionDias: 7,
  duracionReservaDias: 15,
  horasSolicitudAprobacionReserva: 72,
  reservaCLP: 0, direccionProyecto: '', comunaProyecto: '', ciudadProyecto: '',
  nombreInmobiliaria: '', cantidadCuotasPie: 36,
};

export const ProjectConfigSection: React.FC<{
  projects: Project[];
  currentUser: User;
  showToast?: (message: string, type?: 'success' | 'error' | 'warning') => void;
}> = ({ projects, currentUser, showToast }) => {
  const [configs, setConfigs] = useState<Record<string, ProjectCfg>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    const token = localStorage.getItem('dw_token');
    if (!token) return;
    projects.forEach(p => {
      fetch(`/api/projects/${p.id}/config`, { headers: { Authorization: `Bearer ${token}` } })
        .then(r => r.ok ? r.json() : null)
        .then((d: ProjectConfig | null) => {
          setConfigs(prev => ({
            ...prev,
            [p.id]: d ? {
              jefeMaxPct:              d.discountConfig?.jefeMaxPct ?? DEFAULT_CFG.jefeMaxPct,
              supervisorMaxPct:        d.discountConfig?.supervisorMaxPct ?? DEFAULT_CFG.supervisorMaxPct,
              bonoPiePct:              d.bonoPiePct ?? DEFAULT_CFG.bonoPiePct,
              vigenciaCotizacionDias:  d.discountConfig?.vigenciaCotizacionDias ?? DEFAULT_CFG.vigenciaCotizacionDias,
              duracionReservaDias:  d.duracionReservaDias ?? DEFAULT_CFG.duracionReservaDias,
              horasSolicitudAprobacionReserva: d.horasSolicitudAprobacionReserva ?? DEFAULT_CFG.horasSolicitudAprobacionReserva,
              reservaCLP:              d.reservaCLP ?? DEFAULT_CFG.reservaCLP,
              direccionProyecto:       d.direccionProyecto ?? DEFAULT_CFG.direccionProyecto,
              comunaProyecto:          d.comunaProyecto ?? DEFAULT_CFG.comunaProyecto,
              ciudadProyecto:          d.ciudadProyecto ?? DEFAULT_CFG.ciudadProyecto,
              nombreInmobiliaria:      d.nombreInmobiliaria ?? DEFAULT_CFG.nombreInmobiliaria,
              cantidadCuotasPie:       d.cantidadCuotasPie ?? DEFAULT_CFG.cantidadCuotasPie,
            } : (prev[p.id] || DEFAULT_CFG),
          }));
        })
        .catch(() => {});
    });
  }, [projects]);

  const validate = (projectId: string, cfg: ProjectCfg): string => {
    if (cfg.jefeMaxPct >= cfg.supervisorMaxPct) return 'La Banda 1 debe ser menor que la Banda 2';
    if (cfg.jefeMaxPct < 0 || cfg.jefeMaxPct > 30) return 'Banda 1 debe estar entre 0 y 30%';
    if (cfg.supervisorMaxPct < 0 || cfg.supervisorMaxPct > 30) return 'Banda 2 debe estar entre 0 y 30%';
    if (cfg.bonoPiePct < 0 || cfg.bonoPiePct > 99) return '% Bono Pie debe estar entre 0 y 99';
    if (cfg.vigenciaCotizacionDias < 1 || cfg.vigenciaCotizacionDias > 30) return 'Vigencia debe estar entre 1 y 30 días';
    if (cfg.horasSolicitudAprobacionReserva < 1 || cfg.horasSolicitudAprobacionReserva > 720) return 'Horas para aprobar reserva debe estar entre 1 y 720';
    return '';
  };

  const saveConfig = async (projectId: string) => {
    const cfg = configs[projectId] || DEFAULT_CFG;
    const err = validate(projectId, cfg);
    if (err) { setErrors(prev => ({ ...prev, [projectId]: err })); return; }
    setErrors(prev => ({ ...prev, [projectId]: '' }));

    const token = localStorage.getItem('dw_token');
    if (!token) return;
    setSaving(projectId);

    const payload: ProjectConfig = {
      projectId,
      bonoPiePct: cfg.bonoPiePct,
      discountConfig: {
        jefeMaxPct: cfg.jefeMaxPct,
        supervisorMaxPct: cfg.supervisorMaxPct,
        bonoPiePct: cfg.bonoPiePct,
        vigenciaCotizacionDias: cfg.vigenciaCotizacionDias,
      },
      reservaCLP: cfg.reservaCLP,
      direccionProyecto: cfg.direccionProyecto,
      comunaProyecto: cfg.comunaProyecto,
      ciudadProyecto: cfg.ciudadProyecto,
      nombreInmobiliaria: cfg.nombreInmobiliaria,
      cantidadCuotasPie: cfg.cantidadCuotasPie,
      duracionReservaDias: cfg.duracionReservaDias,
      horasSolicitudAprobacionReserva: cfg.horasSolicitudAprobacionReserva,
    };
    try {
      const res = await fetch(`/api/projects/${projectId}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        showToast?.('✓ Configuración guardada');
        setSaved(projectId);
        setTimeout(() => setSaved(null), 2500);
      } else {
        showToast?.('Error al guardar configuración', 'error');
      }
    } catch {
      showToast?.('Error al guardar configuración', 'error');
    }
    setSaving(null);
  };

  const upd = (projectId: string, field: keyof ProjectCfg, value: number) => {
    setConfigs(prev => ({ ...prev, [projectId]: { ...(prev[projectId] || DEFAULT_CFG), [field]: value } }));
    setErrors(prev => ({ ...prev, [projectId]: '' }));
  };

  if (currentUser.role !== 'Admin') return null;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Settings2 className="w-5 h-5 text-blue-600" />
        <h3 className="text-lg font-bold text-gray-800">Configuración de Proyectos</h3>
        <span className="text-[10px] bg-blue-100 text-blue-700 px-2 py-0.5 rounded font-black uppercase">Admin</span>
      </div>

      {projects.map(p => {
        const cfg = configs[p.id] || DEFAULT_CFG;
        const err = errors[p.id];
        return (
          <div key={p.id} className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden">
            <div className="px-6 py-4 bg-gray-50 border-b border-gray-100 flex items-center gap-3">
              <Building className="w-5 h-5 text-gray-400" />
              <h4 className="font-bold text-gray-800">{p.nombre}</h4>
              {p.archivado && (
                <span className="text-[10px] bg-amber-100 text-amber-800 px-2 py-0.5 rounded font-bold uppercase">
                  Terminado — solo lectura
                </span>
              )}
            </div>
            {/* fieldset disabled desactiva de una todos los inputs y el botón de guardar:
                el backend responde 409 al POST de config de un proyecto terminado, y dejar
                el botón activo solo produciría un error confuso. */}
            <fieldset disabled={p.archivado === true} className="p-6 space-y-6 disabled:opacity-60">
              {/* Bandas de descuento */}
              <div>
                <div className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-4">Bandas de Descuento</div>
                <div className="space-y-4">
                  <div className="flex items-center gap-4 p-4 bg-blue-50 rounded-xl border border-blue-100">
                    <div className="flex-1">
                      <div className="font-bold text-sm text-blue-900 mb-0.5">Banda 1 — Aprueba Jefe de Ventas</div>
                      <div className="text-xs text-blue-600">Hasta este % lo aprueba solo el JefeSala</div>
                    </div>
                    <div className="flex items-center gap-2">
                      <input type="number" step="0.5" min="0" max="30"
                        value={cfg.jefeMaxPct}
                        onChange={e => upd(p.id, 'jefeMaxPct', Number(e.target.value))}
                        className="w-20 px-3 py-2 border border-blue-200 rounded-lg text-sm font-mono text-center outline-none focus:ring-2 focus:ring-blue-300 bg-white" />
                      <span className="text-sm font-bold text-blue-600">%</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-4 p-4 bg-orange-50 rounded-xl border border-orange-100">
                    <div className="flex-1">
                      <div className="font-bold text-sm text-orange-900 mb-0.5">Banda 2 — Aprueba Jefe + Supervisor</div>
                      <div className="text-xs text-orange-600">Hasta este % requiere doble visación</div>
                    </div>
                    <div className="flex items-center gap-2">
                      <input type="number" step="0.5" min="0" max="30"
                        value={cfg.supervisorMaxPct}
                        onChange={e => upd(p.id, 'supervisorMaxPct', Number(e.target.value))}
                        className="w-20 px-3 py-2 border border-orange-200 rounded-lg text-sm font-mono text-center outline-none focus:ring-2 focus:ring-orange-300 bg-white" />
                      <span className="text-sm font-bold text-orange-600">%</span>
                    </div>
                  </div>
                  <div className="text-xs text-gray-500 bg-gray-50 rounded-lg p-3 border border-gray-100">
                    Sobre <strong>{cfg.supervisorMaxPct}%</strong> no está permitido para vendedores.
                  </div>
                </div>
              </div>

              {/* Simulador hipotecario */}
              <div>
                <div className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-4">Simulador Hipotecario</div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">% Bono Pie <span className="text-gray-400 text-xs">(solo Admin)</span></label>
                    <div className="flex items-center gap-2">
                      <input type="number" step="0.5" min="0" max="99"
                        value={cfg.bonoPiePct}
                        onChange={e => upd(p.id, 'bonoPiePct', Number(e.target.value))}
                        className="w-24 px-3 py-2 border border-gray-200 rounded-lg text-sm font-mono text-center outline-none focus:ring-2 focus:ring-blue-100" />
                      <span className="text-sm text-gray-500">%</span>
                    </div>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">Vigencia cotización</label>
                    <div className="flex items-center gap-2">
                      <input type="number" step="1" min="1" max="30"
                        value={cfg.vigenciaCotizacionDias}
                        onChange={e => upd(p.id, 'vigenciaCotizacionDias', Number(e.target.value))}
                        className="w-24 px-3 py-2 border border-gray-200 rounded-lg text-sm font-mono text-center outline-none focus:ring-2 focus:ring-blue-100" />
                      <span className="text-sm text-gray-500">días</span>
                    </div>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">Duración de reservas (días)</label>
                    <div className="flex items-center gap-2">
                      <input type="number" step="1" min="1" max="180"
                        value={cfg.duracionReservaDias}
                        onChange={e => upd(p.id, 'duracionReservaDias', Number(e.target.value))}
                        className="w-24 px-3 py-2 border border-amber-200 rounded-lg text-sm font-mono text-center outline-none focus:ring-2 focus:ring-amber-100" />
                      <span className="text-sm text-gray-500">días</span>
                    </div>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">Horas para aprobar reserva</label>
                    <div className="flex items-center gap-2">
                      <input type="number" step="1" min="1" max="720"
                        value={cfg.horasSolicitudAprobacionReserva}
                        onChange={e => upd(p.id, 'horasSolicitudAprobacionReserva', Number(e.target.value))}
                        className="w-24 px-3 py-2 border border-amber-200 rounded-lg text-sm font-mono text-center outline-none focus:ring-2 focus:ring-amber-100" />
                      <span className="text-sm text-gray-500">horas</span>
                    </div>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">Cuotas del pie <span className="text-gray-400 text-xs">(cantidad fija)</span></label>
                    <div className="flex items-center gap-2">
                      <input type="number" step="1" min="1" max="120"
                        value={cfg.cantidadCuotasPie}
                        onChange={e => upd(p.id, 'cantidadCuotasPie', Number(e.target.value))}
                        className="w-24 px-3 py-2 border border-gray-200 rounded-lg text-sm font-mono text-center outline-none focus:ring-2 focus:ring-blue-100" />
                      <span className="text-sm text-gray-500">cuotas</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Datos del proyecto para PDF */}
              <div>
                <div className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-4">Datos del Proyecto (PDF Cotización)</div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="md:col-span-2">
                    <label className="block text-sm font-medium text-gray-700 mb-2">Nombre Inmobiliaria</label>
                    <input type="text"
                      value={cfg.nombreInmobiliaria}
                      onChange={e => setConfigs(prev => ({ ...prev, [p.id]: { ...(prev[p.id] || DEFAULT_CFG), nombreInmobiliaria: e.target.value } }))}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm outline-none focus:ring-2 focus:ring-blue-100"
                      placeholder="Ej: Inmobiliaria Calle del Peumo" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">Reserva CLP <span className="text-gray-400 text-xs">($ pesos)</span></label>
                    <input type="number" step="10000" min="0"
                      value={cfg.reservaCLP}
                      onChange={e => upd(p.id, 'reservaCLP' as keyof ProjectCfg, Number(e.target.value))}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm font-mono text-right outline-none focus:ring-2 focus:ring-blue-100"
                      placeholder="300000" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">Dirección</label>
                    <input type="text"
                      value={cfg.direccionProyecto}
                      onChange={e => setConfigs(prev => ({ ...prev, [p.id]: { ...(prev[p.id] || DEFAULT_CFG), direccionProyecto: e.target.value } }))}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm outline-none focus:ring-2 focus:ring-blue-100"
                      placeholder="Av. Ejemplo 1234" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">Comuna</label>
                    <input type="text"
                      value={cfg.comunaProyecto}
                      onChange={e => setConfigs(prev => ({ ...prev, [p.id]: { ...(prev[p.id] || DEFAULT_CFG), comunaProyecto: e.target.value } }))}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm outline-none focus:ring-2 focus:ring-blue-100"
                      placeholder="Las Condes" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">Ciudad</label>
                    <input type="text"
                      value={cfg.ciudadProyecto}
                      onChange={e => setConfigs(prev => ({ ...prev, [p.id]: { ...(prev[p.id] || DEFAULT_CFG), ciudadProyecto: e.target.value } }))}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-sm outline-none focus:ring-2 focus:ring-blue-100"
                      placeholder="Santiago" />
                  </div>
                </div>
              </div>

              {/* Error + Save */}
              {err && (
                <div className="flex items-center gap-2 p-3 bg-red-50 border border-red-100 rounded-xl text-sm text-red-700">
                  <AlertCircle className="w-4 h-4 shrink-0" /> {err}
                </div>
              )}
              <div className="flex justify-end">
                <button onClick={() => saveConfig(p.id)} disabled={saving === p.id}
                  className="px-6 py-2.5 bg-blue-600 text-white text-sm font-bold rounded-xl hover:bg-blue-700 disabled:opacity-60 flex items-center gap-2 transition-all">
                  {saving === p.id ? <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" /> :
                    saved === p.id ? <Check className="w-4 h-4 text-green-300" /> : <Settings2 className="w-4 h-4" />}
                  {saved === p.id ? '✓ Configuración guardada' : 'Guardar cambios'}
                </button>
              </div>
            </fieldset>
          </div>
        );
      })}
    </div>
  );
};
