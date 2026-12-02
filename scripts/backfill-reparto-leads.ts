/**
 * Backfill del reparto de leads web: asigna ejecutivo a los leads del formulario que
 * quedaron SIN ejecutivo (p. ej. los 3 de AMU 253 del 1-dic-2026), usando el mismo turno
 * por menor carga que los leads nuevos (leadAssignment.ts).
 *
 * POR DEFECTO ES UN ENSAYO (dry-run): corre todo dentro de una transacción que termina en
 * ROLLBACK, imprime a quién le tocaría cada lead y no escribe nada.
 *
 * Uso (desde /var/www/danacorp, con el .env del servidor):
 *   npx tsx scripts/backfill-reparto-leads.ts                       # ensayo, proyecto AMU 253
 *   npx tsx scripts/backfill-reparto-leads.ts --apply               # escribe (una sola transacción)
 *   npx tsx scripts/backfill-reparto-leads.ts --apply --email       # además manda el correo al ejecutivo
 *   npx tsx scripts/backfill-reparto-leads.ts --desde=2026-12-01    # solo leads desde esa fecha (hora de Chile)
 *   npx tsx scripts/backfill-reparto-leads.ts --project=<id>        # otro proyecto
 *
 * Seguridad:
 *  - Solo toca clientes que vienen de leads_web, del proyecto indicado y SIN ejecutivo. No
 *    reasigna a nadie que ya tenga ejecutivo.
 *  - Se niega a correr sobre SV155. Respeta LEADS_ASSIGN_EXCLUDE_PROJECT_IDS.
 *  - Si el pool está vacío (nadie con recibe_leads) termina sin cambiar nada.
 *  - La notificación en la app se crea al aplicar; el correo solo con --email.
 */
import { pathToFileURL } from 'url';
import { db, pool, withTx, withTxRollback, type Db } from '../db';
import {
  elegirEjecutivoPorTurno, entradaHistorialAsignacion, agregarAlHistorial, poolDelProyecto,
  notificarAsignacionesEnApp, enviarCorreosAsignacion, ensureLeadAssignmentSchema,
  type AsignacionLead, type Ejecutivo,
} from '../leadAssignment';
import { AMU_253_PROJECT_ID } from '../leadsAmunategui';

export const SV155_PROJECT_ID = '5abd7eaf-4d2b-4e80-8112-c5034db4579d';

export type OpcionesBackfill = {
  apply?: boolean;
  email?: boolean;
  projectId?: string;
  /** AAAA-MM-DD en hora de Chile: solo leads creados desde ese día (inclusive). */
  desde?: string;
};

export type ResultadoBackfill = {
  projectId: string;
  proyecto: string;
  aplicado: boolean;
  pool: Array<{ id: string; name: string; email: string; carga: number }>;
  asignaciones: Array<{ clientId: string; nombre: string; ejecutivoId: string; ejecutivo: string }>;
  sinPool: boolean;
  candidatos: number;
};

async function correr(tx: Db, projectId: string, proyecto: string, desde?: string): Promise<{
  pool: ResultadoBackfill['pool'];
  asignadas: AsignacionLead[];
  candidatos: number;
}> {
  const pool0 = await poolDelProyecto(tx, projectId);
  const filtroDesde = desde ? `AND l.created_at >= (?::date)::timestamp AT TIME ZONE 'America/Santiago'` : '';
  const params: unknown[] = [projectId, projectId];
  if (desde) params.push(desde);
  const candidatos = await tx.prepare(`
    SELECT c.id, c.nombre, c.email, c.telefono, c.rut, c.historial, MIN(l.created_at) AS primero,
           MIN(l.tipologia) AS tipologia, MIN(l.mensaje) AS mensaje
      FROM leads_web l
      JOIN clients c ON c.id = l.client_id
     WHERE l.project_id = ?
       AND c.project_id = ?
       AND (c.ejecutivo_id IS NULL OR btrim(c.ejecutivo_id) = '')
       ${filtroDesde}
     GROUP BY c.id, c.nombre, c.email, c.telefono, c.rut, c.historial
     ORDER BY primero ASC, c.id ASC
  `).all(...params) as Array<Record<string, unknown>>;

  const asignadas: AsignacionLead[] = [];
  for (const cand of candidatos) {
    const ej = await elegirEjecutivoPorTurno(tx, projectId);
    if (!ej) break; // pool vacío: nada que asignar
    const historial = agregarAlHistorial(cand.historial as string | null, entradaHistorialAsignacion(ej, 'Sistema (backfill)'));
    const r = await tx.prepare(`
      UPDATE clients SET ejecutivo_id = ?, historial = ?, updated_at = ?
       WHERE id = ? AND (ejecutivo_id IS NULL OR btrim(ejecutivo_id) = '')
    `).run(ej.id, historial, new Date().toISOString(), cand.id);
    if (r.changes === 0) continue;
    asignadas.push({
      ejecutivo: ej, clientId: cand.id as string, nombre: cand.nombre as string,
      proyectoId: projectId, proyecto,
      email: cand.email as string, telefono: cand.telefono as string, rut: cand.rut as string,
      tipologia: (cand.tipologia as string | null) ?? null, mensaje: (cand.mensaje as string | null) ?? null,
      canal: 'Web (formulario)',
    });
  }
  return { pool: pool0, asignadas, candidatos: candidatos.length };
}

export async function ejecutarBackfill(opts: OpcionesBackfill = {}): Promise<ResultadoBackfill> {
  const projectId = opts.projectId || AMU_253_PROJECT_ID;
  if (projectId === SV155_PROJECT_ID) {
    throw new Error('Este script no se corre sobre SV155.');
  }
  await ensureLeadAssignmentSchema();
  const proy = await db.prepare('SELECT nombre FROM projects WHERE id = ?').get(projectId) as { nombre: string } | undefined;
  if (!proy) throw new Error(`El proyecto ${projectId} no existe.`);

  const ejecutar = opts.apply ? withTx : withTxRollback;
  const r = await ejecutar((tx) => correr(tx, projectId, proy.nombre, opts.desde));

  if (opts.apply && r.asignadas.length > 0) {
    await notificarAsignacionesEnApp(r.asignadas);
    if (opts.email) await enviarCorreosAsignacion(r.asignadas);
  }
  return {
    projectId,
    proyecto: proy.nombre,
    aplicado: !!opts.apply,
    pool: r.pool,
    asignaciones: r.asignadas.map(a => ({
      clientId: a.clientId, nombre: a.nombre, ejecutivoId: (a.ejecutivo as Ejecutivo).id, ejecutivo: a.ejecutivo.name,
    })),
    sinPool: r.pool.length === 0,
    candidatos: r.candidatos,
  };
}

function leerArgs(argv: string[]): OpcionesBackfill {
  const o: OpcionesBackfill = {};
  for (const a of argv) {
    if (a === '--apply') o.apply = true;
    else if (a === '--email') o.email = true;
    else if (a.startsWith('--project=')) o.projectId = a.slice('--project='.length);
    else if (a.startsWith('--desde=')) o.desde = a.slice('--desde='.length);
    else throw new Error(`Argumento desconocido: ${a}`);
  }
  if (o.desde && !/^\d{4}-\d{2}-\d{2}$/.test(o.desde)) throw new Error('--desde debe ser AAAA-MM-DD');
  return o;
}

const esMain = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (esMain) {
  void (async () => {
    try {
      const opts = leerArgs(process.argv.slice(2));
      const r = await ejecutarBackfill(opts);
      console.log(`${r.aplicado ? 'APLICADO' : 'ENSAYO (no se escribió nada)'} — proyecto ${r.proyecto} (${r.projectId})`);
      console.log(`Pool (recibe_leads, activo): ${r.pool.length === 0 ? '— vacío —' : r.pool.map(p => `${p.name} <${p.email}> carga=${p.carga}`).join('; ')}`);
      console.log(`Leads sin ejecutivo encontrados: ${r.candidatos}`);
      for (const a of r.asignaciones) console.log(`  ${a.nombre}  →  ${a.ejecutivo}`);
      if (r.sinPool) {
        console.log('No hay nadie en el pool: no se asignó nada. Marca "Recibe leads" en Admin · Perfiles y vuelve a correr.');
        process.exitCode = 2;
      }
    } catch (err) {
      console.error('ERROR:', (err as Error).message);
      process.exitCode = 1;
    } finally {
      await pool.end().catch(() => undefined);
    }
  })();
}
