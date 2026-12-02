import type { User } from '../types';

/**
 * Quiénes pueden ser "ejecutivo" de un cliente o de una unidad, para los selectores de la UI.
 * Lógica pura (sin React) para poder testearla.
 */

/**
 * Ejecutivos para el combo de una unidad: rol Ventas + quienes tienen "Recibe leads"
 * (hoy son Supervisores/JefeSala, no Ventas). Solo cuentas activas. Admin y Supervisor
 * operan todos los proyectos; JefeSala/Ventas, solo los suyos. Si nadie calza con el
 * proyecto se ofrece la lista completa (comportamiento previo). El ejecutivo ya asignado
 * siempre aparece, para que el selector no lo muestre vacío.
 */
export function ejecutivosParaUnidad(users: User[], projectId: string, ejecutivoActualId?: string): User[] {
  const base = users.filter(u => u.activo !== false && (u.role === 'Ventas' || u.recibeLeads === true));
  const delProyecto = base.filter(u =>
    u.role === 'Admin' || u.role === 'Supervisor' || (u.assignedProjectIds ?? []).includes(projectId));
  const lista = delProyecto.length > 0 ? delProyecto : base;
  const actual = ejecutivoActualId ? users.find(u => u.id === ejecutivoActualId) : undefined;
  return actual && !lista.some(u => u.id === actual.id) ? [...lista, actual] : lista;
}

/**
 * Destinos de una reasignación de cliente: usuarios activos, no de solo lectura y con
 * acceso al proyecto del cliente, separados en "reciben leads" y "otros". El ejecutivo
 * actual (aunque ya no cumpla) queda en el primer grupo para que el selector lo muestre.
 */
export function opcionesReasignacion(
  users: User[],
  cliente: { projectId: string; ejecutivoId?: string },
): { reciben: User[]; otros: User[] } {
  const elegibles = users.filter(u =>
    u.id === cliente.ejecutivoId ||
    (u.activo !== false && u.role !== 'Lectura' &&
      (u.role === 'Admin' || u.role === 'Supervisor' || (u.assignedProjectIds ?? []).includes(cliente.projectId))));
  return {
    reciben: elegibles.filter(u => u.recibeLeads === true || u.id === cliente.ejecutivoId),
    otros: elegibles.filter(u => u.recibeLeads !== true && u.id !== cliente.ejecutivoId),
  };
}
