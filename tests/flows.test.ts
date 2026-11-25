import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

// Tests de integración de los 4 flujos críticos, ahora contra PostgreSQL (danacorp_test).
// Verifican el comportamiento esperado (red anti-regresión) y que las transacciones
// (withTx) funcionan: assign unidad y generar cotización corren dentro de una transacción real.
//
// El server se importa en proceso (sin bindear puerto) gracias al guard isMain, y usa la
// base danacorp_test vía PGDATABASE (configurado antes de importar db.ts/server.ts).

let app: import('express').Express;
let pool: import('pg').Pool;
let preparedTestDb: import('./test-db').PreparedTestDatabase | undefined;

const ADMIN = { email: 'admin@danacorp.cl', password: 'admin123' };
let adminToken = '';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function login(email: string, password: string) {
  return request(app).post('/api/auth/login').send({ email, password });
}

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret-0123456789-abcdefghij-xyz';
  const testDb = await import('./test-db');
  preparedTestDb = await testDb.prepareIsolatedTestSchema();

  // Importa db.ts primero (crea el pool sobre el schema temporal), aplica esquema y limpia.
  const dbMod = await import('../db');
  pool = dbMod.pool;
  await dbMod.ensureSchema();
  await pool.query(
    'TRUNCATE units, clients, quotation_drafts, discount_requests, payment_plans, notifications, audit_logs, project_configs, projects, app_state, users RESTART IDENTITY CASCADE',
  );

  // Siembra los 5 usuarios con hash bcrypt (el login ahora valida contra la tabla users).
  const { seedUsers } = await import('../scripts/seed-users');
  await seedUsers();

  const srv = await import('../server');
  app = srv.app;

  const res = await login(ADMIN.email, ADMIN.password);
  adminToken = res.body.token;
});

afterAll(async () => {
  if (pool) await pool.end();
  if (preparedTestDb) {
    const { dropIsolatedTestSchema } = await import('./test-db');
    await dropIsolatedTestSchema(preparedTestDb);
  }
});

describe('Flujo 1 — Login', () => {
  it('credenciales válidas devuelven token y user sin password', async () => {
    const res = await login(ADMIN.email, ADMIN.password);
    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.user.email).toBe(ADMIN.email);
    expect(res.body.user.role).toBe('Admin');
    expect(res.body.user.password).toBeUndefined();
  });

  it('password incorrecta devuelve 401', async () => {
    const res = await login(ADMIN.email, 'mala-clave');
    expect(res.status).toBe(401);
  });

  it('sin token, un endpoint protegido devuelve 401', async () => {
    const res = await request(app).get('/api/units');
    expect(res.status).toBe(401);
  });
});

describe('Flujo 2 — Asignar/reservar unidad (transacción withTx)', () => {
  it('asigna una unidad disponible a un cliente y la deja Reservada', async () => {
    const projectId = 'p-test-assign';

    const cli = await request(app).post('/api/clients').set(auth(adminToken))
      .send({ projectId, nombre: 'Cliente Test', rut: '11.111.111-1' });
    expect(cli.status).toBe(200);
    const clienteId = cli.body.id;

    const unit = await request(app).post('/api/units').set(auth(adminToken))
      .send({ projectId, numero: 'ASG-101', precioLista: 1000, estado: 'Disponible' });
    expect(unit.status).toBe(200);
    const unitId = unit.body.id;

    const assign = await request(app).patch(`/api/units/${unitId}/assign`).set(auth(adminToken))
      .send({ clienteId });
    expect(assign.status).toBe(200);
    expect(assign.body.ok).toBe(true);

    const units = await request(app).get('/api/units').set(auth(adminToken));
    const reservada = (units.body as Array<Record<string, unknown>>).find(u => u.id === unitId);
    expect(reservada?.estado).toBe('Reservado');
    expect(reservada?.clienteId).toBe(clienteId);
  });

  it('asignar una unidad inexistente devuelve 404', async () => {
    const res = await request(app).patch('/api/units/no-existe/assign').set(auth(adminToken))
      .send({ clienteId: 'x' });
    expect(res.status).toBe(404);
  });

  it('al desistir (unassign) se limpia fecha_reserva y vuelve a Disponible', async () => {
    const projectId = 'p-test-desist';
    const cli = await request(app).post('/api/clients').set(auth(adminToken))
      .send({ projectId, nombre: 'Cliente Desiste', rut: '33.333.333-3' });
    const unit = await request(app).post('/api/units').set(auth(adminToken))
      .send({ projectId, numero: 'DES-1', precioLista: 1000, estado: 'Disponible' });

    await request(app).patch(`/api/units/${unit.body.id}/assign`).set(auth(adminToken)).send({ clienteId: cli.body.id });
    // Tras asignar, la unidad quedó Reservada con fecha_reserva seteada.
    let units = await request(app).get('/api/units').set(auth(adminToken));
    let u = (units.body as Array<Record<string, unknown>>).find(x => x.id === unit.body.id);
    expect(u?.estado).toBe('Reservado');
    expect(u?.fechaReserva).toBeTruthy();

    // Al desistir, debe limpiarse fecha_reserva y volver a Disponible.
    const un = await request(app).patch(`/api/units/${unit.body.id}/unassign`).set(auth(adminToken)).send({});
    expect(un.status).toBe(200);
    units = await request(app).get('/api/units').set(auth(adminToken));
    u = (units.body as Array<Record<string, unknown>>).find(x => x.id === unit.body.id);
    expect(u?.estado).toBe('Disponible');
    expect(u?.fechaReserva ?? null).toBeNull();
  });
});

describe('Flujo 3 — Generar cotización (transacción withTx + insertPlan en loop)', () => {
  it('genera la cotización, marca el borrador y crea el plan de pago', async () => {
    const projectId = 'p-test-gen';

    const draft = await request(app).post('/api/quotation-drafts').set(auth(adminToken))
      .send({
        projectId,
        selectedUnits: [{ id: 'u-gen-1', numero: 'GEN-1', precioLista: 1000 }],
        adjustments: [{ key: 'paymentConfig', value: {
          includePaymentPlan: true,
          promesaPct: 10, cuotasPct: 10, escrituraPct: 10, nCuotasNew: 6, bonoPct: 0, bonoPieUnits: [],
        } }],
      });
    expect(draft.status).toBe(200);
    const draftId = draft.body.id;

    const gen = await request(app).post(`/api/quotation-drafts/${draftId}/generate`).set(auth(adminToken)).send({});
    expect(gen.status).toBe(200);
    expect(gen.body.ok).toBe(true);

    // El insertPlan (statement reusado dentro de withTx) debió crear el plan de pago.
    const plans = await request(app).get('/api/payment-plans')
      .query({ unitNumero: 'GEN-1', projectId }).set(auth(adminToken));
    expect(plans.status).toBe(200);
    expect(Array.isArray(plans.body)).toBe(true);
    expect(plans.body.length).toBeGreaterThanOrEqual(1);
    expect(plans.body[0].unitNumero).toBe('GEN-1');
  });

  it('generar un borrador inexistente devuelve 404', async () => {
    const res = await request(app).post('/api/quotation-drafts/no-existe/generate').set(auth(adminToken)).send({});
    expect(res.status).toBe(404);
  });
});

describe('Flujo 4 — Solicitar y aprobar descuento', () => {
  it('crea una solicitud dentro del límite y un Admin la aprueba', async () => {
    const projectId = 'p-test-desc';

    const unit = await request(app).post('/api/units').set(auth(adminToken))
      .send({ projectId, numero: 'DESC-1', precioLista: 1000, estado: 'Disponible' });
    const unitId = unit.body.id;

    const dr = await request(app).post('/api/discount-requests').set(auth(adminToken))
      .send({ projectId, unitId, unitNumero: 'DESC-1', precioSolicitado: 950 }); // 5% <= 8%
    expect(dr.status).toBe(200);
    expect(dr.body.estado).toBe('Pendiente');
    const drId = dr.body.id;

    const approve = await request(app).post(`/api/discount-requests/${drId}/approve`).set(auth(adminToken)).send({});
    expect(approve.status).toBe(200);
    expect(approve.body.estado).toBe('Aprobado');
  });

  it('un descuento por sobre el límite del supervisor se rechaza con 403', async () => {
    const projectId = 'p-test-desc2';
    const unit = await request(app).post('/api/units').set(auth(adminToken))
      .send({ projectId, numero: 'DESC-2', precioLista: 1000, estado: 'Disponible' });
    const res = await request(app).post('/api/discount-requests').set(auth(adminToken))
      .send({ projectId, unitId: unit.body.id, unitNumero: 'DESC-2', precioSolicitado: 800 }); // 20% > 8%
    expect(res.status).toBe(403);
  });
});

describe('Seguridad — IDOR y roles', () => {
  it('/api/sync/app_state requiere Admin (un Ventas recibe 403)', async () => {
    const ventas = await login('vendedor@danacorp.cl', 'vendedor123');
    const res = await request(app).get('/api/sync/app_state').set(auth(ventas.body.token));
    expect(res.status).toBe(403);
  });

  it('un Ventas no puede editar un cliente de otro ejecutivo (403)', async () => {
    const cli = await request(app).post('/api/clients').set(auth(adminToken))
      .send({ projectId: 'p-idor', nombre: 'Cliente Ajeno', rut: '22.222.222-2', ejecutivoId: 'otro-ejecutivo' });
    const ventas = await login('vendedor@danacorp.cl', 'vendedor123');
    const res = await request(app).patch(`/api/clients/${cli.body.id}`).set(auth(ventas.body.token))
      .send({ nombre: 'Hackeado' });
    expect(res.status).toBe(403);
  });

  // P4.3: POST /api/sync ahora awaitea el sync a tablas → la escritura está persistida
  // cuando vuelve el 200 (regresión del await faltante, mismo patrón que Checkpoint B).
  it('POST /api/sync persiste la config antes de responder (await)', async () => {
    const projectId = 'p-sync-await';
    const post = await request(app).post('/api/sync').set(auth(adminToken)).send({
      key: `project_config_${projectId}`,
      value: { reservaCLP: 7777, nombreInmobiliaria: 'Sync Test SA', discountConfig: { jefeMaxPct: 5, supervisorMaxPct: 9, vigenciaCotizacionDias: 7 } },
    });
    expect(post.status).toBe(200);
    // Lectura inmediata tras el 200: con await ya está en la tabla.
    const cfg = await request(app).get(`/api/projects/${projectId}/config`).set(auth(adminToken));
    expect(cfg.status).toBe(200);
    expect(cfg.body.reservaCLP).toBe(7777);
    expect(cfg.body.nombreInmobiliaria).toBe('Sync Test SA');
  });

  // Config: horas para aprobar la reserva — default 72, editable por Admin desde la config del proyecto.
  it('config horasSolicitudAprobacionReserva: default 72 y editable vía POST /api/projects/:id/config', async () => {
    const projectId = 'p-horas-cfg';
    await request(app).post('/api/sync').set(auth(adminToken)).send({
      key: `project_config_${projectId}`,
      value: { reservaCLP: 0, discountConfig: { jefeMaxPct: 3, supervisorMaxPct: 8, vigenciaCotizacionDias: 7 } },
    });
    const cfg1 = await request(app).get(`/api/projects/${projectId}/config`).set(auth(adminToken));
    expect(cfg1.status).toBe(200);
    expect(cfg1.body.horasSolicitudAprobacionReserva).toBe(72); // default
    const upd = await request(app).post(`/api/projects/${projectId}/config`).set(auth(adminToken))
      .send({ horasSolicitudAprobacionReserva: 48 });
    expect(upd.status).toBe(200);
    const cfg2 = await request(app).get(`/api/projects/${projectId}/config`).set(auth(adminToken));
    expect(cfg2.body.horasSolicitudAprobacionReserva).toBe(48);
  });

  // P4.3: POST /api/sync ahora es Admin-only.
  it('POST /api/sync es Admin-only (un Ventas recibe 403)', async () => {
    const ventas = await login('vendedor@danacorp.cl', 'vendedor123');
    const res = await request(app).post('/api/sync').set(auth(ventas.body.token)).send({ key: 'app_state', value: {} });
    expect(res.status).toBe(403);
  });

  // P4.2: /api/audit-logs valida el tipo de evento contra una allowlist cerrada.
  it('/api/audit-logs acepta tipos en allowlist y rechaza el resto (400)', async () => {
    const ok = await request(app).post('/api/audit-logs').set(auth(adminToken))
      .send({ action: 'Clientes:Creación', entityType: 'Clientes', entityId: 'X', description: 'ok' });
    expect(ok.status).toBe(200);
    const bad = await request(app).post('/api/audit-logs').set(auth(adminToken))
      .send({ action: 'Hackeo:Inyección', entityType: 'x', entityId: 'y', description: 'z' });
    expect(bad.status).toBe(400);
  });

  // La vista Bitácora lee de GET /api/audit-logs: debe traer eventos del frontend y del servidor (login).
  it('GET /api/audit-logs devuelve eventos del frontend y del servidor, más recientes primero', async () => {
    await request(app).post('/api/audit-logs').set(auth(adminToken))
      .send({ action: 'Clientes:Creación', entityType: 'Clientes', entityId: 'Bitacora GET', description: 'ok' });
    const res = await request(app).get('/api/audit-logs?limit=500').set(auth(adminToken));
    expect(res.status).toBe(200);
    const rows = res.body as Array<{ action: string; entity_id: string | null; created_at: string }>;
    expect(rows.some(r => r.action === 'Clientes:Creación' && r.entity_id === 'Bitacora GET')).toBe(true);
    expect(rows.some(r => r.action === 'Login')).toBe(true);
    const fechas = rows.map(r => new Date(r.created_at).getTime());
    expect([...fechas].sort((a, b) => b - a)).toEqual(fechas);
  });

  // P4.1: cuenta desactivada (activo=false) no puede autenticarse; error genérico.
  it('login rechazado si activo=false, con error genérico (no revela la cuenta)', async () => {
    await pool.query("UPDATE users SET activo = false WHERE email = 'lectura@danacorp.cl'");
    const res = await login('lectura@danacorp.cl', 'lectura123');
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Credenciales incorrectas');
  });

  it('login OK si activo=true / campo con default (usuario nunca desactivado)', async () => {
    const res = await login('jefe@danacorp.cl', 'jefe123');
    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe('string');
  });
});

describe('Manejo de errores', () => {
  it('una ruta /api inexistente devuelve 404 JSON (no HTML)', async () => {
    const res = await request(app).get('/api/no-existe-ruta').set(auth(adminToken));
    expect(res.status).toBe(404);
    expect(res.body.error).toBeDefined();
  });
});
