import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

// Bloque D — flujo de aprobación de reserva (Disponible → Reservado).
// Ventas/JefeSala reservan → unidad Reservada YA + solicitud 'reserva' pendiente.
// Admin/Supervisor reservan directo, sin solicitud. Rechazo y timeout liberan la unidad.

let app: import('express').Express;
let pool: import('pg').Pool;
let srv: typeof import('../server');
let preparedTestDb: import('./test-db').PreparedTestDatabase | undefined;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
let adminToken = '';
let ventasToken = '';
let supervisorToken = '';
let jefeToken = '';
const PROJECT = 'p1'; // el usuario Ventas seed está asignado a 'p1'

async function login(email: string, password: string) {
  return request(app).post('/api/auth/login').send({ email, password });
}
async function crearUnidad(numero: string): Promise<string> {
  const u = await request(app).post('/api/units').set(auth(adminToken))
    .send({ projectId: PROJECT, numero, precioLista: 1000, estado: 'Disponible' });
  expect(u.status).toBe(200);
  return u.body.id;
}
async function crearCliente(nombre: string): Promise<string> {
  const c = await request(app).post('/api/clients').set(auth(adminToken))
    .send({ projectId: PROJECT, nombre, rut: `${Math.floor(Math.random() * 1e7)}-1` });
  expect(c.status).toBe(200);
  return c.body.id;
}
async function getUnidad(unitId: string): Promise<Record<string, unknown> | undefined> {
  const units = await request(app).get('/api/units').set(auth(adminToken));
  return (units.body as Array<Record<string, unknown>>).find(u => u.id === unitId);
}
async function solicitudesReserva(unitId: string): Promise<Array<Record<string, unknown>>> {
  const r = await request(app).get('/api/approval-requests').query({ tipo: 'reserva' }).set(auth(adminToken));
  return (r.body as Array<Record<string, unknown>>).filter(a => a.unit_id === unitId);
}

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret-0123456789-abcdefghij-xyz';
  const testDb = await import('./test-db');
  preparedTestDb = await testDb.prepareIsolatedTestSchema();

  const dbMod = await import('../db');
  pool = dbMod.pool;
  await dbMod.ensureSchema();
  await pool.query('TRUNCATE units, clients, quotation_drafts, discount_requests, payment_plans, notifications, audit_logs, project_configs, projects, app_state, users, approval_requests RESTART IDENTITY CASCADE');

  const { seedUsers } = await import('../scripts/seed-users');
  await seedUsers();
  // config del proyecto con el default de 72h (Checkpoint A) para ejercitar el JOIN del checker.
  await pool.query("INSERT INTO project_configs (id, project_id) VALUES ('cfg-p1', 'p1')");

  srv = await import('../server');
  app = srv.app;
  adminToken = (await login('admin@danacorp.cl', 'admin123')).body.token;
  ventasToken = (await login('vendedor@danacorp.cl', 'vendedor123')).body.token;
  supervisorToken = (await login('supervisor@danacorp.cl', 'supervisor123')).body.token;
  jefeToken = (await login('jefe@danacorp.cl', 'jefe123')).body.token;
});

afterAll(async () => {
  if (pool) await pool.end();
  if (preparedTestDb) {
    const { dropIsolatedTestSchema } = await import('./test-db');
    await dropIsolatedTestSchema(preparedTestDb);
  }
});

describe('Bloque D — aprobación de reserva', () => {
  it('aprobación a tiempo: Ventas reserva → solicitud pendiente + unidad Reservada; Admin aprueba → aprobado, sigue Reservada', async () => {
    const unitId = await crearUnidad('RA-APROBAR');
    const clienteId = await crearCliente('Cliente Aprobar');

    const res = await request(app).patch(`/api/units/${unitId}`).set(auth(ventasToken))
      .send({ estado: 'Reservado', clienteId });
    expect(res.status).toBe(200);
    expect((await getUnidad(unitId))?.estado).toBe('Reservado');

    const sols = await solicitudesReserva(unitId);
    expect(sols.length).toBe(1);
    expect(sols[0].estado).toBe('pendiente');

    const ap = await request(app).post(`/api/approval-requests/${sols[0].id}/aprobar`).set(auth(adminToken)).send({});
    expect(ap.status).toBe(200);
    expect(ap.body.estado).toBe('aprobado');
    // La unidad sigue Reservada (sigue su ciclo normal de 10 días).
    expect((await getUnidad(unitId))?.estado).toBe('Reservado');
  });

  it('rechazo explícito: Admin rechaza → solicitud rechazada y unidad liberada a Disponible de inmediato', async () => {
    const unitId = await crearUnidad('RA-RECHAZAR');
    const clienteId = await crearCliente('Cliente Rechazar');
    await request(app).patch(`/api/units/${unitId}`).set(auth(ventasToken)).send({ estado: 'Reservado', clienteId });

    const sols = await solicitudesReserva(unitId);
    expect(sols.length).toBe(1);

    const rj = await request(app).post(`/api/approval-requests/${sols[0].id}/rechazar`).set(auth(adminToken)).send({});
    expect(rj.status).toBe(200);
    expect(rj.body.estado).toBe('rechazado');

    const u = await getUnidad(unitId);
    expect(u?.estado).toBe('Disponible');
    expect(u?.clienteId ?? null).toBeNull();
  });

  it('vencimiento por timeout: solicitud sin resolver más allá de 72h → unidad liberada y solicitud vencida', async () => {
    const unitId = await crearUnidad('RA-TIMEOUT');
    const clienteId = await crearCliente('Cliente Timeout');
    await request(app).patch(`/api/units/${unitId}`).set(auth(ventasToken)).send({ estado: 'Reservado', clienteId });
    const [sol] = await solicitudesReserva(unitId);
    expect(sol.estado).toBe('pendiente');

    // Fresca: el checker NO debe liberar todavía.
    await srv.checkAprobacionesReservaVencidas();
    expect((await getUnidad(unitId))?.estado).toBe('Reservado');

    // Envejecer la solicitud a 73h atrás (supera las 72h de config) y re-chequear.
    await pool.query("UPDATE approval_requests SET solicitado_at = now() - interval '73 hours' WHERE id = $1", [sol.id]);
    await srv.checkAprobacionesReservaVencidas();

    expect((await getUnidad(unitId))?.estado).toBe('Disponible');
    const [solPost] = await solicitudesReserva(unitId);
    expect(solPost.estado).toBe('vencido');
  });

  it('atomicidad: si falla el INSERT de la solicitud, se revierte el UPDATE (la unidad NO queda Reservada a medias)', async () => {
    const unitId = await crearUnidad('RA-ATOMIC');
    const clienteId = await crearCliente('Cliente Atomic');
    // Fuerzo el fallo del 2º paso: elimino la tabla para que el INSERT dentro de la tx falle.
    // ensureApprovalsTable ya corrió en tests previos (flag interno) → es no-op, no la recrea.
    await pool.query('DROP TABLE approval_requests');
    try {
      const res = await request(app).patch(`/api/units/${unitId}`).set(auth(ventasToken))
        .send({ estado: 'Reservado', clienteId });
      expect(res.status).toBe(500); // la transacción falló y propagó al error handler global
      // Rollback: la unidad sigue Disponible, no quedó Reservada sin solicitud. Se lee
      // directo de la BD: GET /api/units también consulta approval_requests (indicadores de
      // solicitud pendiente) y la tabla no existe mientras dura este test.
      const u = (await pool.query('SELECT estado, cliente_id FROM units WHERE id = $1', [unitId])).rows[0];
      expect(u?.estado).toBe('Disponible');
      expect(u?.cliente_id ?? null).toBeNull();
    } finally {
      await pool.query(`CREATE TABLE IF NOT EXISTS approval_requests (
        id TEXT PRIMARY KEY, tipo TEXT NOT NULL, estado TEXT NOT NULL DEFAULT 'pendiente',
        solicitado_por TEXT NOT NULL, solicitado_nombre TEXT, solicitado_at TIMESTAMPTZ DEFAULT NOW(),
        resuelto_por TEXT, resuelto_at TIMESTAMPTZ, unit_id TEXT, project_id TEXT,
        descripcion TEXT, datos JSONB)`);
    }
  });

  it('transición directa por Admin o Supervisor: reserva sin generar solicitud de aprobación', async () => {
    for (const [nombre, token] of [['Admin', adminToken], ['Supervisor', supervisorToken]] as const) {
      const unitId = await crearUnidad(`RA-DIRECTA-${nombre}`);
      const clienteId = await crearCliente(`Cliente Directa ${nombre}`);
      const res = await request(app).patch(`/api/units/${unitId}`).set(auth(token))
        .send({ estado: 'Reservado', clienteId });
      expect(res.status).toBe(200);
      expect((await getUnidad(unitId))?.estado).toBe('Reservado');
      expect((await solicitudesReserva(unitId)).length).toBe(0);
    }
  });

  // Prioridad 1: el segundo camino de reserva (PATCH /assign) NO debe saltarse la aprobación.
  it('bypass /assign: Ventas reserva vía PATCH /api/units/:id/assign → también genera solicitud', async () => {
    const unitId = await crearUnidad('RA-ASSIGN-V');
    const clienteId = await crearCliente('Cliente Assign V');
    const res = await request(app).patch(`/api/units/${unitId}/assign`).set(auth(ventasToken)).send({ clienteId });
    expect(res.status).toBe(200);
    expect((await getUnidad(unitId))?.estado).toBe('Reservado');
    const sols = await solicitudesReserva(unitId);
    expect(sols.length).toBe(1);
    expect(sols[0].estado).toBe('pendiente');
  });

  it('/assign por Admin reserva directo, sin solicitud', async () => {
    const unitId = await crearUnidad('RA-ASSIGN-A');
    const clienteId = await crearCliente('Cliente Assign A');
    const res = await request(app).patch(`/api/units/${unitId}/assign`).set(auth(adminToken)).send({ clienteId });
    expect(res.status).toBe(200);
    expect((await getUnidad(unitId))?.estado).toBe('Reservado');
    expect((await solicitudesReserva(unitId)).length).toBe(0);
  });
});

describe('P2.1 — liberar vacía plan_pagos (los 3 caminos que pasan por liberarUnidad)', () => {
  const PLAN = [{ uid: 'pp1', id: 'Cuota 1', date: '2024-06-01', amount: '100', status: 'Pendiente' }];
  async function reservarConPlan(numero: string, token = ventasToken): Promise<string> {
    const unitId = await crearUnidad(numero);
    const clienteId = await crearCliente(`Cli ${numero}`);
    await request(app).patch(`/api/units/${unitId}`).set(auth(token)).send({ estado: 'Reservado', clienteId });
    await request(app).patch(`/api/units/${unitId}`).set(auth(token)).send({ planPagos: PLAN });
    expect((await getUnidad(unitId))?.planPagos?.length).toBe(1);
    return unitId;
  }
  const planLen = async (unitId: string) => (await getUnidad(unitId))?.planPagos?.length ?? 0;

  it('rechazo explícito vacía plan_pagos', async () => {
    const unitId = await reservarConPlan('P21-REJECT');
    const [sol] = await solicitudesReserva(unitId);
    await request(app).post(`/api/approval-requests/${sol.id}/rechazar`).set(auth(adminToken)).send({});
    expect((await getUnidad(unitId))?.estado).toBe('Disponible');
    expect(await planLen(unitId)).toBe(0);
  });

  it('timeout de aprobación vacía plan_pagos', async () => {
    const unitId = await reservarConPlan('P21-TIMEOUT');
    const [sol] = await solicitudesReserva(unitId);
    await pool.query("UPDATE approval_requests SET solicitado_at = now() - interval '73 hours' WHERE id = $1", [sol.id]);
    await srv.checkAprobacionesReservaVencidas();
    expect((await getUnidad(unitId))?.estado).toBe('Disponible');
    expect(await planLen(unitId)).toBe(0);
  });

  it('vencimiento normal de reserva vacía plan_pagos', async () => {
    const unitId = await reservarConPlan('P21-EXPIRE', adminToken); // admin reserva directo (sin approval)
    await pool.query("UPDATE units SET reserva_expira = now() - interval '1 hour' WHERE id = $1", [unitId]);
    await srv.checkReservasVencidas();
    expect((await getUnidad(unitId))?.estado).toBe('Disponible');
    expect(await planLen(unitId)).toBe(0);
  });
});

describe('Bloque D — liberación manual: cancela solicitud pendiente + vacía plan_pagos', () => {
  async function reservarPendiente(numero: string): Promise<string> {
    const unitId = await crearUnidad(numero);
    const clienteId = await crearCliente(`Cli ${numero}`);
    await request(app).patch(`/api/units/${unitId}`).set(auth(ventasToken)).send({ estado: 'Reservado', clienteId });
    await request(app).patch(`/api/units/${unitId}`).set(auth(ventasToken))
      .send({ planPagos: [{ uid: 'm1', id: 'Cuota 1', date: '2024-06-01', amount: '100', status: 'Pendiente' }] });
    const [sol] = await solicitudesReserva(unitId);
    expect(sol?.estado).toBe('pendiente');
    expect((await getUnidad(unitId))?.planPagos?.length).toBe(1);
    return unitId;
  }
  const estadoSolicitud = async (unitId: string) => (await solicitudesReserva(unitId))[0]?.estado;
  const planLen = async (unitId: string) => (await getUnidad(unitId))?.planPagos?.length ?? 0;

  it('PATCH /:id → Disponible cancela la solicitud y vacía plan_pagos', async () => {
    const unitId = await reservarPendiente('LIB-PATCH');
    const r = await request(app).patch(`/api/units/${unitId}`).set(auth(adminToken)).send({ estado: 'Disponible' });
    expect(r.status).toBe(200);
    expect((await getUnidad(unitId))?.estado).toBe('Disponible');
    expect(await estadoSolicitud(unitId)).toBe('cancelado');
    expect(await planLen(unitId)).toBe(0);
    await srv.checkAprobacionesReservaVencidas();
    expect(await estadoSolicitud(unitId)).toBe('cancelado'); // el checker de timeout ya no la ve pendiente
  });

  it('/unassign cancela la solicitud y vacía plan_pagos', async () => {
    const unitId = await reservarPendiente('LIB-UNASSIGN');
    const r = await request(app).patch(`/api/units/${unitId}/unassign`).set(auth(adminToken)).send({});
    expect(r.status).toBe(200);
    expect((await getUnidad(unitId))?.estado).toBe('Disponible');
    expect(await estadoSolicitud(unitId)).toBe('cancelado');
    expect(await planLen(unitId)).toBe(0);
  });

  it('/liberar cancela la solicitud y vacía plan_pagos', async () => {
    const unitId = await reservarPendiente('LIB-LIBERAR');
    const r = await request(app).post(`/api/units/${unitId}/liberar`).set(auth(adminToken)).send({});
    expect(r.status).toBe(200);
    expect((await getUnidad(unitId))?.estado).toBe('Disponible');
    expect(await estadoSolicitud(unitId)).toBe('cancelado');
    expect(await planLen(unitId)).toBe(0);
  });
});

// ── Reserva pendiente: avance, reasignación y resolución sin objeto ─────────────────
// Antes: rechazar/vencer una solicitud liberaba la unidad SIN mirar su estado actual, así
// que borraba una venta ya Promesada o la reserva de otro cliente tras una reasignación.
// Regla vigente (decisión de negocio):
//  - Con la reserva pendiente, solo Admin avanza a Promesado/Escriturado (y eso la aprueba).
//  - Con la reserva pendiente, el cambio de cliente solo lo SOLICITA JefeSala; lo aprueba
//    Supervisor/Admin, y al aprobarse se cancela la reserva anterior.
//  - Rechazo y vencimiento solo liberan si la unidad sigue reservada para ESE cliente.
describe('Reserva pendiente — avance, reasignación y resolución sin objeto', () => {
  async function reservaPendiente(numero: string): Promise<{ unitId: string; clienteId: string; solId: string }> {
    const unitId = await crearUnidad(numero);
    const clienteId = await crearCliente(`Cli ${numero}`);
    const r = await request(app).patch(`/api/units/${unitId}/assign`).set(auth(ventasToken)).send({ clienteId });
    expect(r.status).toBe(200);
    const [sol] = await solicitudesReserva(unitId);
    expect(sol.estado).toBe('pendiente');
    return { unitId, clienteId, solId: sol.id as string };
  }
  async function solicitud(id: string) {
    return (await pool.query('SELECT * FROM approval_requests WHERE id = $1', [id])).rows[0] as Record<string, unknown>;
  }
  async function reasignaciones(unitId: string) {
    return (await pool.query("SELECT * FROM approval_requests WHERE unit_id = $1 AND tipo = 'reasignacion' ORDER BY solicitado_at", [unitId])).rows as Array<Record<string, unknown>>;
  }

  it('la solicitud guarda para qué cliente se pidió, y GET /api/units expone el indicador', async () => {
    const { unitId, clienteId, solId } = await reservaPendiente('RP-FLAG');
    expect((await solicitud(solId)).datos).toEqual({ clienteId });
    const u = await getUnidad(unitId);
    expect(u?.reservaPendienteAprobacion).toBe(true);
    expect(u?.reasignacionPendiente).toBe(false);
  });

  it('Ventas, JefeSala y Supervisor NO pueden avanzar a Promesado/Escriturado con la reserva pendiente', async () => {
    const { unitId, solId } = await reservaPendiente('RP-AVANCE-NO');
    for (const token of [ventasToken, jefeToken, supervisorToken]) {
      for (const estado of ['Promesado', 'Escriturado']) {
        const r = await request(app).patch(`/api/units/${unitId}`).set(auth(token)).send({ estado });
        if (token === ventasToken && estado === 'Escriturado') {
          expect(r.status).toBe(403); // regla previa: Ventas nunca marca Escriturado
          continue;
        }
        expect(r.status).toBe(409);
        expect(r.body.code).toBe('RESERVA_PENDIENTE');
      }
    }
    expect((await getUnidad(unitId))?.estado).toBe('Reservado');
    expect((await solicitud(solId)).estado).toBe('pendiente');
  });

  it('Admin SÍ avanza a Promesado y eso aprueba la solicitud', async () => {
    const { unitId, solId } = await reservaPendiente('RP-AVANCE-ADMIN');
    const r = await request(app).patch(`/api/units/${unitId}`).set(auth(adminToken)).send({ estado: 'Promesado' });
    expect(r.status).toBe(200);
    expect((await getUnidad(unitId))?.estado).toBe('Promesado');
    const s = await solicitud(solId);
    expect(s.estado).toBe('aprobado');
    expect(s.resuelto_por).toBe('u1');
  });

  it('una reserva YA aprobada se avanza como siempre (la regla es solo para pendientes)', async () => {
    const { unitId, solId } = await reservaPendiente('RP-APROBADA');
    await request(app).post(`/api/approval-requests/${solId}/aprobar`).set(auth(supervisorToken)).send({});
    const r = await request(app).patch(`/api/units/${unitId}`).set(auth(ventasToken)).send({ estado: 'Promesado' });
    expect(r.status).toBe(200);
    expect((await getUnidad(unitId))?.estado).toBe('Promesado');
  });

  it('rechazar una solicitud cuya unidad ya avanzó NO la libera: se cierra como cancelada (409)', async () => {
    // Estado heredado de antes del bloqueo: unidad Promesada con la solicitud aún pendiente.
    const { unitId, clienteId, solId } = await reservaPendiente('RP-RECH-PROM');
    await pool.query("UPDATE units SET estado = 'Promesado' WHERE id = $1", [unitId]);
    const r = await request(app).post(`/api/approval-requests/${solId}/rechazar`).set(auth(supervisorToken)).send({});
    expect(r.status).toBe(409);
    const u = await getUnidad(unitId);
    expect(u?.estado).toBe('Promesado');
    expect(u?.clienteId).toBe(clienteId);
    expect((await solicitud(solId)).estado).toBe('cancelado');
  });

  it('aprobar una solicitud cuya unidad ya no está reservada para ese cliente → 409 y se cierra', async () => {
    const { unitId, solId } = await reservaPendiente('RP-APR-OTRO');
    const otro = await crearCliente('Cli otro');
    await pool.query('UPDATE units SET cliente_id = $2 WHERE id = $1', [unitId, otro]);
    const r = await request(app).post(`/api/approval-requests/${solId}/aprobar`).set(auth(supervisorToken)).send({});
    expect(r.status).toBe(409);
    expect((await solicitud(solId)).estado).toBe('cancelado');
    expect((await getUnidad(unitId))?.clienteId).toBe(otro);
  });

  it('el checker cancela las solicitudes huérfanas (unidad ya no reservada) sin tocar la unidad', async () => {
    const { unitId, solId } = await reservaPendiente('RP-HUERFANA');
    await pool.query("UPDATE units SET estado = 'Promesado' WHERE id = $1", [unitId]);
    await pool.query("UPDATE approval_requests SET solicitado_at = now() - interval '100 hours' WHERE id = $1", [solId]);
    await srv.checkAprobacionesReservaVencidas();
    expect((await solicitud(solId)).estado).toBe('cancelado');
    expect((await getUnidad(unitId))?.estado).toBe('Promesado');
  });

  it('solicitudes previas al cambio (sin clienteId en datos) siguen funcionando: rechazo libera si sigue Reservada', async () => {
    const { unitId, solId } = await reservaPendiente('RP-LEGACY');
    await pool.query('UPDATE approval_requests SET datos = NULL WHERE id = $1', [solId]);
    const r = await request(app).post(`/api/approval-requests/${solId}/rechazar`).set(auth(supervisorToken)).send({});
    expect(r.status).toBe(200);
    expect((await getUnidad(unitId))?.estado).toBe('Disponible');
  });

  it('Admin y Supervisor NO reasignan directo una reserva pendiente (ni por /assign ni por PATCH)', async () => {
    const { unitId, clienteId, solId } = await reservaPendiente('RP-REASIG-NO');
    const otro = await crearCliente('Cli B no');
    for (const token of [adminToken, supervisorToken]) {
      const a = await request(app).patch(`/api/units/${unitId}/assign`).set(auth(token)).send({ clienteId: otro });
      expect(a.status).toBe(409);
      expect(a.body.code).toBe('RESERVA_PENDIENTE');
      const p = await request(app).patch(`/api/units/${unitId}`).set(auth(token)).send({ clienteId: otro });
      expect(p.status).toBe(409);
    }
    expect((await getUnidad(unitId))?.clienteId).toBe(clienteId);
    expect((await solicitud(solId)).estado).toBe('pendiente');
    expect((await reasignaciones(unitId)).length).toBe(0);
  });

  it('JefeSala solicita la reasignación: 202, la unidad NO cambia y no se puede pedir dos veces', async () => {
    const { unitId, clienteId } = await reservaPendiente('RP-REASIG-PIDE');
    const b = await crearCliente('Cli B pide');
    const r = await request(app).patch(`/api/units/${unitId}/assign`).set(auth(jefeToken)).send({ clienteId: b });
    expect(r.status).toBe(202);
    expect(r.body.pendienteAprobacion).toBe(true);
    const u = await getUnidad(unitId);
    expect(u?.clienteId).toBe(clienteId);
    expect(u?.reasignacionPendiente).toBe(true);
    const [re] = await reasignaciones(unitId);
    expect(re.estado).toBe('pendiente');
    expect(re.datos).toMatchObject({ clienteIdAnterior: clienteId, clienteIdNuevo: b });

    const otra = await request(app).patch(`/api/units/${unitId}/assign`).set(auth(jefeToken)).send({ clienteId: b });
    expect(otra.status).toBe(409);
    expect(otra.body.code).toBe('REASIGNACION_PENDIENTE');
  });

  it('Supervisor aprueba la reasignación: la unidad pasa al cliente nuevo y la reserva anterior se cancela', async () => {
    const { unitId, clienteId, solId } = await reservaPendiente('RP-REASIG-OK');
    const b = await crearCliente('Cli B ok');
    await request(app).patch(`/api/units/${unitId}/assign`).set(auth(jefeToken)).send({ clienteId: b });
    const [re] = await reasignaciones(unitId);

    const ap = await request(app).post(`/api/approval-requests/${re.id}/aprobar`).set(auth(supervisorToken)).send({});
    expect(ap.status).toBe(200);
    const u = await getUnidad(unitId);
    expect(u?.estado).toBe('Reservado');
    expect(u?.clienteId).toBe(b);
    expect(u?.reservaVendedorId).toBe('u3'); // queda a nombre del JefeSala que la pidió
    expect(u?.reservaPendienteAprobacion).toBe(false);
    expect((await solicitud(solId)).estado).toBe('cancelado');
    expect((await solicitud(re.id as string)).estado).toBe('aprobado');
    // Historial: se cierra la ocupación de A y se abre la de B.
    const hist = u?.historialOcupacion as Array<{ clienteId: string; fechaFin?: string; motivo?: string }>;
    expect(hist.find(h => h.clienteId === clienteId)?.motivo).toBe('Reasignación');
    expect(hist.find(h => h.clienteId === b && !h.fechaFin)).toBeTruthy();
    // Sin solicitud pendiente: el checker de timeout ya no la puede liberar.
    await pool.query("UPDATE approval_requests SET solicitado_at = now() - interval '100 hours' WHERE id = $1", [solId]);
    await srv.checkAprobacionesReservaVencidas();
    expect((await getUnidad(unitId))?.clienteId).toBe(b);
  });

  it('rechazar la reasignación no cambia nada: la unidad sigue con A y su reserva sigue pendiente', async () => {
    const { unitId, clienteId, solId } = await reservaPendiente('RP-REASIG-RECH');
    const b = await crearCliente('Cli B rech');
    await request(app).patch(`/api/units/${unitId}/assign`).set(auth(jefeToken)).send({ clienteId: b });
    const [re] = await reasignaciones(unitId);
    const rj = await request(app).post(`/api/approval-requests/${re.id}/rechazar`).set(auth(supervisorToken)).send({});
    expect(rj.status).toBe(200);
    const u = await getUnidad(unitId);
    expect(u?.estado).toBe('Reservado');
    expect(u?.clienteId).toBe(clienteId);
    expect((await solicitud(solId)).estado).toBe('pendiente');
  });

  it('si la reserva original se resuelve, la reasignación pendiente se cancela y ya no se puede aprobar', async () => {
    const { unitId, solId } = await reservaPendiente('RP-REASIG-CASCADA');
    const b = await crearCliente('Cli B cascada');
    await request(app).patch(`/api/units/${unitId}/assign`).set(auth(jefeToken)).send({ clienteId: b });
    const [re] = await reasignaciones(unitId);
    await request(app).post(`/api/approval-requests/${solId}/rechazar`).set(auth(supervisorToken)).send({});
    expect((await getUnidad(unitId))?.estado).toBe('Disponible');
    expect((await solicitud(re.id as string)).estado).toBe('cancelado');
    const ap = await request(app).post(`/api/approval-requests/${re.id}/aprobar`).set(auth(supervisorToken)).send({});
    expect(ap.status).toBe(409);
    expect((await getUnidad(unitId))?.estado).toBe('Disponible');
  });

  it('una reserva aprobada se sigue reasignando directo (Admin), sin solicitud', async () => {
    const { unitId, solId } = await reservaPendiente('RP-REASIG-APROBADA');
    await request(app).post(`/api/approval-requests/${solId}/aprobar`).set(auth(supervisorToken)).send({});
    const b = await crearCliente('Cli B aprobada');
    const r = await request(app).patch(`/api/units/${unitId}/assign`).set(auth(adminToken)).send({ clienteId: b });
    expect(r.status).toBe(200);
    expect((await getUnidad(unitId))?.clienteId).toBe(b);
    expect((await reasignaciones(unitId)).length).toBe(0);
  });

  it('dos resoluciones simultáneas: solo una se aplica', async () => {
    const { unitId, solId } = await reservaPendiente('RP-RACE');
    const [a, b] = await Promise.all([
      request(app).post(`/api/approval-requests/${solId}/rechazar`).set(auth(supervisorToken)).send({}),
      request(app).post(`/api/approval-requests/${solId}/aprobar`).set(auth(adminToken)).send({}),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const s = await solicitud(solId);
    const u = await getUnidad(unitId);
    // Coherencia: rechazada ⇔ unidad liberada; aprobada ⇔ sigue Reservada.
    expect(s.estado === 'rechazado' ? u?.estado === 'Disponible' : u?.estado === 'Reservado').toBe(true);
  });
});
