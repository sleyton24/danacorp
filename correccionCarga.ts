/**
 * Corrección de unidades mal cargadas en la carga de modelos: datos de programa
 * (superficie, piso, dormitorios…) y vínculos bodega/estacionamiento → departamento.
 *
 * Funciones puras: server.ts las usa en PATCH /api/units/:id/carga, en el PATCH normal
 * (validación de vínculos) y en la reimportación por Excel; los tests las cubren sin BD.
 *
 * Reglas de negocio (decididas el 2026-11-03):
 * - Solo Admin corrige datos de carga.
 * - Los vínculos de un departamento Promesado o Escriturado NO se pueden cambiar.
 * - La reimportación por Excel solo se habilita con el proyecto 100% limpio: sin clientes,
 *   sin unidades vendidas/asignadas a cliente y sin cotizaciones ni solicitudes.
 */

export type TipoUnidad = 'Departamento' | 'Bodega' | 'Estacionamiento';

/** Lo mínimo de una unidad que necesitan las validaciones (camelCase, ya parseado). */
export interface UnidadCarga {
  id: string;
  type: string;
  numero: string;
  estado: string;
  clienteId?: string | null;
  bodegas: string[];
  estacionamientos: string[];
}

export interface Vinculos {
  bodegas: string[];
  estacionamientos: string[];
}

export interface CambioCampo {
  campo: string;
  antes: unknown;
  despues: unknown;
}

/** Campo JS → columna SQL de los datos de programa corregibles. */
export const CAMPOS_PROGRAMA: Record<string, string> = {
  superficie: 'superficie',
  terraza: 'terraza',
  piso: 'piso',
  orientacion: 'orientacion',
  dormitorios: 'dormitorios',
  banos: 'banos',
};
// `observaciones` (la columna "Atributo" de la plantilla) queda fuera a propósito: en la
// ficha funciona como bitácora y el sistema le antepone registros; pisarla los borraría.

/** Estados del departamento en los que sus vínculos quedan bloqueados. */
export const ESTADOS_VINCULOS_BLOQUEADOS = ['Promesado', 'Escriturado'];

/** Estados comerciales: una unidad en uno de ellos ya está vendida/tomada. */
const ESTADOS_COMERCIALES = ['Reservado', 'Promesado', 'Escriturado'];

export const parsearArreglo = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String);
  try { const p = JSON.parse((v as string) || '[]'); return Array.isArray(p) ? p.map(String) : []; } catch { return []; }
};

/** Fila de BD (snake_case) → UnidadCarga. */
export const unidadDesdeFila = (r: Record<string, unknown>): UnidadCarga => ({
  id: r.id as string,
  type: r.type as string,
  numero: String(r.numero),
  estado: r.estado as string,
  clienteId: (r.cliente_id as string | null) ?? null,
  bodegas: parsearArreglo(r.bodegas),
  estacionamientos: parsearArreglo(r.estacionamientos),
});

const limpiarLista = (lista: unknown): string[] =>
  (Array.isArray(lista) ? lista : []).map(x => String(x).trim()).filter(x => x !== '' && x !== '-');

const mismoConjunto = (a: string[], b: string[]) => {
  const sa = new Set(a), sb = new Set(b);
  return sa.size === sb.size && [...sa].every(x => sb.has(x));
};

export function vinculosCambiaron(antes: Vinculos, despues: Vinculos): boolean {
  return !mismoConjunto(antes.bodegas, despues.bodegas)
    || !mismoConjunto(antes.estacionamientos, despues.estacionamientos);
}

const arregloDelTipo = (u: Vinculos, tipo: 'Bodega' | 'Estacionamiento') =>
  tipo === 'Bodega' ? u.bodegas : u.estacionamientos;

/**
 * Valida el cambio de vínculos de un departamento contra las unidades del proyecto.
 * Devuelve la lista de errores (vacía = válido). Solo se validan los números AGREGADOS:
 * quitar un vínculo siempre se permite (salvo estado bloqueado), justamente para poder
 * sacar uno mal cargado aunque la unidad referida ni siquiera exista.
 */
export function validarCambioVinculos(
  depto: UnidadCarga,
  nuevos: Vinculos,
  unidadesProyecto: UnidadCarga[],
): string[] {
  const errores: string[] = [];
  if (!vinculosCambiaron(depto, nuevos)) return errores;

  if (depto.type !== 'Departamento') {
    return ['Solo un departamento puede tener bodegas o estacionamientos vinculados.'];
  }
  if (ESTADOS_VINCULOS_BLOQUEADOS.includes(depto.estado)) {
    return [`Los vínculos de un departamento ${depto.estado} no se pueden modificar.`];
  }

  for (const tipo of ['Estacionamiento', 'Bodega'] as const) {
    const lista = arregloDelTipo(nuevos, tipo);
    const actuales = arregloDelTipo(depto, tipo);
    const vistos = new Set<string>();
    for (const numero of lista) {
      if (vistos.has(numero)) { errores.push(`${tipo} ${numero} está repetido.`); continue; }
      vistos.add(numero);
      if (actuales.includes(numero)) continue; // ya estaba: no es un alta

      const unidad = unidadesProyecto.find(u => u.type === tipo && u.numero === numero);
      if (!unidad) { errores.push(`${tipo} ${numero} no existe en el proyecto.`); continue; }
      const otroDepto = unidadesProyecto.find(d =>
        d.type === 'Departamento' && d.id !== depto.id && arregloDelTipo(d, tipo).includes(numero));
      if (otroDepto) { errores.push(`${tipo} ${numero} ya está vinculado al Depto ${otroDepto.numero}.`); continue; }
      if (unidad.estado === 'Bloqueado') {
        errores.push(`${tipo} ${numero} está bloqueado y no se puede vincular.`);
        continue;
      }
      if (unidad.clienteId || ESTADOS_COMERCIALES.includes(unidad.estado)) {
        errores.push(`${tipo} ${numero} está vendido por separado (${unidad.estado}).`);
      }
    }
  }
  return errores;
}

/**
 * Bodegas/estacionamientos que dejan de estar vinculados y quedaron con estado
 * 'Asignado': vuelven a 'Libre Asignación', porque el selector de vínculos solo ofrece
 * unidades Disponibles o en Libre Asignación — si no, nunca se podrían volver a asignar.
 */
export function unidadesALiberar(
  antes: Vinculos,
  despues: Vinculos,
  unidadesProyecto: UnidadCarga[],
): string[] {
  const ids: string[] = [];
  for (const tipo of ['Estacionamiento', 'Bodega'] as const) {
    const quedan = new Set(arregloDelTipo(despues, tipo));
    for (const numero of arregloDelTipo(antes, tipo)) {
      if (quedan.has(numero)) continue;
      const u = unidadesProyecto.find(x => x.type === tipo && x.numero === numero);
      if (u && u.estado === 'Asignado') ids.push(u.id);
    }
  }
  return ids;
}

// ── Datos de programa ─────────────────────────────────────────────────────────

/** Trunca (no redondea) a 2 decimales; misma regla que la carga de modelos. */
export const truncar2Decimales = (n: number): number => {
  if (!Number.isFinite(n)) return n;
  return Math.trunc(Math.round(n * 100 * 1e6) / 1e6) / 100;
};

const vacio = (v: unknown) => v === undefined || v === null || String(v).trim() === '';

const aNumero = (v: unknown): number => typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.'));

/**
 * Normaliza los datos de programa presentes en `entrada`. Las claves ausentes no se
 * tocan; un valor vacío deja el campo en null. Devuelve valores listos para la BD.
 */
export function normalizarPrograma(entrada: Record<string, unknown>): { valores: Record<string, unknown>; errores: string[] } {
  const valores: Record<string, unknown> = {};
  const errores: string[] = [];
  for (const campo of Object.keys(CAMPOS_PROGRAMA)) {
    if (!(campo in entrada)) continue;
    const v = entrada[campo];
    if (vacio(v)) { valores[campo] = null; continue; }
    switch (campo) {
      case 'superficie':
      case 'terraza': {
        const n = aNumero(v);
        if (!Number.isFinite(n) || n < 0) errores.push(`${campo}: debe ser un número mayor o igual a 0.`);
        else valores[campo] = truncar2Decimales(n);
        break;
      }
      case 'piso':
      case 'dormitorios':
      case 'banos': {
        const n = aNumero(v);
        if (!Number.isInteger(n)) errores.push(`${campo}: debe ser un número entero.`);
        else if (campo !== 'piso' && n < 0) errores.push(`${campo}: no puede ser negativo.`);
        else valores[campo] = n;
        break;
      }
      default:
        valores[campo] = String(v).trim();
    }
  }
  return { valores, errores };
}

/** Campos que efectivamente cambian (null y undefined cuentan como lo mismo). */
export function diferencias(antes: Record<string, unknown>, despues: Record<string, unknown>): CambioCampo[] {
  const norm = (x: unknown) => (x === undefined ? null : x);
  return Object.keys(despues)
    .filter(c => JSON.stringify(norm(antes[c])) !== JSON.stringify(norm(despues[c])))
    .map(c => ({ campo: c, antes: norm(antes[c]), despues: norm(despues[c]) }));
}

// ── Reimportación por Excel ───────────────────────────────────────────────────

export interface ConteosLimpieza {
  clientes: number;
  unidadesConCliente: number;
  unidadesVendidas: number;
  cotizaciones: number;
  solicitudesDescuento: number;
  solicitudesAprobacion: number;
}

/** Motivos por los que el proyecto NO está limpio (vacío = se puede reimportar). */
export function motivosNoLimpio(c: ConteosLimpieza): string[] {
  const m: string[] = [];
  if (c.clientes > 0) m.push(`${c.clientes} cliente(s) registrados en el proyecto`);
  if (c.unidadesConCliente > 0) m.push(`${c.unidadesConCliente} unidad(es) con cliente asignado`);
  if (c.unidadesVendidas > 0) m.push(`${c.unidadesVendidas} unidad(es) reservadas, promesadas o escrituradas`);
  if (c.cotizaciones > 0) m.push(`${c.cotizaciones} cotización(es)`);
  if (c.solicitudesDescuento > 0) m.push(`${c.solicitudesDescuento} solicitud(es) de descuento`);
  if (c.solicitudesAprobacion > 0) m.push(`${c.solicitudesAprobacion} solicitud(es) de aprobación`);
  return m;
}

/** Una fila del Excel ya interpretada (misma plantilla que la carga de modelos). */
export interface FilaReimportacion {
  type: string;
  numero: string;
  precioLista?: number;
  superficie?: unknown;
  terraza?: unknown;
  piso?: unknown;
  orientacion?: unknown;
  dormitorios?: unknown;
  banos?: unknown;
  bodegas?: unknown;
  estacionamientos?: unknown;
}

export interface CambioReimportacion {
  unitId: string;
  type: string;
  numero: string;
  cambios: CambioCampo[];
  /** Valores finales de los campos que cambian (claves JS), para aplicar. */
  valores: Record<string, unknown>;
}

export interface PlanReimportacion {
  cambios: CambioReimportacion[];
  errores: string[];
  /** Unidades del proyecto que no vienen en el Excel (no se tocan). */
  noIncluidas: number;
  /** Ids de bodegas/estacionamientos 'Asignado' que quedan sin departamento. */
  liberadas: string[];
}

/**
 * Compara el Excel contra las unidades del proyecto y arma el plan de cambios. No crea
 * ni borra unidades: cada fila tiene que existir (mismo tipo y número). Para una fila
 * del Excel, el resultado es el mismo que habría dejado la carga de modelos: celda vacía
 * = sin dato, y las columnas Est./Bodega reemplazan los vínculos completos.
 */
export function planificarReimportacion(
  filas: FilaReimportacion[],
  unidades: Array<UnidadCarga & Record<string, unknown>>,
): PlanReimportacion {
  const errores: string[] = [];
  const cambios: CambioReimportacion[] = [];
  const vistas = new Set<string>();
  const vinculosFinales = new Map<string, Vinculos>(); // id depto → vínculos resultantes

  for (const fila of filas) {
    const clave = `${fila.type}:${fila.numero}`;
    if (vistas.has(clave)) { errores.push(`${fila.type} ${fila.numero} aparece más de una vez en el Excel.`); continue; }
    vistas.add(clave);

    const unidad = unidades.find(u => u.type === fila.type && u.numero === fila.numero);
    if (!unidad) { errores.push(`${fila.type} ${fila.numero} no existe en el proyecto (la reimportación no crea unidades).`); continue; }

    const { precioLista, bodegas, estacionamientos } = fila;
    const programa = Object.fromEntries(Object.keys(CAMPOS_PROGRAMA).map(c => [c, (fila as unknown as Record<string, unknown>)[c]]));
    const { valores, errores: errPrograma } = normalizarPrograma(programa);
    errores.push(...errPrograma.map(e => `${fila.type} ${fila.numero} — ${e}`));

    const despues: Record<string, unknown> = { ...valores };
    if (precioLista !== undefined) {
      if (!Number.isFinite(precioLista) || precioLista <= 0) errores.push(`${fila.type} ${fila.numero} — precio lista inválido.`);
      else despues.precioLista = precioLista;
    }
    if (unidad.type === 'Departamento') {
      const v = { bodegas: limpiarLista(bodegas), estacionamientos: limpiarLista(estacionamientos) };
      vinculosFinales.set(unidad.id, v);
      if (vinculosCambiaron(unidad, v)) { despues.bodegas = v.bodegas; despues.estacionamientos = v.estacionamientos; }
    }

    const dif = diferencias(unidad, despues);
    if (dif.length > 0) {
      cambios.push({
        unitId: unidad.id, type: unidad.type, numero: unidad.numero, cambios: dif,
        valores: Object.fromEntries(dif.map(d => [d.campo, d.despues])),
      });
    }
  }

  // Estado final de vínculos de TODO el proyecto (deptos fuera del Excel conservan los suyos).
  const deptos = unidades.filter(u => u.type === 'Departamento');
  const finales = deptos.map(d => ({ depto: d, v: vinculosFinales.get(d.id) ?? { bodegas: d.bodegas, estacionamientos: d.estacionamientos } }));
  for (const tipo of ['Estacionamiento', 'Bodega'] as const) {
    const duenio = new Map<string, string>();
    for (const { depto, v } of finales) {
      for (const numero of arregloDelTipo(v, tipo)) {
        if (!unidades.some(u => u.type === tipo && u.numero === numero)) {
          errores.push(`Depto ${depto.numero}: ${tipo} ${numero} no existe en el proyecto.`);
        }
        const previo = duenio.get(numero);
        if (previo !== undefined) errores.push(`${tipo} ${numero} queda vinculado a los Deptos ${previo} y ${depto.numero}.`);
        else duenio.set(numero, depto.numero);
      }
    }
  }

  // Una unidad que sale de un depto pero entra a otro no se libera.
  const vinculadasAlFinal = new Set(finales.flatMap(({ v }) => [
    ...v.bodegas.map(n => `Bodega:${n}`), ...v.estacionamientos.map(n => `Estacionamiento:${n}`),
  ]));
  const liberadas = finales
    .flatMap(({ depto, v }) => unidadesALiberar(depto, v, unidades))
    .filter(id => { const u = unidades.find(x => x.id === id)!; return !vinculadasAlFinal.has(`${u.type}:${u.numero}`); });
  return {
    cambios,
    errores: [...new Set(errores)],
    noIncluidas: unidades.filter(u => !vistas.has(`${u.type}:${u.numero}`)).length,
    liberadas,
  };
}
