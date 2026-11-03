import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';

// Workflow de aprobaciones: descuentos de Unit Detail, solicitudes genéricas (cronograma)
// y bloqueos de transición. Cada describe corresponde a un caso de la revisión del
// workflow (ver mensajes de commit). Corre contra Postgres real (schema aislado).

let app: import('express').Express;
let pool: import('pg').Pool;
let preparedTestDb: import('./test-db').PreparedTestDatabase | undefined;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const T = { admin: '', jefe: '', sup: '', ventas: '' };

async function login(email: string, password: string): Promise<string> {
  const r = await request(app).post('/api/auth/login').send({ email, password });
  return r.body.token as string;
}
async function crearUnidad(numero: string, extra: Record<string, unknown> = {}, projectId = 'p1'): Promise<string> {
  const u = await request(app).post('/api/units').set(auth(T.admin))
    .send({ projectId, numero, precioLista: 1000, estado: 'Disponible', ...extra });
  expect(u.status).toBe(200);
  return u.body.id;
}
async function crearCliente(nombre: string, projectId = 'p1'): Promise<string> {
  const c = await request(app).post('/api/clients').set(auth(T.admin))
    .send({ projectId, nombre, rut: `${Math.floor(Math.random() * 1e7)}-1` });
  expect(c.status).toBe(200);
  return c.body.id;
}
async function fila(id: string) {
  return (await pool.query('SELECT * FROM units WHERE id = $1', [id])).rows[0] as Record<string, unknown>;
}
async function dr(id: string) {
  return (await pool.query('SELECT * FROM discount_requests WHERE id = $1', [id])).rows[0] as Record<string, unknown>;
}
async function solicitud(id: string) {
  return (await pool.query('SELECT * FROM approval_requests WHERE id = $1', [id])).rows[0] as Record<string, unknown>;
}
/** Depto Reservado con cliente, como lo deja una reserva aprobada. */
async function deptoReservado(numero: string, extra: Record<string, unknown> = {}): Promise<string> {
  const id = await crearUnidad(numero, extra);
  const cli = await crearCliente(`Cli ${numero}`);
  const r = await request(app).patch(`/api/units/${id}`).set(auth(T.admin)).send({ estado: 'Reservado', clienteId: cli });
  expect(r.status).toBe(200);
  return id;
}
const num = (v: unknown) => Number(v);

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret-0123456789-abcdefghij-xyz';
  const testDb = await import('./test-db');
  preparedTestDb = await testDb.prepareIsolatedTestSchema();
  const dbMod = await import('../db');
  pool = dbMod.pool;
  await dbMod.ensureSchema();
  await pool.query('TRUNCATE units, clients, quotation_drafts, discount_requests, payment_plans, notifications, audit_logs, project_configs, projects, app_state, users RESTART IDENTITY CASCADE');
  const { seedUsers } = await import('../scripts/seed-users');
  await seedUsers();
  // Bandas del proyecto: JefeSala hasta 3%, Supervisor hasta 8%. Bono pie 0 salvo donde se indique.
  await pool.query("INSERT INTO project_configs (id, project_id, jefe_max_pct, supervisor_max_pct, bono_pie_pct) VALUES ('cfg-p1', 'p1', 3, 8, 0)");
  await pool.query("INSERT INTO project_configs (id, project_id, jefe_max_pct, supervisor_max_pct, bono_pie_pct) VALUES ('cfg-pb', 'p-bono', 3, 8, 10)");
  const srv = await import('../server');
  app = srv.app;
  T.admin = await login('admin@danacorp.cl', 'admin123');
  T.jefe = await login('jefe@danacorp.cl', 'jefe123');
  T.sup = await login('supervisor@danacorp.cl', 'supervisor123');
  T.ventas = await login('vendedor@danacorp.cl', 'vendedor123');
});

afterAll(async () => {
  if (pool) await pool.end();
  if (preparedTestDb) {
    const { dropIsolatedTestSchema } = await import('./test-db');
    await dropIsolatedTestSchema(preparedTestDb);
  }
});

// ── Caso 1 ─────────────────────────────────────────────────────────────────────
// Desde a51b1a8 Unit Detail guardaba el descuento directo para cualquier rol, sin
// aprobación ni tope. Ahora lo decide el backend al guardar.
describe('Caso 1 — descuento de Unit Detail: aprobación y topes por rol', () => {
  it('Ventas sube el descuento: queda como solicitud, la unidad conserva el vigente y el precio', async () => {
    const id = await deptoReservado('D1-VENTAS');
    const r = await request(app).patch(`/api/units/${id}`).set(auth(T.ventas))
      .send({ descuentoCliente: 2, precioVenta: 980 }); // lo que mandaría la pantalla
    expect(r.status).toBe(200);
    expect(r.body.descuentoSolicitado).toMatchObject({ descuentoPct: 2, sobreLista: 2, estado: 'Pendiente' });
    expect(r.body.unidad).toMatchObject({ descuentoPendiente: true, precioVenta: 1000 });

    const u = await fila(id);
    expect(u.descuento_cliente ?? null).toBeNull();
    expect(num(u.descuento_pendiente)).toBe(1);
    expect(num(u.precio_venta)).toBe(1000);
    const d = await dr(u.descuento_solicitud_id as string);
    expect(d.estado).toBe('Pendiente');
    expect(num(d.descuento_pct)).toBe(2);
    expect(num(d.precio_solicitado)).toBe(980);

    const units = await request(app).get('/api/units').set(auth(T.admin));
    const vista = (units.body as Array<Record<string, unknown>>).find(x => x.id === id)!;
    expect(vista.descuentoPendiente).toBe(true);
    expect(vista.descuentoSolicitadoPct).toBe(2);
  });

  it('al aprobarse se aplica el descuento y se recalcula el precio; rechazada, la unidad queda igual', async () => {
    const id = await deptoReservado('D1-RESOL');
    await request(app).patch(`/api/units/${id}`).set(auth(T.ventas)).send({ descuentoCliente: 2 });
    const drId = (await fila(id)).descuento_solicitud_id as string;
    const ap = await request(app).post(`/api/discount-requests/${drId}/approve`).set(auth(T.jefe)).send({});
    expect(ap.body.estado).toBe('Aprobado');
    let u = await fila(id);
    expect(num(u.descuento_cliente)).toBe(2);
    expect(num(u.descuento_pendiente)).toBe(0);
    expect(num(u.precio_venta)).toBe(980);

    // Nueva subida, esta vez rechazada.
    await request(app).patch(`/api/units/${id}`).set(auth(T.ventas)).send({ descuentoCliente: 3 });
    const drId2 = (await fila(id)).descuento_solicitud_id as string;
    expect(drId2).not.toBe(drId);
    const rj = await request(app).post(`/api/discount-requests/${drId2}/reject`).set(auth(T.jefe)).send({ motivo: 'no' });
    expect(rj.status).toBe(200);
    u = await fila(id);
    expect(num(u.descuento_cliente)).toBe(2);
    expect(num(u.descuento_pendiente)).toBe(0);
    expect(num(u.precio_venta)).toBe(980);
  });

  it('con una solicitud pendiente nadie salvo Admin cambia el descuento; Admin la cancela', async () => {
    const id = await deptoReservado('D1-LOCK');
    await request(app).patch(`/api/units/${id}`).set(auth(T.ventas)).send({ descuentoCliente: 2 });
    const drId = (await fila(id)).descuento_solicitud_id as string;
    for (const t of [T.ventas, T.jefe, T.sup]) {
      const r = await request(app).patch(`/api/units/${id}`).set(auth(t)).send({ descuentoCliente: 1 });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('DESCUENTO_PENDIENTE');
    }
    const a = await request(app).patch(`/api/units/${id}`).set(auth(T.admin)).send({ descuentoCliente: 5 });
    expect(a.status).toBe(200);
    expect((await dr(drId)).estado).toBe('Cancelado');
    const u = await fila(id);
    expect(num(u.descuento_cliente)).toBe(5);
    expect(num(u.descuento_pendiente)).toBe(0);
  });

  it('topes directos: JefeSala hasta 3%, Supervisor hasta 8%, Admin sin tope', async () => {
    const j = await deptoReservado('D1-JEFE-OK');
    expect((await request(app).patch(`/api/units/${j}`).set(auth(T.jefe)).send({ descuentoCliente: 3 })).status).toBe(200);
    expect(num((await fila(j)).descuento_cliente)).toBe(3);

    const s = await deptoReservado('D1-SUP-OK');
    expect((await request(app).patch(`/api/units/${s}`).set(auth(T.sup)).send({ descuentoCliente: 8 })).status).toBe(200);
    expect(num((await fila(s)).descuento_cliente)).toBe(8);
    const s2 = await deptoReservado('D1-SUP-NO');
    const sNo = await request(app).patch(`/api/units/${s2}`).set(auth(T.sup)).send({ descuentoCliente: 9 });
    expect(sNo.status).toBe(403);
    expect(sNo.body.code).toBe('DESCUENTO_SOBRE_MAXIMO');

    const a = await deptoReservado('D1-ADMIN');
    expect((await request(app).patch(`/api/units/${a}`).set(auth(T.admin)).send({ descuentoCliente: 15 })).status).toBe(200);
    expect(num((await fila(a)).descuento_cliente)).toBe(15);

    const v = await deptoReservado('D1-VENTAS-NO');
    expect((await request(app).patch(`/api/units/${v}`).set(auth(T.ventas)).send({ descuentoCliente: 9 })).status).toBe(403);
  });

  it('JefeSala sobre su tope: la solicitud nace visada por él y la aprueba el Supervisor', async () => {
    const id = await deptoReservado('D1-JEFE-B2');
    const r = await request(app).patch(`/api/units/${id}`).set(auth(T.jefe)).send({ descuentoCliente: 5 });
    expect(r.body.descuentoSolicitado.estado).toBe('AprobadoJefe');
    const drId = (await fila(id)).descuento_solicitud_id as string;
    const pendSup = await request(app).get('/api/discount-requests/pending').set(auth(T.sup));
    expect((pendSup.body as Array<{ id: string }>).some(x => x.id === drId)).toBe(true);
    await request(app).post(`/api/discount-requests/${drId}/approve`).set(auth(T.sup)).send({});
    expect(num((await fila(id)).descuento_cliente)).toBe(5);
    expect(num((await fila(id)).precio_venta)).toBe(950);
  });

  it('bajar el descuento es directo para cualquier rol', async () => {
    const id = await deptoReservado('D1-BAJA');
    await request(app).patch(`/api/units/${id}`).set(auth(T.admin)).send({ descuentoCliente: 5 });
    const r = await request(app).patch(`/api/units/${id}`).set(auth(T.ventas)).send({ descuentoCliente: 1 });
    expect(r.status).toBe(200);
    expect(r.body.descuentoSolicitado).toBeUndefined();
    expect(num((await fila(id)).descuento_cliente)).toBe(1);
  });

  it('un descuento ya aprobado (p. ej. en la cotización) va directo', async () => {
    const id = await deptoReservado('D1-COTIZ');
    const pre = await request(app).post('/api/discount-requests').set(auth(T.ventas))
      .send({ projectId: 'p1', unitId: id, unitNumero: 'D1-COTIZ', precioSolicitado: 975 }); // 2,5%
    await request(app).post(`/api/discount-requests/${pre.body.id}/approve`).set(auth(T.jefe)).send({});
    const r = await request(app).patch(`/api/units/${id}`).set(auth(T.ventas)).send({ descuentoCliente: 2.5 });
    expect(r.body.descuentoSolicitado).toBeUndefined();
    expect(num((await fila(id)).descuento_cliente)).toBe(2.5);
  });

  it('una pantalla con la foto vieja (solicitud ya aprobada) no revierte el descuento aprobado', async () => {
    const id = await deptoReservado('D1-FOTO');
    await request(app).patch(`/api/units/${id}`).set(auth(T.ventas)).send({ descuentoCliente: 2 });
    const drId = (await fila(id)).descuento_solicitud_id as string;
    await request(app).post(`/api/discount-requests/${drId}/approve`).set(auth(T.jefe)).send({});
    // La pantalla del vendedor sigue mostrando "pendiente" con el descuento anterior.
    const r = await request(app).patch(`/api/units/${id}`).set(auth(T.ventas))
      .send({ descuentoCliente: null, descuentoPendiente: true, descuentoSolicitudId: drId, precioVenta: 1000, observaciones: 'nota' });
    expect(r.status).toBe(200);
    expect(r.body.unidad).toMatchObject({ descuentoCliente: 2, descuentoPendiente: false, precioVenta: 980 });
    const u = await fila(id);
    expect(num(u.descuento_cliente)).toBe(2);
    expect(num(u.precio_venta)).toBe(980);
    expect(u.observaciones).toBe('nota'); // el resto del guardado sí se aplica
  });

  it('bodega vinculada: su descuento se pide aparte y el total del depto se recalcula al resolverse', async () => {
    await crearUnidad('D1-B1', { type: 'Bodega', estado: 'Libre Asignación', precioLista: 100 });
    const depto = await deptoReservado('D1-LINK');
    expect((await request(app).patch(`/api/units/${depto}`).set(auth(T.admin)).send({ bodegas: ['D1-B1'] })).status).toBe(200);
    const bodegaId = (await pool.query("SELECT id FROM units WHERE numero = 'D1-B1'")).rows[0].id as string;
    // La pantalla guarda primero el depto con el total que incluye el 5% de la bodega...
    await request(app).patch(`/api/units/${depto}`).set(auth(T.ventas)).send({ precioVenta: 1095 });
    // ...y después la bodega: Ventas no puede dar descuento directo, queda como solicitud.
    const rb = await request(app).patch(`/api/units/${bodegaId}`).set(auth(T.ventas)).send({ descuentoCliente: 5, descuentoPct: 5 });
    expect(rb.body.descuentoSolicitado.estado).toBe('Pendiente');
    expect(num((await fila(depto)).precio_venta)).toBe(1100); // el total vuelve al vigente
    const drId = (await fila(bodegaId)).descuento_solicitud_id as string;
    // 5% > tope de JefeSala (3%): JefeSala visa y aprueba el Supervisor.
    expect((await request(app).post(`/api/discount-requests/${drId}/approve`).set(auth(T.jefe)).send({})).body.estado).toBe('AprobadoJefe');
    expect(num((await fila(bodegaId)).descuento_pendiente)).toBe(1); // visado no es aprobado
    await request(app).post(`/api/discount-requests/${drId}/approve`).set(auth(T.sup)).send({});
    expect(num((await fila(bodegaId)).descuento_cliente)).toBe(5);
    expect(num((await fila(depto)).precio_venta)).toBe(1095);
  });

  it('con bono pie el precio recalculado es el valor total (igual que la pantalla)', async () => {
    const id = await crearUnidad('D1-BONO', {}, 'p-bono');
    await pool.query('UPDATE units SET aplica_bono_pie = 1 WHERE id = $1', [id]);
    await request(app).patch(`/api/units/${id}`).set(auth(T.ventas)).send({ descuentoCliente: 2 });
    const drId = (await fila(id)).descuento_solicitud_id as string;
    // Admin aprueba (el JefeSala seed no está asignado a p-bono).
    await request(app).post(`/api/discount-requests/${drId}/approve`).set(auth(T.admin)).send({});
    // 1000 × 0,98 = 980 → / (1 − 0,10) = 1088,89
    expect(num((await fila(id)).precio_venta)).toBeCloseTo(1088.89, 2);
  });

  it('liberar o reasignar la unidad cancela el descuento pendiente', async () => {
    const id = await deptoReservado('D1-LIBERA');
    await request(app).patch(`/api/units/${id}`).set(auth(T.ventas)).send({ descuentoCliente: 2 });
    const drId = (await fila(id)).descuento_solicitud_id as string;
    expect((await request(app).post(`/api/units/${id}/liberar`).set(auth(T.admin)).send({})).status).toBe(200);
    expect((await dr(drId)).estado).toBe('Cancelado');
    expect(num((await fila(id)).descuento_pendiente)).toBe(0);
  });
});

// ── Caso 6 ─────────────────────────────────────────────────────────────────────
describe('Caso 6 — cancelar solo una solicitud de descuento pendiente', () => {
  it('una ya aprobada no se puede cancelar (409); una pendiente de Unit Detail libera la unidad', async () => {
    const id = await deptoReservado('C6-1');
    const pre = await request(app).post('/api/discount-requests').set(auth(T.ventas))
      .send({ projectId: 'p1', unitId: id, unitNumero: 'C6-1', precioSolicitado: 990 });
    await request(app).post(`/api/discount-requests/${pre.body.id}/approve`).set(auth(T.jefe)).send({});
    const c = await request(app).post(`/api/discount-requests/${pre.body.id}/cancel`).set(auth(T.ventas)).send({});
    expect(c.status).toBe(409);
    expect((await dr(pre.body.id)).estado).toBe('Aprobado');

    await request(app).patch(`/api/units/${id}`).set(auth(T.ventas)).send({ descuentoCliente: 3 });
    const drId = (await fila(id)).descuento_solicitud_id as string;
    expect((await request(app).post(`/api/discount-requests/${drId}/cancel`).set(auth(T.ventas)).send({})).status).toBe(200);
    expect(num((await fila(id)).descuento_pendiente)).toBe(0);
  });
});

// ── Casos 3, 4, 5 y 7 ──────────────────────────────────────────────────────────
describe('Solicitudes de cronograma y acceso por proyecto', () => {
  async function escriturada(numero: string, plan: unknown[], projectId = 'p1') {
    const id = await crearUnidad(numero, {}, projectId);
    const cli = await crearCliente(`Cli ${numero}`, projectId);
    await request(app).patch(`/api/units/${id}`).set(auth(T.admin)).send({ estado: 'Reservado', clienteId: cli });
    await request(app).patch(`/api/units/${id}`).set(auth(T.admin)).send({ estado: 'Escriturado', planPagos: plan });
    return id;
  }
  const pedir = (unitId: string, accion: string, pago: unknown, token = T.jefe, extra: Record<string, unknown> = {}) =>
    request(app).post('/api/approval-requests').set(auth(token))
      .send({ tipo: 'cronograma_pago', unitId, projectId: 'p1', descripcion: accion, datos: { accion, pago }, ...extra });

  it('caso 7: por API solo se crean solicitudes de cronograma, y completas', async () => {
    const id = await escriturada('C7-1', []);
    const r1 = await request(app).post('/api/approval-requests').set(auth(T.ventas)).send({ tipo: 'reserva', unitId: id, projectId: 'p1' });
    expect(r1.status).toBe(400);
    const r2 = await request(app).post('/api/approval-requests').set(auth(T.ventas)).send({ tipo: 'cronograma_pago', unitId: id, projectId: 'p1' });
    expect(r2.status).toBe(400);
    const lectura = await login('lectura@danacorp.cl', 'lectura123');
    expect((await pedir(id, 'agregar', { uid: 'x', id: 'X' }, lectura)).status).toBe(403);
  });

  it('caso 4: eliminar borra solo la fila pedida (por uid), aunque haya labels repetidos', async () => {
    const id = await escriturada('C4-1', [
      { uid: 'a', id: 'Cuota 1', amount: '100', status: 'Pendiente' },
      { uid: 'b', id: 'Cuota 1', amount: '200', status: 'Pendiente' },
    ]);
    const s = await pedir(id, 'eliminar', { uid: 'b', id: 'Cuota 1' });
    expect((await request(app).post(`/api/approval-requests/${s.body.id}/aprobar`).set(auth(T.sup)).send({})).status).toBe(200);
    const plan = JSON.parse((await fila(id)).plan_pagos as string) as Array<{ uid: string }>;
    expect(plan.map(p => p.uid)).toEqual(['a']);
  });

  it('caso 5: aprobar un cambio de cronograma de una unidad liberada o con otro cliente no escribe nada', async () => {
    const id = await escriturada('C5-1', []);
    const s = await pedir(id, 'agregar', { uid: 'z', id: 'Cuota 1', amount: '10', status: 'Pendiente' });
    expect((await solicitud(s.body.id)).datos).toMatchObject({ clienteId: (await fila(id)).cliente_id });
    await pool.query("UPDATE units SET estado = 'Disponible', cliente_id = NULL, plan_pagos = '[]' WHERE id = $1", [id]);
    const ap = await request(app).post(`/api/approval-requests/${s.body.id}/aprobar`).set(auth(T.sup)).send({});
    expect(ap.status).toBe(409);
    expect(JSON.parse((await fila(id)).plan_pagos as string)).toEqual([]);
    expect((await solicitud(s.body.id)).estado).toBe('cancelado');
  });

  it('caso 3: el proyecto sale de la unidad, y Supervisor solo ve/resuelve sus proyectos', async () => {
    const ajena = await escriturada('C3-P2', [], 'p2');
    // Ventas (asignado a p1) declara projectId p1 para una unidad de p2.
    const r = await pedir(ajena, 'agregar', { uid: 'q', id: 'X' }, T.ventas, { projectId: 'p1' });
    expect(r.status).toBe(403);

    // Solicitud legítima de p2 (la crea Admin) y una de p1.
    const sP2 = await pedir(ajena, 'agregar', { uid: 'q', id: 'X', amount: '1', status: 'Pendiente' }, T.admin);
    expect(sP2.status).toBe(200);
    expect((await solicitud(sP2.body.id)).project_id).toBe('p2');
    const propia = await escriturada('C3-P1', []);
    const sP1 = await pedir(propia, 'agregar', { uid: 'w', id: 'Y', amount: '1', status: 'Pendiente' });

    const lista = await request(app).get('/api/approval-requests').set(auth(T.sup));
    const ids = (lista.body as Array<{ id: string }>).map(x => x.id);
    expect(ids).toContain(sP1.body.id);
    expect(ids).not.toContain(sP2.body.id);
    const listaAdmin = await request(app).get('/api/approval-requests').set(auth(T.admin));
    expect((listaAdmin.body as Array<{ id: string }>).map(x => x.id)).toContain(sP2.body.id);

    for (const accion of ['aprobar', 'rechazar']) {
      const x = await request(app).post(`/api/approval-requests/${sP2.body.id}/${accion}`).set(auth(T.sup)).send({});
      expect(x.status).toBe(403);
    }
    expect((await solicitud(sP2.body.id)).estado).toBe('pendiente');
  });

  it('caso 3: una reserva de otro proyecto tampoco la resuelve el Supervisor', async () => {
    const id = await crearUnidad('C3-RES', {}, 'p2');
    const cli = await crearCliente('Cli C3-RES', 'p2');
    await pool.query("UPDATE units SET estado = 'Reservado', cliente_id = $2 WHERE id = $1", [id, cli]);
    await pool.query(`INSERT INTO approval_requests (id, tipo, estado, solicitado_por, unit_id, project_id, descripcion)
      VALUES ('ar-c3', 'reserva', 'pendiente', 'u2', $1, 'p2', 'x')`, [id]);
    const r = await request(app).post('/api/approval-requests/ar-c3/rechazar').set(auth(T.sup)).send({});
    expect(r.status).toBe(403);
    expect((await fila(id)).estado).toBe('Reservado');
  });
});

// ── Caso 8 ─────────────────────────────────────────────────────────────────────
describe('Caso 8 — Disponible no salta a Promesado/Escriturado sin reservar', () => {
  it('Ventas y JefeSala reciben 409 (o el 403 previo de Ventas→Escriturado); Admin y Supervisor pueden', async () => {
    for (const [token, estado, esperado] of [
      [T.ventas, 'Promesado', 409], [T.jefe, 'Promesado', 409], [T.jefe, 'Escriturado', 409], [T.ventas, 'Escriturado', 403],
    ] as const) {
      const id = await crearUnidad(`C8-${estado}-${esperado}-${token.slice(-4)}`);
      const cli = await crearCliente('Cli C8');
      const r = await request(app).patch(`/api/units/${id}`).set(auth(token)).send({ estado, clienteId: cli });
      expect(r.status).toBe(esperado);
      expect((await fila(id)).estado).toBe('Disponible');
    }
    for (const token of [T.admin, T.sup]) {
      const id = await crearUnidad(`C8-OK-${token.slice(-4)}`);
      const cli = await crearCliente('Cli C8 ok');
      const r = await request(app).patch(`/api/units/${id}`).set(auth(token)).send({ estado: 'Promesado', clienteId: cli });
      expect(r.status).toBe(200);
      expect((await fila(id)).estado).toBe('Promesado');
    }
  });
});
