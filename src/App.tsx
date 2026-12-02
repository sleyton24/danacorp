import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Client, RealEstateUnit, Project, User, Notification as AppNotification } from './types';
import { Sidebar } from './components/Sidebar';
import { MobileNav } from './components/MobileNav';
import { LoginScreen } from './components/LoginScreen';
import { ForcePasswordChange } from './components/ForcePasswordChange';
import { ClientList } from './components/ClientList';
import { UnitList } from './components/UnitList';
import { UnitDetail } from './components/UnitDetail';
import type { ParcheUnidad } from './components/CorreccionCargaModal';
import { PriceManager } from './components/PriceManager';
import { SummaryDashboard } from './components/SummaryDashboard';
import { SettingsPanel } from './components/SettingsPanel';
import { NotificationsView } from './components/NotificationsView';

const AuditLogView = React.lazy(() =>
  import('./components/AuditLogView').then(m => ({ default: m.AuditLogView })));
const ProfileAdministration = React.lazy(() =>
  import('./components/ProfileAdministration').then(m => ({ default: m.ProfileAdministration })));
const DownloadsView = React.lazy(() =>
  import('./components/DownloadsView').then(m => ({ default: m.DownloadsView })));
const ProjectAdministration = React.lazy(() =>
  import('./components/ProjectAdministration').then(m => ({ default: m.ProjectAdministration })));
const ApprovalsView = React.lazy(() =>
  import('./components/ApprovalsView').then(m => ({ default: m.ApprovalsView })));
const SalesPerformanceView = React.lazy(() =>
  import('./components/SalesPerformanceView').then(m => ({ default: m.SalesPerformanceView })));
const ProjectManagementView = React.lazy(() =>
  import('./components/ProjectManagementView').then(m => ({ default: m.ProjectManagementView })));
import { Shield, User as UserIcon, ChevronUp, ChevronDown, RefreshCw, Lock, Unlock } from 'lucide-react';
import { ToastContainer, ToastMessage } from './components/Toast';
import { canViewView, vistaInicial, type AppView } from './utils/viewAccess';

// Lazy-loaded heavy module — jsPDF only downloads when user opens the Quoter
const Quoter = React.lazy(() => import('./components/Quoter').then(m => ({ default: m.Quoter })));

/**
 * Resultado de un guardado contra la API.
 *
 * `error` es opcional en vez de un union discriminado por `ok` a propósito:
 * tsconfig.json (el del frontend) no tiene `strict`, y sin strictNullChecks el narrowing
 * sobre un discriminante booleano no es confiable en el punto de uso — el mismo motivo
 * que documenta validarOrdenCBR() en utils/hitosCredito.ts.
 */
/**
 * Resultado de un PATCH de unidad. Cuando el backend decide el descuento (lo dejó como
 * solicitud de aprobación, o la pantalla traía una foto vieja), `unidad` trae los valores
 * de descuento y precio que realmente quedaron guardados.
 */
type ResultadoGuardado = {
  ok: boolean;
  error?: string;
  unidad?: Partial<RealEstateUnit>;
  descuentoSolicitado?: { descuentoPct: number; sobreLista: number; estado: string };
};

const LazyFallback = () => (
  <div className="flex items-center justify-center h-64 gap-3 text-gray-400">
    <div className="w-5 h-5 border-2 border-gray-300 border-t-blue-500 rounded-full animate-spin" />
    <span>Cargando...</span>
  </div>
);



const defaultUsers: User[] = [
  { id: 'u1', name: 'Administrador Principal', email: 'admin@danacorp.cl',     role: 'Admin',      company: 'Danacorp' },
  { id: 'u3', name: 'Jefe de Sala',            email: 'jefe@danacorp.cl',      role: 'JefeSala',   company: 'Sala de Ventas',  assignedProjectIds: ['p1'] },
  { id: 'u5', name: 'Supervisor Demo',          email: 'supervisor@danacorp.cl', role: 'Supervisor', company: 'Danacorp',        assignedProjectIds: ['p1'] },
  { id: 'u2', name: 'Vendedor Demo',            email: 'vendedor@danacorp.cl',  role: 'Ventas',     company: 'Danacorp Ventas', assignedProjectIds: ['p1'] },
];


// 3.3: guard central de rol para vistas. Refleja el gating del Sidebar, pero se valida en
// el RENDER (no solo ocultando el ítem del sidebar), para que ninguna vista privilegiada se
// renderice si se llega por otra vía — p.ej. link de notificación que hace setCurrentView directo.
// canViewView / vistaInicial viven en src/utils/viewAccess.ts (funciones puras, con tests).

const App: React.FC = () => {
  // ── Auth ──────────────────────────────────────────────────────────────────
  const [authLoading, setAuthLoading] = useState(true);
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const tokenRef = useRef<string>('');

  // ── App State ─────────────────────────────────────────────────────────────
  const [currentView, setCurrentView] = useState<AppView>('summary');
  const [clients, setClients] = useState<Client[]>([]);
  const [units, setUnits] = useState<RealEstateUnit[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [users, setUsers] = useState<User[]>(defaultUsers);
  const [currentProjectId, setCurrentProjectId] = useState<string | null>(null);
  const [selectedUnit, setSelectedUnit] = useState<RealEstateUnit | null>(null);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [pendingApprovalsCount, setPendingApprovalsCount] = useState(0);
  const [darkMode, setDarkMode] = useState(false);
  const [expandedClientId, setExpandedClientId] = useState<string | null>(null);
  const [isSimulatorExpanded, setIsSimulatorExpanded] = useState(false);

  // ── Toast notifications ───────────────────────────────────────────────────
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const showToast = (message: string, type: ToastMessage['type'] = 'success') => {
    const id = Date.now().toString();
    setToasts(prev => [...prev.slice(-2), { id, type, message }]);
  };
  const removeToast = (id: string) => setToasts(prev => prev.filter(t => t.id !== id));

  // ── Auth: Restaurar sesión al montar ─────────────────────────────────────
  useEffect(() => {
    const storedToken = localStorage.getItem('dw_token');
    if (!storedToken) { setAuthLoading(false); return; }
    tokenRef.current = storedToken;
    fetch('/api/me', { headers: { Authorization: `Bearer ${storedToken}` } })
      .then(r => r.ok ? r.json() : null)
      .then((data: { user: User } | null) => {
        if (!data?.user) {
          localStorage.removeItem('dw_token');
          localStorage.removeItem('dw_user');
          tokenRef.current = '';
          setAuthLoading(false);
          return;
        }
        setCurrentUser(data.user);
        aplicarVistaInicial(data.user.role);
        // data-loading effect handles setAuthLoading(false)
      })
      .catch(() => { setAuthLoading(false); });
  }, []);

  // ── Carga inicial: endpoints granulares en paralelo ──────────────────────
  useEffect(() => {
    if (!currentUser) return;
    const tok = localStorage.getItem('dw_token');
    const headers = tok ? { Authorization: `Bearer ${tok}` } : {};
    const loadData = async () => {
      try {
        setAuthLoading(true);
        const [projRes, clientRes, unitRes, usersRes] = await Promise.all([
          fetch('/api/projects', { headers }),
          fetch('/api/clients', { headers }),
          fetch('/api/units', { headers }),
          fetch('/api/users', { headers }),
        ]);
        if (projRes.ok) {
          const projs = await projRes.json() as Project[];
          setProjects(projs);
          // Nunca arrancar apuntando a un proyecto terminado.
          setCurrentProjectId(prev => prev ?? (projs.find(p => !p.archivado)?.id ?? null));
        }
        if (clientRes.ok) setClients(await clientRes.json() as Client[]);
        if (unitRes.ok) setUnits(await unitRes.json() as RealEstateUnit[]);
        // FIX P2-4: usuarios reales de BD (reemplaza defaultUsers para selectores como Ejecutivo)
        if (usersRes.ok) {
          const realUsers = await usersRes.json() as User[];
          if (Array.isArray(realUsers) && realUsers.length > 0) setUsers(realUsers);
        }
      } catch (err) { console.error('[App] Error cargando datos:', err); }
      finally { setAuthLoading(false); }
    };
    loadData();
  }, [currentUser]);

  // ── BUG 4: Draft navigation guard ─────────────────────────────────────────
  const [pendingNavigation, setPendingNavigation] = useState<string | null>(null);
  const [activeDraftId, setActiveDraftId] = useState<string | null>(null);
  const [pendingOpenDraftId, setPendingOpenDraftId] = useState<string | null>(null);
  /**
   * Punto 8: antes la guardia dependía solo de activeDraftId, es decir de que el borrador
   * ya existiera en la BD. Si el autoguardado todavía no había corrido, salir del cotizador
   * no preguntaba nada y lo tipeado se perdía en silencio. Ahora el Cotizador avisa si hay
   * datos sin guardar y esa señal, por sí sola, basta para preguntar.
   */
  const [quoterDirty, setQuoterDirty] = useState(false);
  // Contador que el Cotizador observa para cancelar un autoguardado pendiente: sin esto, un
  // "Descartar" podría ser seguido del flush de desmontaje y recrear lo recién descartado.
  const [discardToken, setDiscardToken] = useState(0);
  const hayCotizacionEnCurso = activeDraftId !== null || quoterDirty;

  // ── UnitDetail unsaved-changes guard ──────────────────────────────────────
  const [unitDetailHasChanges, setUnitDetailHasChanges] = useState(false);
  const [pendingViewFromUnit, setPendingViewFromUnit] = useState<typeof currentView | null>(null);
  const unitDetailSaveRef = useRef<(() => void) | null>(null);
  const unitDetailHasChangesRef = useRef(false);
  useEffect(() => { unitDetailHasChangesRef.current = unitDetailHasChanges; }, [unitDetailHasChanges]);

  // Fix 2: Interceptar botón retroceder del navegador cuando UnitDetail está abierto
  useEffect(() => {
    if (!selectedUnit) return;
    window.history.pushState({ unitDetail: true }, '');
    const handlePopState = () => {
      if (unitDetailHasChangesRef.current) {
        setPendingViewFromUnit('inventory');
        window.history.pushState({ unitDetail: true }, '');
      } else {
        setSelectedUnit(null);
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [selectedUnit?.id]);

  /**
   * La vista de aterrizaje se aplica UNA sola vez por sesión y nunca por encima de una
   * navegación del usuario. Se resuelve de forma asíncrona (después del fetch a /api/me),
   * así que sin este candado podía pisar la vista a la que el usuario ya había entrado.
   */
  const vistaDefinidaRef = useRef(false);
  const aplicarVistaInicial = (role: string) => {
    if (vistaDefinidaRef.current) return;
    vistaDefinidaRef.current = true;
    setCurrentView(vistaInicial(role));
  };

  const handleChangeView = (newView: typeof currentView) => {
    // Cualquier navegación deliberada cierra la puerta a la vista de aterrizaje.
    vistaDefinidaRef.current = true;
    if (currentView === 'quoter' && newView !== 'quoter' && hayCotizacionEnCurso) {
      setPendingNavigation(newView);
      return;
    }
    if (unitDetailHasChanges && currentView === 'inventory' && selectedUnit) {
      setPendingViewFromUnit(newView);
      return;
    }
    setCurrentView(newView);
  };

  const handleDraftStateChange = (draftId: string | null) => {
    setActiveDraftId(draftId);
  };

  /**
   * Punto 8: cerrar o recargar la pestaña también es una salida. El navegador muestra su
   * propio diálogo genérico (no se puede personalizar el texto) y respeta lo que elija el
   * usuario. El borrador igual se intenta persistir con el flush de Quoter.tsx.
   */
  useEffect(() => {
    if (currentView !== 'quoter' || !hayCotizacionEnCurso) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [currentView, hayCotizacionEnCurso]);

  /** Descartar: borra el borrador si existe y corta cualquier autoguardado en vuelo. */
  const descartarCotizacionEnCurso = async () => {
    if (activeDraftId) {
      const token = localStorage.getItem('dw_token');
      if (token) {
        await fetch(`/api/quotation-drafts/${activeDraftId}`, {
          method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
        }).catch(() => {});
      }
      setActiveDraftId(null);
    }
    setDiscardToken(t => t + 1);
    setQuoterDirty(false);
  };

  // ── Fix 1: Cambio de proyecto con guardia de datos ────────────────────────
  const [pendingProjectId, setPendingProjectId] = useState<string | null>(null);

  const handleSelectProject = (newId: string) => {
    if (newId === currentProjectId) return;
    if (currentView === 'quoter' && hayCotizacionEnCurso) {
      setPendingProjectId(newId);
      return;
    }
    setCurrentProjectId(newId);
    // Cambiar de proyecto NO cambia de vista: si estabas en Inventario o en Lista de
    // precios, seguís ahí con el proyecto nuevo. Reponer la vista de aterrizaje acá era el
    // salto a Resumen "sin navegar" — el usuario cambia de proyecto, no de sección.
    // Solo se reencauza si la vista actual no es válida para el rol.
    if (currentUser && !canViewView(currentUser.role, currentView)) {
      setCurrentView(vistaInicial(currentUser.role));
    }
    // La unidad abierta pertenece al proyecto anterior: se cierra siempre.
    setSelectedUnit(null);
    // Y una confirmación de reapertura a medio abrir no se arrastra al proyecto nuevo.
    setConfirmandoReapertura(false);
  };

  // 3.3: si la vista actual no está permitida para el rol (llegada por cualquier vía),
  // reponer a 'summary' — mantiene el estado/sidebar coherente con el guard de render.
  useEffect(() => {
    if (currentUser && !canViewView(currentUser.role, currentView)) {
      setCurrentView(vistaInicial(currentUser.role));
    }
  }, [currentUser, currentView]);
  // Vista efectiva a renderizar: si el rol no puede verla, cae a su vista de aterrizaje
  // (guard de render, sin flash de contenido privilegiado aunque el efecto de arriba aún no
  // haya corrido). Para Ventas eso es 'performance', no 'summary'.
  const renderView = currentUser && canViewView(currentUser.role, currentView)
    ? currentView
    : (currentUser ? vistaInicial(currentUser.role) : 'summary');

  // ── P6: Poll backend notifications every 15 s ─────────────────────────────
  useEffect(() => {
    if (!currentUser) return;

    const fetchNotifications = async () => {
      const tok = localStorage.getItem('dw_token');
      if (!tok) return;
      try {
        const res = await fetch('/api/notifications', {
          headers: { Authorization: `Bearer ${tok}` },
        });
        if (res.ok) {
          type BN = { id: string; titulo: string; mensaje: string; tipo: string; leida: number; link_view?: string; related_id?: string; created_at: string };
          const data = await res.json() as BN[];
          setNotifications(data.map(n => ({
            id: n.id,
            date: new Date(n.created_at).toLocaleDateString('es-CL'),
            title: n.titulo,
            message: n.mensaje,
            type: (n.tipo === 'success' ? 'info' : n.tipo === 'error' ? 'alert' : 'info') as AppNotification['type'],
            read: Boolean(n.leida),
            targetUserRole: 'All' as AppNotification['targetUserRole'],
            linkToView: n.link_view,
            relatedId: n.related_id,
            emailSentTo: [],
          })));
        }
        // Also fetch pending approvals count
        if (['JefeSala', 'Supervisor', 'Admin'].includes(currentUser.role)) {
          const r2 = await fetch('/api/discount-requests/pending', {
            headers: { Authorization: `Bearer ${tok}` },
          });
          let count = 0;
          if (r2.ok) {
            type DR = { estado: string };
            const drs = await r2.json() as DR[];
            count = drs.filter(d => d.estado === 'Pendiente' || d.estado === 'AprobadoJefe').length;
          }
          // Reservas y cronograma_pago solo son visibles/resolubles por Admin/Supervisor
          // (GET /api/approval-requests exige ese rol) — JefeSala queda fuera de este fetch.
          if (['Admin', 'Supervisor'].includes(currentUser.role)) {
            const resps = await Promise.all(['cronograma_pago', 'reserva', 'reasignacion'].map(tipo =>
              fetch(`/api/approval-requests?tipo=${tipo}&estado=pendiente`, { headers: { Authorization: `Bearer ${tok}` } })));
            for (const r of resps) if (r.ok) count += (await r.json() as unknown[]).length;
          }
          setPendingApprovalsCount(count);
        }
      } catch { /* silencioso */ }
    };

    fetchNotifications();
    const interval = setInterval(fetchNotifications, 15000);

    return () => clearInterval(interval);
  }, [currentUser]);

  const handleLogin = (user: User, tok: string) => {
    tokenRef.current = tok;
    setCurrentUser(user);
    vistaDefinidaRef.current = false; // sesion nueva: la vista de aterrizaje vuelve a aplicar
    aplicarVistaInicial(user.role);
  };

  const handleLogout = () => {
    localStorage.removeItem('dw_token');
    localStorage.removeItem('dw_user');
    tokenRef.current = '';
    vistaDefinidaRef.current = false;
    setCurrentUser(null);
  };

  // Helper para centralizar la Bitácora
  const addAuditLog = (section: string, action: string, target: string, details: string) => {
      if (!currentUser) return;
      // La vista Bitácora lee de audit_logs en el servidor; acá solo se registra.
      const tok = tokenRef.current;
      if (tok) {
        fetch('/api/audit-logs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: JSON.stringify({
            action: `${section}:${action}`,
            entityType: section,
            entityId: target,
            description: details,
          }),
        }).then(r => {
          if (!r.ok) console.error('[bitácora] no se registró el evento', `${section}:${action}`, r.status);
        }).catch(err => console.error('[bitácora] no se registró el evento', `${section}:${action}`, err));
      }
  };

  // ── Helpers de persistencia granular ────────────────────────────────────
  const persistClient = async (client: Client) => {
    const tok = tokenRef.current;
    if (!tok) return;
    await fetch(`/api/clients/${client.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify(client),
    }).catch(() => {});
  };

  /**
   * Crea el cliente en el backend y devuelve lo que el servidor guardó. El servidor manda
   * sobre el ejecutivo: los de canal Web los reparte el turno de leads (leadAssignment.ts).
   */
  const createClient = async (client: Client): Promise<{ ejecutivoId?: string } | null> => {
    const tok = tokenRef.current;
    if (!tok) return null;
    try {
      const res = await fetch('/api/clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify(client),
      });
      if (!res.ok) return null;
      return await res.json() as { ejecutivoId?: string };
    } catch { return null; }
  };

  /**
   * PATCH de una unidad. Devuelve el resultado REAL del backend en vez de tragarse todo
   * con `.catch(() => {})`: antes, un 400/403/409 (rol sin permiso, cronograma que
   * requiere aprobación, proyecto terminado) terminaba igual con el toast "Cambios
   * guardados" y el usuario se iba creyendo que había guardado.
   */
  const persistUnit = async (unit: RealEstateUnit): Promise<ResultadoGuardado> => {
    const tok = tokenRef.current;
    if (!tok) return { ok: false, error: 'Sesión expirada: vuelve a iniciar sesión.' };
    try {
      const res = await fetch(`/api/units/${unit.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify(unit),
      });
      if (res.ok) {
        try {
          const body = await res.json() as { unidad?: Partial<RealEstateUnit>; descuentoSolicitado?: ResultadoGuardado['descuentoSolicitado'] };
          return { ok: true, unidad: body?.unidad, descuentoSolicitado: body?.descuentoSolicitado };
        } catch { return { ok: true }; }
      }
      // El backend responde { error } en texto plano de negocio; si no se puede leer,
      // el código HTTP es mejor que un mensaje genérico inventado.
      let mensaje = `El servidor rechazó el guardado (HTTP ${res.status}).`;
      try {
        const body = await res.json() as { error?: string };
        if (body?.error) mensaje = body.error;
      } catch { /* respuesta sin JSON: se queda el mensaje con el código */ }
      return { ok: false, error: mensaje };
    } catch {
      return { ok: false, error: 'No se pudo conectar con el servidor. Los cambios NO se guardaron.' };
    }
  };

  /**
   * Guarda una unidad sin toasts ni bitácora: la usa UnitDetail para las bodegas y
   * estacionamientos vinculados, que se persisten junto con el departamento y reportan
   * sus errores en un solo toast agrupado.
   */
  const persistUnitSilently = async (unit: RealEstateUnit) => {
    const r = await persistUnit(unit);
    if (r.ok) {
      const guardada = { ...unit, ...(r.unidad ?? {}) };
      setUnits(prev => prev.map(u => u.id === unit.id ? guardada : u));
    }
    return r;
  };

  const createUnit = async (unit: RealEstateUnit) => {
    const tok = tokenRef.current;
    if (!tok) return;
    await fetch('/api/units', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify(unit),
    }).catch(() => {});
  };

  const persistProject = async (project: Project) => {
    const tok = tokenRef.current;
    if (!tok) return;
    await fetch(`/api/projects/${project.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify(project),
    }).catch(() => {});
  };

  const createProject = async (project: Project) => {
    const tok = tokenRef.current;
    if (!tok) return;
    await fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
      body: JSON.stringify(project),
    }).catch(() => {});
  };

  /**
   * Motor de Sincronización de Estados de Clientes
   */
  const syncClientsStates = useCallback((allUnits: RealEstateUnit[], allClients: Client[]): Client[] => {
    return allClients.map(client => {
      const clientUnits = allUnits.filter(u => u.clienteId === client.id);
      
      let newEstado: 'Prospecto' | 'Activo' | 'Cerrado' | 'Desistido' = client.estado;
      
      if (clientUnits.length === 0) {
        if (client.estado !== 'Cerrado' && client.estado !== 'Desistido') {
            newEstado = 'Prospecto';
        }
      } else {
        const allEscrituradas = clientUnits.every(u => u.estado === 'Escriturado');
        if (allEscrituradas) {
          newEstado = 'Cerrado';
        } else {
          newEstado = 'Activo';
        }
      }

      if (newEstado !== client.estado) {
        const historyEntry = {
            fecha: new Date().toLocaleDateString('es-CL'),
            tipo: 'Cambio Estado' as any,
            descripcion: `Sistema: Sincronización comercial. Estado previo: ${client.estado} → Nuevo: ${newEstado}`,
            usuario: 'Motor DW'
        };
        return { ...client, estado: newEstado, historial: [...client.historial, historyEntry] };
      }
      return client;
    });
  }, []);

  useEffect(() => {
    setClients(prev => syncClientsStates(units, prev));
  }, [units, syncClientsStates]);

  /**
   * Devuelve true solo si el backend confirmó el guardado.
   *
   * El estado en memoria se actualiza DESPUÉS de la confirmación, no antes: con el
   * update optimista, un rechazo del backend dejaba a la UI mostrando datos que no
   * existen en la BD y, peor, hacía que UnitDetail considerara los cambios como
   * guardados (compara formData contra la unidad que vive acá) y dejara de avisar al
   * salir. Revertir el optimismo tampoco servía: al reponer la unidad vieja se dispara
   * el efecto de re-sincronización de UnitDetail y se perderían las ediciones del
   * usuario, que es justo lo que hay que conservar para que pueda reintentar.
   */
  const handleUpdateUnit = async (updatedUnit: RealEstateUnit): Promise<boolean | { ok: true; unidad: Partial<RealEstateUnit> }> => {
    const oldUnit = units.find(u => u.id === updatedUnit.id);
    const r = await persistUnit(updatedUnit);
    if (!r.ok) {
      showToast(r.error, 'error');
      return false;
    }
    // Lo que el backend dejó guardado manda sobre lo enviado (descuento pedido a aprobación).
    const guardada = { ...updatedUnit, ...(r.unidad ?? {}) };
    setUnits(prev => prev.map(u => u.id === updatedUnit.id ? guardada : u));
    if (selectedUnit?.id === updatedUnit.id) setSelectedUnit(guardada);
    if (oldUnit && oldUnit.estado !== updatedUnit.estado) {
        addAuditLog('Inventario', 'Cambio Estado', `${updatedUnit.type} ${updatedUnit.numero}`, `Estado actualizado: ${oldUnit.estado} → ${updatedUnit.estado}`);
    } else {
        addAuditLog('Inventario', 'Actualización', `${updatedUnit.type} ${updatedUnit.numero}`, `Datos de la unidad modificados.`);
    }
    showToast(r.descuentoSolicitado
      ? `Unidad actualizada. El descuento de ${updatedUnit.type} ${updatedUnit.numero} quedó pendiente de aprobación.`
      : 'Unidad actualizada');
    return r.unidad ? { ok: true, unidad: r.unidad } : true;
  };

  const refreshUnits = async () => {
    const tok = localStorage.getItem('dw_token');
    if (!tok) return;
    try {
      const res = await fetch('/api/units', { headers: { Authorization: `Bearer ${tok}` } });
      if (res.ok) setUnits(await res.json() as RealEstateUnit[]);
    } catch { /* silencioso */ }
  };

  /**
   * Recarga proyectos + unidades + clientes. Necesario tras terminar o eliminar un
   * proyecto: el borrado es en cascada, así que unidades y clientes en memoria quedan
   * desactualizados.
   *
   * Solo reencauza currentProjectId si el proyecto apuntado dejó de EXISTIR. Un proyecto
   * terminado sigue siendo seleccionable y consultable, así que echar al usuario de él al
   * terminarlo era el primer eslabón del salto de vista: el reencauce cambiaba de proyecto
   * y volver a elegirlo a mano reponía la vista de aterrizaje.
   */
  const refreshProjectsAndData = async () => {
    const tok = localStorage.getItem('dw_token');
    if (!tok) return;
    const headers = { Authorization: `Bearer ${tok}` };
    try {
      const [projRes, unitRes, clientRes] = await Promise.all([
        fetch('/api/projects', { headers }),
        fetch('/api/units', { headers }),
        fetch('/api/clients', { headers }),
      ]);
      if (unitRes.ok) setUnits(await unitRes.json() as RealEstateUnit[]);
      if (clientRes.ok) setClients(await clientRes.json() as Client[]);
      if (projRes.ok) {
        const projs = await projRes.json() as Project[];
        setProjects(projs);
        setCurrentProjectId(prev =>
          prev && projs.some(p => p.id === prev)
            ? prev
            : (projs.find(p => !p.archivado)?.id ?? projs[0]?.id ?? null));
      }
    } catch (err) { console.error('[App] Error refrescando proyectos:', err); }
  };

  const handleAddClient = (client: Client) => {
      try {
        const existingClient = clients.find(c => c.id === client.id || c.rut === client.rut);
        if (existingClient) {
            const merged = {
              ...existingClient,
              ...client,
              historial: [...(existingClient.historial || []), ...(client.historial || [])],
              documents: [...(existingClient.documents || []), ...(client.documents || [])],
            };
            setClients(prev => prev.map(c => c.id === existingClient.id ? merged : c));
            persistClient(merged);
            addAuditLog('Clientes', 'Actualización', client.nombre, `Prospecto actualizado con nuevos datos/documentos.`);
        } else {
            // Sala de Ventas: el ejecutivo es quien lo registra (si está Activo). Web: NO se
            // pisa; el servidor lo asigna por turno entre los ejecutivos que reciben leads.
            const clientWithProject = {
              ...client,
              projectId: currentProjectId || '',
              ejecutivoId: client.canalRegistro === 'Web'
                ? client.ejecutivoId
                : (client.estado === 'Activo' ? currentUser.id : client.ejecutivoId)
            };
            setClients(prev => [clientWithProject, ...prev]);
            void createClient(clientWithProject).then(saved => {
              // Refleja lo que asignó el servidor (si lo hizo) en la lista local.
              if (saved?.ejecutivoId) {
                setClients(prev => prev.map(c => c.id === clientWithProject.id ? { ...c, ejecutivoId: saved.ejecutivoId } : c));
              }
            });
            addAuditLog('Clientes', 'Creación', client.nombre, `Nuevo prospecto registrado.`);
        }
        showToast('Cliente creado');
      } catch {
        showToast('Error al crear cliente', 'error');
      }
  };

  const handleUpdateClient = (client: Client) => {
      try {
        setClients(prev => prev.map(c => c.id === client.id ? client : c));
        persistClient(client);
        addAuditLog('Clientes', 'Actualización', client.nombre, `Ficha de cliente modificada.`);
        showToast('Cliente actualizado');
      } catch {
        showToast('Error al actualizar cliente', 'error');
      }
  };

  /**
   * Asigna un cliente a una unidad. Espera la respuesta del backend antes de tocar la UI:
   * la asignación puede rechazarse (409: unidad tomada, reserva pendiente) o quedar como
   * SOLICITUD de reasignación (202, JefeSala con reserva pendiente), y en ninguno de esos
   * casos la unidad cambia de cliente.
   */
  const handleAssignUnit = async (clientId: string, unitId: string) => {
    const tok = tokenRef.current;
    if (!tok) { showToast('Sesión expirada: vuelve a iniciar sesión.', 'error'); return; }
    let res: Response;
    try {
      res = await fetch(`/api/units/${unitId}/assign`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ clienteId: clientId, asignadoPor: currentUser.name }),
      });
    } catch {
      showToast('No se pudo conectar con el servidor. La unidad NO se asignó.', 'error');
      return;
    }
    if (res.status === 202) {
      const marcar = (u: RealEstateUnit) => u.id === unitId ? { ...u, reasignacionPendiente: true } : u;
      setUnits(prev => prev.map(marcar));
      setSelectedUnit(prev => prev ? marcar(prev) : prev);
      showToast('Solicitud de reasignación enviada: queda pendiente de aprobación de Supervisor o Administrador.');
      return;
    }
    if (!res.ok) {
      let mensaje = `No se pudo asignar la unidad (HTTP ${res.status}).`;
      try { const b = await res.json() as { error?: string }; if (b?.error) mensaje = b.error; } catch { /* sin JSON */ }
      showToast(mensaje, 'error');
      return;
    }
    try {
      const nowDate = new Date();
      const isoDate = nowDate.toISOString().split('T')[0];
      const todayLocal = nowDate.toLocaleDateString('es-CL');

      // Ventas/JefeSala reservando una unidad libre genera una solicitud de aprobación.
      const quedaPendiente = ['Ventas', 'JefeSala'].includes(currentUser.role);
      // Fix B: función pura para aplicar los cambios de asignación
      const applyAssignment = (u: RealEstateUnit) => ({
        ...u,
        clienteId: clientId,
        estado: 'Reservado' as const,
        reservaPendienteAprobacion: u.estado === 'Reservado' ? u.reservaPendienteAprobacion : quedaPendiente,
        reasignacionPendiente: false,
        asignadoPor: currentUser.name,
        fechaAsignacion: todayLocal,
        fechaReserva: u.fechaReserva || isoDate,
        fechaPromesa: undefined,
        fechaSolicitudCredito: undefined,
        fechaAprobacionCredito: undefined,
        fechaEscritura: undefined,
        fechaTerminoPago: undefined,
        fechaAlzamiento: undefined,
        fechaEntrega: undefined,
        fechaPago: undefined,
      });

      setUnits(prev => prev.map(u => u.id === unitId ? applyAssignment(u) : u));
      // Si el cliente ya tiene ejecutivo (p. ej. el que le tocó por turno), no se le pisa.
      setClients(prev => prev.map(c => c.id === clientId ? { ...c, ejecutivoId: c.ejecutivoId || currentUser.id } : c));

      // Fix B: actualizar selectedUnit para que UnitDetail reciba props frescos inmediatamente
      if (selectedUnit?.id === unitId) {
        setSelectedUnit(prev => prev ? applyAssignment(prev) : null);
      }

      const unit = units.find(u => u.id === unitId);
      const client = clients.find(c => c.id === clientId);

      if (client) persistClient({ ...client, ejecutivoId: client.ejecutivoId || currentUser.id });

      if (unit && client) {
        addAuditLog('Clientes', 'Asignación', client.nombre, `Asignación de unidad ${unit.numero}. Ejecutivo: ${currentUser.name}.`);
      }
      showToast(quedaPendiente && unit?.estado !== 'Reservado'
        ? 'Unidad reservada: queda pendiente de aprobación de Supervisor o Administrador.'
        : 'Unidad asignada correctamente');
    } catch {
      showToast('Error al asignar unidad', 'error');
    }
  };

  const handleUnassignUnit = (unitId: string) => {
    try {
      const unit = units.find(u => u.id === unitId);
      const clearFields = (u: RealEstateUnit) => ({
        ...u, clienteId: undefined, estado: 'Disponible' as const,
        asignadoPor: undefined, fechaAsignacion: undefined,
      });
      setUnits(prev => prev.map(u => u.id === unitId ? clearFields(u) : u));
      if (selectedUnit?.id === unitId) {
        setSelectedUnit(prev => prev ? clearFields(prev) : null);
      }
      const tok = tokenRef.current;
      if (tok) {
        fetch(`/api/units/${unitId}/unassign`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${tok}` },
        }).catch(() => {});
      }
      if (unit) {
        addAuditLog('Inventario', 'Desasignación', `${unit.type} ${unit.numero}`, `Cliente desasignado por ${currentUser.name}.`);
      }
      showToast('Asignación removida');
    } catch {
      showToast('Error al remover asignación', 'error');
    }
  };

  const handleProcessDesist = (clientId: string, unitIds: string[], reason: string) => {
    const client = clients.find(c => c.id === clientId);
    const affectedUnits = units.filter(u => unitIds.includes(u.id));

    setUnits(prev => prev.map(u => unitIds.includes(u.id) ? { ...u, clienteId: undefined, estado: 'Disponible', asignadoPor: undefined, fechaAsignacion: undefined } : u));

    const updatedClient = client ? {
      ...client,
      historial: [...client.historial, { fecha: new Date().toLocaleDateString('es-CL'), tipo: 'Desistimiento' as const, descripcion: `Motivo: ${reason}`, usuario: currentUser.name }],
    } : null;
    setClients(prev => prev.map(c => c.id === clientId ? (updatedClient || c) : c));

    // persist
    const tok = tokenRef.current;
    if (tok) {
      for (const unitId of unitIds) {
        fetch(`/api/units/${unitId}/unassign`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${tok}` },
        }).catch(() => {});
      }
      if (updatedClient) persistClient(updatedClient);
    }

    if (client) {
        addAuditLog('Ventas', 'Desistimiento', client.nombre, `Desistimiento de ${affectedUnits.length} unidad(es).`);
    }
  };

  const handleCreateProject = (project: Project, newUnits: RealEstateUnit[]) => {
    try {
      setProjects(prev => [...prev, project]);
      setUnits(prev => [...prev, ...newUnits]);
      setCurrentProjectId(project.id);
      setCurrentView('summary');
      createProject(project);
      newUnits.forEach(u => createUnit(u));
      addAuditLog('Administración', 'Crear Proyecto', project.nombre, `Proyecto creado con ${newUnits.length} unidades.`);
      showToast('Proyecto creado');
    } catch {
      showToast('Error al crear proyecto', 'error');
    }
  };

  const handleSelectUnitFromClient = (unit: RealEstateUnit) => {
    setSelectedUnit(unit);
    setCurrentView('inventory');
  };

  const currentProjectUnits = useMemo(() => units.filter(u => u.projectId === currentProjectId), [units, currentProjectId]);

  // Proyecto terminado: se puede consultar y descargar reportes, pero no modificar. Es una
  // cortesía de UI — la garantía es el 409 del backend (bloquearSiTerminado en server.ts).
  const proyectoActual = useMemo(() => projects.find(p => p.id === currentProjectId), [projects, currentProjectId]);
  const proyectoTerminado = proyectoActual?.archivado === true;

  const [confirmandoReapertura, setConfirmandoReapertura] = useState(false);

  const reabrirProyectoActual = async () => {
    if (!proyectoActual) return;
    const tok = localStorage.getItem('dw_token');
    if (!tok) return;
    try {
      const res = await fetch(`/api/projects/${proyectoActual.id}/archivar`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
        body: JSON.stringify({ archivado: false }),
      });
      if (!res.ok) throw new Error(String(res.status));
      await refreshProjectsAndData();
      showToast(`"${proyectoActual.nombre}" reabierto para edición`);
    } catch {
      showToast('Error al reabrir el proyecto', 'error');
    }
  };
  
  const currentProjectClients = useMemo(() => {
    if (!currentUser) return [];
    const projectClients = clients.filter(c => c.projectId === currentProjectId);

    if (currentUser.role === 'Ventas') {
      return projectClients.filter(c => {
          if (c.estado === 'Activo') return c.ejecutivoId === currentUser.id;
          return c.estado === 'Prospecto' || c.estado === 'Cerrado';
      });
    }
    return projectClients;
  }, [clients, currentProjectId, currentUser]);

  // ── Render Guards ──────────────────────────────────────────────────────────
  if (authLoading) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="text-gray-400 text-sm font-medium animate-pulse tracking-widest uppercase">
          Cargando DanaWorks...
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return <LoginScreen onLogin={handleLogin} />;
  }

  // Clave provisoria: bloquea todo el acceso hasta que el usuario cambie su clave.
  // Cubre ambos caminos de entrada (login directo y restauración de sesión vía /api/me).
  if (currentUser.passwordTemporal) {
    return (
      <ForcePasswordChange
        currentUser={currentUser}
        onChanged={() => setCurrentUser({ ...currentUser, passwordTemporal: false })}
        onLogout={handleLogout}
      />
    );
  }

  return (
    <div className={`flex min-h-screen overflow-x-hidden ${darkMode ? 'dark' : ''}`}>
      {/* BUG 4: Draft navigation modal */}
      {pendingNavigation && (
        <div className="fixed inset-0 bg-black/50 z-[9998] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-8 space-y-6">
            <div>
              <h3 className="text-xl font-black text-gray-900 mb-2">¿Qué hacemos con esta cotización?</h3>
              <p className="text-gray-500 text-sm">
                {activeDraftId
                  ? 'Hay una cotización en progreso guardada como borrador.'
                  : 'Hay una cotización en progreso con datos sin guardar.'}
              </p>
            </div>
            <div className="space-y-3">
              <button
                onClick={() => { setCurrentView(pendingNavigation as typeof currentView); setPendingNavigation(null); }}
                className="w-full py-3 px-5 bg-blue-600 text-white font-bold rounded-xl hover:bg-blue-700 transition-all text-left">
                Conservar borrador
                <div className="text-xs font-normal opacity-80 mt-0.5">El borrador queda guardado para continuar después.</div>
              </button>
              <button
                onClick={async () => {
                  await descartarCotizacionEnCurso();
                  setCurrentView(pendingNavigation as typeof currentView);
                  setPendingNavigation(null);
                }}
                className="w-full py-3 px-5 bg-red-50 border border-red-100 text-red-600 font-bold rounded-xl hover:bg-red-100 transition-all text-left">
                Descartar y salir
                <div className="text-xs font-normal opacity-80 mt-0.5">El borrador se elimina permanentemente.</div>
              </button>
              <button
                onClick={() => setPendingNavigation(null)}
                className="w-full py-3 px-5 bg-gray-50 border border-gray-200 text-gray-600 font-bold rounded-xl hover:bg-gray-100 transition-all">
                Cancelar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Fix 1: Modal cambios sin guardar al navegar desde Sidebar o retroceder */}
      {pendingViewFromUnit && selectedUnit && (
        <div className="fixed inset-0 bg-black/50 z-[9997] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4">
            <h3 className="text-lg font-bold text-gray-900">Cambios sin guardar</h3>
            <p className="text-sm text-gray-600">
              Tienes cambios sin guardar en {selectedUnit.type} {selectedUnit.numero}. ¿Qué quieres hacer?
            </p>
            <div className="flex flex-col gap-2">
              <button
                onClick={() => {
                  unitDetailSaveRef.current?.();
                  setCurrentView(pendingViewFromUnit);
                  setSelectedUnit(null);
                  setUnitDetailHasChanges(false);
                  setPendingViewFromUnit(null);
                }}
                className="w-full py-2.5 bg-blue-600 text-white rounded-xl font-bold text-sm hover:bg-blue-700 transition-colors"
              >Guardar y salir</button>
              <button
                onClick={() => {
                  setCurrentView(pendingViewFromUnit);
                  setSelectedUnit(null);
                  setUnitDetailHasChanges(false);
                  setPendingViewFromUnit(null);
                }}
                className="w-full py-2.5 bg-red-50 text-red-600 rounded-xl font-bold text-sm hover:bg-red-100 transition-colors border border-red-200"
              >Descartar cambios</button>
              <button
                onClick={() => setPendingViewFromUnit(null)}
                className="w-full py-2.5 border border-gray-200 text-gray-500 rounded-xl font-bold text-sm hover:bg-gray-50 transition-colors"
              >Cancelar</button>
            </div>
          </div>
        </div>
      )}

      {/* Fix 1: Modal confirmación cambio de proyecto cuando Quoter tiene datos */}
      {pendingProjectId && (
        <div className="fixed inset-0 bg-black/50 z-[9999] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-8 space-y-6">
            <div>
              <h3 className="text-xl font-black text-gray-900 mb-2">¿Cambiar de proyecto?</h3>
              <p className="text-gray-500 text-sm">
                {activeDraftId
                  ? 'Hay una cotización en progreso guardada como borrador.'
                  : 'Hay una cotización en progreso con datos sin guardar.'}
              </p>
            </div>
            <div className="space-y-3">
              <button
                onClick={() => {
                  setCurrentProjectId(pendingProjectId);
                  setCurrentView('summary');
                  setSelectedUnit(null);
                  setPendingProjectId(null);
                }}
                className="w-full py-3 px-5 bg-blue-600 text-white font-bold rounded-xl hover:bg-blue-700 transition-all text-left">
                Cambiar de proyecto
                <div className="text-xs font-normal opacity-80 mt-0.5">El borrador queda guardado para continuar después.</div>
              </button>
              <button
                onClick={async () => {
                  await descartarCotizacionEnCurso();
                  setCurrentProjectId(pendingProjectId);
                  setCurrentView('summary');
                  setSelectedUnit(null);
                  setPendingProjectId(null);
                }}
                className="w-full py-3 px-5 bg-red-50 border border-red-100 text-red-600 font-bold rounded-xl hover:bg-red-100 transition-all text-left">
                Descartar borrador y cambiar
                <div className="text-xs font-normal opacity-80 mt-0.5">El borrador se elimina permanentemente.</div>
              </button>
              <button
                onClick={() => setPendingProjectId(null)}
                className="w-full py-3 px-5 bg-gray-50 border border-gray-200 text-gray-600 font-bold rounded-xl hover:bg-gray-100 transition-all">
                Cancelar
              </button>
            </div>
          </div>
        </div>
      )}

      <Sidebar
        currentView={currentView}
        onChangeView={handleChangeView}
        projects={projects}
        currentProjectId={currentProjectId}
        onSelectProject={handleSelectProject}
        currentUser={currentUser}
        unreadNotificationsCount={notifications.filter(n => !n.read).length}
        pendingApprovalsCount={pendingApprovalsCount}
        onLogout={handleLogout}
      />
      <MobileNav
        currentView={currentView}
        onChangeView={handleChangeView}
        projects={projects}
        currentProjectId={currentProjectId}
        onSelectProject={handleSelectProject}
        currentUser={currentUser}
        unreadNotificationsCount={notifications.filter(n => !n.read).length}
        pendingApprovalsCount={pendingApprovalsCount}
        onLogout={handleLogout}
      />
      
      <main className="flex-1 min-w-0 w-full md:ml-64 px-4 pt-[calc(3.75rem+env(safe-area-inset-top))] pb-[calc(5.25rem+env(safe-area-inset-bottom))] md:p-8 bg-gray-50 dark:bg-gray-900 min-h-screen overflow-auto">
        {/* Banner de solo lectura: una sola vez en el layout, no dentro de cada vista, para
            que nadie se pregunte por qué los botones no responden. */}
        {proyectoTerminado && (
          <div className="mb-6 flex flex-col sm:flex-row sm:items-center gap-3 bg-amber-50 border border-amber-200 text-amber-900 rounded-xl px-4 py-3">
            <Lock className="w-5 h-5 shrink-0 text-amber-600" />
            <div className="flex-1 text-sm">
              <span className="font-bold">Proyecto terminado</span> — solo consulta y descarga de reportes.
              {proyectoActual?.archivadoPor && (
                <span className="text-amber-700">
                  {' '}Cerrado por {proyectoActual.archivadoPor}
                  {proyectoActual.archivadoAt ? ` el ${new Date(proyectoActual.archivadoAt).toLocaleDateString('es-CL')}` : ''}.
                </span>
              )}
            </div>
            {/* Reabrir en dos pasos: este botón vive en el tope de TODAS las vistas mientras
                el proyecto está terminado, así que un clic suelto lo descongelaba sin
                que el usuario lo notara. */}
            {currentUser.role === 'Admin' && confirmandoReapertura && (
              <div className="shrink-0 flex items-center gap-2">
                <span className="text-xs text-amber-800">Volverá a admitir cambios.</span>
                <button
                  onClick={() => setConfirmandoReapertura(false)}
                  className="px-3 py-2 text-xs font-bold rounded-lg text-amber-800 hover:bg-amber-100 transition-colors"
                >
                  Cancelar
                </button>
                <button
                  onClick={() => { setConfirmandoReapertura(false); void reabrirProyectoActual(); }}
                  className="px-3 py-2 text-xs font-bold rounded-lg bg-amber-600 text-white hover:bg-amber-700 transition-colors flex items-center gap-2"
                >
                  <Unlock className="w-3.5 h-3.5" /> Sí, reabrir
                </button>
              </div>
            )}
            {currentUser.role === 'Admin' && !confirmandoReapertura && (
              <button
                onClick={() => setConfirmandoReapertura(true)}
                className="shrink-0 px-3 py-2 text-xs font-bold rounded-lg bg-white border border-amber-300 text-amber-800 hover:bg-amber-100 transition-colors flex items-center gap-2"
              >
                <Unlock className="w-3.5 h-3.5" /> Reabrir para editar
              </button>
            )}
          </div>
        )}
        {selectedUnit && renderView === 'inventory' ? (
          <UnitDetail
            unit={selectedUnit}
            client={clients.find(c => c.id === selectedUnit.clienteId)}
            onBack={() => { setSelectedUnit(null); setUnitDetailHasChanges(false); }}
            onUpdate={handleUpdateUnit}
            onPersistUnitSilently={persistUnitSilently}
            allUnits={currentProjectUnits}
            currentUser={currentUser}
            clients={clients}
            users={users}
            onSelectClient={(id) => { setExpandedClientId(id); setCurrentView('clients'); setSelectedUnit(null); setUnitDetailHasChanges(false); }}
            proyectoTerminado={proyectoTerminado}
            onUnidadesCorregidas={(parches: ParcheUnidad[]) => {
              const porId = new Map<string, ParcheUnidad>(parches.map(p => [p.id, p]));
              const aplicar = (u: RealEstateUnit) => { const p = porId.get(u.id); return p ? { ...u, ...p } : u; };
              setUnits(prev => prev.map(aplicar));
              setSelectedUnit(prev => prev && aplicar(prev));
            }}
            onAssignClient={handleAssignUnit}
            onUnassignClient={handleUnassignUnit}
            showToast={showToast}
            onUnsavedChangesUpdate={setUnitDetailHasChanges}
            saveRef={unitDetailSaveRef}
          />
        ) : (
          <>
            {renderView === 'summary' && (
              // key=currentProjectId: el cruce/período es estado local del componente: sin
              // remount al cambiar de proyecto (el selector vive afuera, en el Sidebar)
              // quedaría pegado un filtro que no tiene sentido para el proyecto nuevo.
              <SummaryDashboard key={currentProjectId} units={currentProjectUnits} onSelectUnit={handleSelectUnitFromClient} />
            )}
            {renderView === 'clients' && (
              <ClientList
                proyectoTerminado={proyectoTerminado}
                clients={currentProjectClients}
                units={currentProjectUnits}
                onAddClient={handleAddClient}
                onUpdateClient={handleUpdateClient}
                onUpdateUnit={handleUpdateUnit}
                onAssignUnit={handleAssignUnit}
                onProcessDesist={handleProcessDesist}
                currentUser={currentUser}
                users={users}
                onSelectUnit={handleSelectUnitFromClient}
                initialExpandedId={expandedClientId}
                showToast={showToast}
                projects={projects}
                currentProjectId={currentProjectId}
                onOpenDraft={(draftId: string) => {
                  setPendingOpenDraftId(draftId);
                  setCurrentView('quoter');
                }}
              />
            )}
            {renderView === 'inventory' && <UnitList
              proyectoTerminado={proyectoTerminado}
              units={currentProjectUnits}
              clients={currentProjectClients}
              currentUser={currentUser}
              onSelectUnit={setSelectedUnit}
              onReleaseUnit={(unitId) => setUnits(prev => prev.map(u => u.id === unitId ? {
                ...u,
                estado: 'Disponible' as const,
                clienteId: undefined,
                asignadoPor: undefined,
                fechaAsignacion: undefined,
                fechaReserva: undefined,
                fechaPromesa: undefined,
                fechaEscritura: undefined,
                descuentoPct: 0,
                reservaVendedorId: undefined,
                reservaExpira: undefined,
              } : u))}
              showToast={showToast}
            />}
            {renderView === 'prices' && <PriceManager units={currentProjectUnits} onUpdateUnit={handleUpdateUnit} currentUser={currentUser} onRefreshUnits={refreshUnits} proyectoTerminado={proyectoTerminado} />}
            {renderView === 'manage_projects' && (
              <React.Suspense fallback={<LazyFallback />}>
                <ProjectAdministration
                  projects={projects}
                  currentProjectId={currentProjectId}
                  onRefresh={refreshProjectsAndData}
                  onCreateProject={handleCreateProject}
                  showToast={showToast}
                  currentUser={currentUser}
                />
              </React.Suspense>
            )}
            {renderView === 'audit' && (
              <React.Suspense fallback={<LazyFallback />}>
                <AuditLogView />
              </React.Suspense>
            )}
            {renderView === 'settings' && <SettingsPanel currentUser={currentUser} users={users} onAddUser={u => setUsers(p => [...p, u])} onDeleteUser={id => setUsers(p => p.filter(u => u.id !== id))} onUpdateUser={u => setUsers(p => p.map(x => x.id === u.id ? u : x))} darkMode={darkMode} toggleDarkMode={() => setDarkMode(!darkMode)} />}
            {renderView === 'profile_admin' && (
              <React.Suspense fallback={<LazyFallback />}>
                <ProfileAdministration users={users} projects={projects} onAddUser={u => setUsers(p => [...p, u])} onUpdateUser={u => setUsers(p => p.map(x => x.id === u.id ? u : x))} onDeleteUser={id => setUsers(p => p.filter(u => u.id !== id))} currentUser={currentUser} showToast={showToast} />
              </React.Suspense>
            )}
            {renderView === 'notifications' && <NotificationsView
                notifications={notifications}
                onMarkAsRead={id => {
                  setNotifications(p => p.map(n => n.id === id ? { ...n, read: true } : n));
                }}
                onDelete={id => {
                  setNotifications(p => p.filter(n => n.id !== id));
                  const tok = localStorage.getItem('dw_token');
                  if (tok) fetch(`/api/notifications/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${tok}` } }).catch(() => {});
                }}
                onChangeView={v => setCurrentView(v as typeof currentView)}
                onMarkAllRead={() => {
                  const tok = localStorage.getItem('dw_token');
                  if (tok) fetch('/api/notifications/read-all', { method: 'POST', headers: { Authorization: `Bearer ${tok}` } }).catch(() => {});
                  setNotifications(p => p.map(n => ({ ...n, read: true })));
                }}
              />}
            {renderView === 'downloads' && (
              <React.Suspense fallback={<LazyFallback />}>
                <DownloadsView units={currentProjectUnits} clients={clients} project={projects.find(p => p.id === currentProjectId)} />
              </React.Suspense>
            )}
            {renderView === 'quoter' && (
              <React.Suspense fallback={
                <div className="flex items-center justify-center h-64 gap-3 text-gray-400">
                  <RefreshCw className="w-5 h-5 animate-spin" />
                  <span className="font-medium">Cargando Cotizador...</span>
                </div>
              }>
                <Quoter
                  proyectoTerminado={proyectoTerminado}
                  units={currentProjectUnits}
                  clients={clients}
                  projects={projects}
                  currentProjectId={currentProjectId}
                  currentUser={currentUser}
                  onDraftStateChange={handleDraftStateChange}
                  onDirtyStateChange={setQuoterDirty}
                  discardToken={discardToken}
                  openDraftId={pendingOpenDraftId}
                  onDraftOpened={() => setPendingOpenDraftId(null)}
                  onSaveProspect={(c, msg, _doc) => {
                    handleAddClient(c);
                    addAuditLog('Ventas', 'Cotización', c.nombre, msg);
                  }}
                />
              </React.Suspense>
            )}
            {renderView === 'gestion' && (
              <React.Suspense fallback={<LazyFallback />}>
                <ProjectManagementView units={currentProjectUnits} clients={currentProjectClients} projectId={currentProjectId} projectName={proyectoActual?.nombre} terminado={!!proyectoActual?.archivado} onSelectUnit={handleSelectUnitFromClient} showToast={showToast} />
              </React.Suspense>
            )}
            {renderView === 'approvals' && (
              <React.Suspense fallback={<LazyFallback />}>
                <ApprovalsView currentUser={currentUser} onUnidadesCambiadas={refreshUnits} />
              </React.Suspense>
            )}
            {renderView === 'performance' && (
              <React.Suspense fallback={<LazyFallback />}>
                <SalesPerformanceView
                  currentUser={currentUser}
                  units={units}
                  clients={clients}
                  users={users}
                  projects={projects}
                  currentProjectId={currentProjectId}
                  onSelectUnit={handleSelectUnitFromClient}
                />
              </React.Suspense>
            )}
          </>
        )}
      </main>

      {/* Toast notifications */}
      <ToastContainer toasts={toasts} onRemove={removeToast} />

      {process.env.NODE_ENV === 'development' && (
      // En móvil va sobre la barra de navegación inferior (MobileNav): a bottom-6 tapaba "Más".
      <div className="fixed bottom-24 md:bottom-6 right-6 z-[9999] flex flex-col items-end">
          {isSimulatorExpanded ? (
              <div className="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-2xl shadow-2xl overflow-hidden mb-3 animate-in slide-in-from-bottom-2 duration-200 w-64">
                  <div className="bg-gray-900 text-white p-4 flex justify-between items-center">
                      <div className="flex items-center gap-2">
                          <Shield className="w-4 h-4 text-purple-400" />
                          <span className="text-xs font-black uppercase tracking-widest">Simulador UX</span>
                      </div>
                      <button onClick={() => setIsSimulatorExpanded(false)} className="hover:bg-white/10 p-1 rounded-lg">
                          <ChevronDown className="w-4 h-4" />
                      </button>
                  </div>
                  <div className="p-2 space-y-1">
                      {users.map(user => (
                          <button
                              key={user.id}
                              onClick={() => {
                                  setCurrentUser(user);
                                  setIsSimulatorExpanded(false);
                              }}
                              className={`w-full flex items-center gap-3 p-3 rounded-xl transition-all ${currentUser.id === user.id ? 'bg-blue-50 dark:bg-blue-900/30 border border-blue-100 dark:border-blue-800' : 'hover:bg-gray-50 dark:hover:bg-gray-700/50'}`}
                          >
                              <div className={`w-8 h-8 rounded-full flex items-center justify-center font-bold text-xs ${currentUser.id === user.id ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-500'}`}>
                                  {user.name.charAt(0)}
                              </div>
                              <div className="text-left overflow-hidden">
                                  <div className={`text-xs font-bold truncate ${currentUser.id === user.id ? 'text-blue-700 dark:text-blue-300' : 'text-gray-700 dark:text-gray-200'}`}>{user.name}</div>
                                  <div className="text-[10px] text-gray-400 font-bold uppercase tracking-tighter">{user.role}</div>
                              </div>
                          </button>
                      ))}
                  </div>
                  <div className="bg-gray-50 dark:bg-gray-900/50 p-3 text-center border-t border-gray-100 dark:border-gray-700">
                      <p className="text-[9px] text-gray-400 font-bold italic uppercase tracking-tighter">Útil para validar visibilidad de prospectos</p>
                  </div>
              </div>
          ) : (
              <button 
                  onClick={() => setIsSimulatorExpanded(true)}
                  className="bg-gray-900 hover:bg-black text-white p-4 rounded-full shadow-2xl flex items-center gap-3 transition-all hover:scale-105 active:scale-95 group"
              >
                  <div className="flex -space-x-2">
                      <div className="w-6 h-6 rounded-full bg-blue-500 border-2 border-gray-900 flex items-center justify-center text-[10px] font-black">A</div>
                      <div className="w-6 h-6 rounded-full bg-purple-500 border-2 border-gray-900 flex items-center justify-center text-[10px] font-black">V</div>
                  </div>
                  <span className="text-xs font-black uppercase tracking-widest hidden group-hover:block animate-in fade-in slide-in-from-right-1">Cambiar Rol</span>
                  <ChevronUp className="w-4 h-4 text-gray-400" />
              </button>
          )}
      </div>
      )}
    </div>
  );
};

export default App;