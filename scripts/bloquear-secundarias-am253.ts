/**
 * Pasa a Bloqueado las bodegas y estacionamientos DISPONIBLES de Amunátegui 253.
 *
 * Idempotente: una unidad ya Bloqueada se omite. No toca:
 *   - departamentos
 *   - secundarias reservadas, promesadas, escrituradas o asignadas
 *   - secundarias con cliente
 *   - secundarias todavía vinculadas a un departamento (p. ej. deptos 212 y 312)
 *
 * Por defecto es dry-run: lista lo que cambiaría y no escribe.
 *
 *   npx tsx scripts/bloquear-secundarias-am253.ts
 *   npx tsx scripts/bloquear-secundarias-am253.ts --project-id <id>
 *   npx tsx scripts/bloquear-secundarias-am253.ts --apply
 *
 * NO se ejecuta solo al desplegar. Hay que correrlo a mano contra la base
 * (producción = VPS) DESPUÉS de desplegar el código que entiende `Bloqueado`.
 */
import 'dotenv/config';
import { db, pool } from '../db';
import {
  ESTADO_BLOQUEADO, clasificarSecundariasParaBloqueo, parsearArregloSeguro,
  type UnidadParaBloqueo,
} from '../bloqueoUnidades';

function argValor(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  if (i < 0) return undefined;
  return process.argv[i + 1];
}

const APPLY = process.argv.includes('--apply');
const PROJECT_ID = argValor('--project-id');

function pareceAm253(id: string, nombre: string): boolean {
  const t = `${id} ${nombre}`.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  return t.includes('am253') || t.includes('amunategui');
}

async function resolverProyecto(): Promise<{ id: string; nombre: string }> {
  if (PROJECT_ID) {
    const p = await db.prepare('SELECT id, nombre FROM projects WHERE id = ?').get(PROJECT_ID) as { id: string; nombre: string } | undefined;
    if (!p) throw new Error(`No existe el proyecto ${PROJECT_ID}`);
    return p;
  }
  const todos = await db.prepare('SELECT id, nombre FROM projects ORDER BY nombre').all() as Array<{ id: string; nombre: string }>;
  const hits = todos.filter(p => pareceAm253(p.id, p.nombre));
  if (hits.length === 1) return hits[0];
  if (hits.length === 0) {
    throw new Error(`No encontré un proyecto Amunátegui/AM253. Proyectos: ${todos.map(p => `${p.id} (${p.nombre})`).join('; ') || '(ninguno)'}`);
  }
  throw new Error(`Hay ${hits.length} proyectos que parecen AM253: ${hits.map(p => `${p.id} (${p.nombre})`).join('; ')}. Pasa --project-id.`);
}

async function main() {
  const proyecto = await resolverProyecto();
  const rows = await db.prepare(
    `SELECT id, type, numero, estado, cliente_id, bodegas, estacionamientos
       FROM units WHERE project_id = ?`,
  ).all(proyecto.id) as Array<Record<string, unknown>>;

  const unidades: UnidadParaBloqueo[] = rows.map(r => ({
    id: r.id as string,
    type: r.type as string,
    numero: String(r.numero),
    estado: r.estado as string,
    clienteId: (r.cliente_id as string | null) ?? null,
    bodegas: parsearArregloSeguro(r.bodegas),
    estacionamientos: parsearArregloSeguro(r.estacionamientos),
  }));

  const { aBloquear, omitidas } = clasificarSecundariasParaBloqueo(unidades);
  const secundarias = unidades.filter(u => u.type === 'Bodega' || u.type === 'Estacionamiento');
  const omitidasSec = omitidas.filter(u => u.type === 'Bodega' || u.type === 'Estacionamiento');

  const deptosClave = ['212', '312'];
  const preflight = deptosClave.map(n => {
    const d = unidades.find(u => u.type === 'Departamento' && u.numero === n);
    if (!d) return { depto: n, presente: false, bodegas: [] as string[], estacionamientos: [] as string[] };
    return { depto: n, presente: true, bodegas: d.bodegas ?? [], estacionamientos: d.estacionamientos ?? [] };
  });

  console.log(`Proyecto: ${proyecto.nombre} (${proyecto.id})`);
  console.log(`Modo: ${APPLY ? 'APPLY (escribe)' : 'DRY-RUN (no escribe)'}`);
  console.log(`Secundarias en el proyecto: ${secundarias.length} (${secundarias.filter(u => u.type === 'Estacionamiento').length} est. + ${secundarias.filter(u => u.type === 'Bodega').length} bod.)`);
  console.log('');
  console.log('Preflight vínculos deptos 212 y 312 (deben conservarse):');
  for (const p of preflight) {
    if (!p.presente) {
      console.log(`  Depto ${p.depto}: NO está en el proyecto`);
      continue;
    }
    const vacio = p.bodegas.length === 0 && p.estacionamientos.length === 0;
    console.log(`  Depto ${p.depto}: est=[${p.estacionamientos.join(', ') || '—'}] bod=[${p.bodegas.join(', ') || '—'}]${vacio ? '  ⚠ SIN VÍNCULOS: si deberían existir, restaurarlos ANTES de aplicar' : ''}`);
  }

  console.log('');
  console.log(`A bloquear (${aBloquear.length}):`);
  for (const u of aBloquear) console.log(`  ${u.type} ${u.numero}  [${u.estado}]`);

  console.log('');
  console.log(`Omitidas (${omitidasSec.length}):`);
  for (const u of omitidasSec) console.log(`  ${u.type} ${u.numero}  [${u.estado}]  — ${u.detalle}`);

  if (!APPLY) {
    console.log('\nDry-run listo. Nada se escribió. Para aplicar: --apply');
    return;
  }

  const now = new Date().toISOString();
  let cambios = 0;
  for (const u of aBloquear) {
    const r = await db.prepare(
      `UPDATE units SET estado = ?, updated_at = ?
        WHERE id = ? AND estado IN ('Disponible', 'Libre Asignación') AND cliente_id IS NULL`,
    ).run(ESTADO_BLOQUEADO, now, u.id);
    cambios += r.changes;
  }
  console.log(`\nAplicado: ${cambios} unidad(es) pasaron a ${ESTADO_BLOQUEADO}.`);
}

main()
  .catch(err => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => undefined);
  });
