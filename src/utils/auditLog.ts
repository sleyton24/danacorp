import { AuditLogEntry } from '../types';

/** Fila tal como la devuelve GET /api/audit-logs (tabla audit_logs). */
export interface AuditLogRow {
  id: string;
  user_id: string;
  user_name: string | null;
  user_role: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  description: string | null;
  created_at: string;
}

// Los registros que escribe el servidor usan el tipo de entidad en inglés como sección.
const SECCION_POR_ENTIDAD: Record<string, string> = {
  Unit: 'Inventario',
  Client: 'Clientes',
  Discount: 'Descuentos',
  Quotation: 'Ventas',
  Project: 'Proyectos',
  Auth: 'Acceso',
  User: 'Usuarios',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Convierte una fila de audit_logs al formato de la vista Bitácora.
 * - Acciones del frontend vienen como "Sección:Acción" (allowlist de POST /api/audit-logs).
 * - Acciones del servidor vienen como "Acción" + entity_type ('Unit', 'Discount', ...).
 * Un entity_id con forma de UUID no le dice nada al usuario, así que no se muestra como objetivo.
 */
export function mapAuditLogRow(row: AuditLogRow): AuditLogEntry {
  const sep = row.action.indexOf(':');
  const section = sep > 0
    ? row.action.slice(0, sep)
    : (row.entity_type ? (SECCION_POR_ENTIDAD[row.entity_type] ?? row.entity_type) : 'Sistema');
  const action = sep > 0 ? row.action.slice(sep + 1) : row.action;
  const target = row.entity_id && !UUID_RE.test(row.entity_id) ? row.entity_id : undefined;
  return {
    id: row.id,
    timestamp: row.created_at,
    userId: row.user_id,
    userName: row.user_name || '—',
    section,
    action,
    target,
    details: row.description || '',
  };
}
