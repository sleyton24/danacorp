/**
 * Estado de bloqueo de unidades secundarias (bodegas y estacionamientos).
 *
 * Convención: los estados comerciales del repo van en masculino (Disponible,
 * Reservado, Promesado, Escriturado). El bloqueo usa `Bloqueado`.
 *
 * Una unidad Bloqueada no se cotiza, no se asigna y no se vincula a un
 * departamento. Los vínculos ya existentes no se tocan: si una bodega o
 * estacionamiento está asociado a un depto, hereda el estado del padre y el
 * script de bloqueo la deja intacta.
 */

export const ESTADO_BLOQUEADO = 'Bloqueado';

export const ESTADOS_OFERTABLES = ['Disponible', 'Libre Asignación'] as const;

export const TIPOS_SECUNDARIOS = ['Bodega', 'Estacionamiento'] as const;

export const ESTADOS_COMERCIALES_TOMADOS = ['Reservado', 'Promesado', 'Escriturado', 'Asignado'] as const;

export function estaBloqueada(estado: string | null | undefined): boolean {
  return estado === ESTADO_BLOQUEADO;
}

export function esOfertable(estado: string | null | undefined): boolean {
  return (ESTADOS_OFERTABLES as readonly string[]).includes(estado ?? '');
}

export function esUnidadSecundaria(type: string | null | undefined): boolean {
  return (TIPOS_SECUNDARIOS as readonly string[]).includes(type ?? '');
}

export function puedeGestionarBloqueo(role: string | null | undefined): boolean {
  return role === 'Admin' || role === 'Supervisor';
}

/** Estado al que vuelve una secundaria al desbloquearla. */
export function estadoAlDesbloquear(type: string): string {
  return esUnidadSecundaria(type) ? 'Libre Asignación' : 'Disponible';
}

export interface UnidadParaBloqueo {
  id: string;
  type: string;
  numero: string;
  estado: string;
  clienteId?: string | null;
  bodegas?: string[];
  estacionamientos?: string[];
}

export type MotivoOmisionBloqueo =
  | 'no-secundaria'
  | 'ya-bloqueada'
  | 'con-cliente'
  | 'estado-tomado'
  | 'vinculada'
  | 'estado-no-disponible';

export interface ClasificacionBloqueo {
  aBloquear: UnidadParaBloqueo[];
  omitidas: Array<UnidadParaBloqueo & { motivo: MotivoOmisionBloqueo; detalle: string }>;
}

const claveSecundaria = (type: string, numero: string) => `${type}:${String(numero).trim()}`;

/** Números de bodega/estacionamiento declarados en los departamentos del proyecto. */
export function secundariasVinculadas(unidades: UnidadParaBloqueo[]): Set<string> {
  const vinculadas = new Set<string>();
  for (const u of unidades) {
    if (u.type !== 'Departamento') continue;
    for (const n of u.bodegas ?? []) vinculadas.add(claveSecundaria('Bodega', n));
    for (const n of u.estacionamientos ?? []) vinculadas.add(claveSecundaria('Estacionamiento', n));
  }
  return vinculadas;
}

/**
 * Decide qué secundarias pasar a Bloqueado. No altera vendidas, reservadas,
 * promesadas, asignadas ni las que siguen vinculadas a un departamento.
 */
export function clasificarSecundariasParaBloqueo(unidades: UnidadParaBloqueo[]): ClasificacionBloqueo {
  const vinculadas = secundariasVinculadas(unidades);
  const aBloquear: UnidadParaBloqueo[] = [];
  const omitidas: ClasificacionBloqueo['omitidas'] = [];

  for (const u of unidades) {
    if (!esUnidadSecundaria(u.type)) {
      omitidas.push({ ...u, motivo: 'no-secundaria', detalle: 'No es bodega ni estacionamiento' });
      continue;
    }
    if (estaBloqueada(u.estado)) {
      omitidas.push({ ...u, motivo: 'ya-bloqueada', detalle: 'Ya está Bloqueado' });
      continue;
    }
    if (u.clienteId) {
      omitidas.push({ ...u, motivo: 'con-cliente', detalle: `Tiene cliente asignado (${u.estado})` });
      continue;
    }
    if ((ESTADOS_COMERCIALES_TOMADOS as readonly string[]).includes(u.estado)) {
      omitidas.push({ ...u, motivo: 'estado-tomado', detalle: `Estado ${u.estado}` });
      continue;
    }
    if (vinculadas.has(claveSecundaria(u.type, u.numero))) {
      omitidas.push({ ...u, motivo: 'vinculada', detalle: 'Sigue vinculada a un departamento' });
      continue;
    }
    if (!esOfertable(u.estado)) {
      omitidas.push({ ...u, motivo: 'estado-no-disponible', detalle: `Estado ${u.estado} no es ofertable` });
      continue;
    }
    aBloquear.push(u);
  }

  const orden = (a: UnidadParaBloqueo, b: UnidadParaBloqueo) =>
    a.type.localeCompare(b.type) || a.numero.localeCompare(b.numero, undefined, { numeric: true });
  aBloquear.sort(orden);
  omitidas.sort(orden);
  return { aBloquear, omitidas };
}

export function mensajeUnidadBloqueada(type: string, numero: string): string {
  return `${type} ${numero} está bloqueada y no se puede cotizar, asignar ni vincular.`;
}

export function parsearArregloSeguro(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  try {
    const p = JSON.parse((v as string) || '[]');
    return Array.isArray(p) ? p.map(String) : [];
  } catch {
    return [];
  }
}
