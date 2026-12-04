import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { AMU_253_PROJECT_ID } from '../leadsAmunategui';

// Reparto de leads web (leadAssignment.ts): turno por proyecto, menor carga, lock por proyecto,
// solo canal Web, pool vacío = no-op, avisos al ejecutivo (app + correo) y backfill.
// Corre contra Postgres real (schema aislado por proceso, ver tests/test-db.ts).

const sendMail = vi.fn(async (_mensaje: { to: string; from: string; subject: string; text: string }) => ({ messageId: 'x' }));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail }) },
  createTransport: () => ({ sendMail }),
}));

const ORIGIN = 'https://danacorp.cl';
const P_A = 'proj-a';
const P_B = 'proj-b';

function rutValido(n: number): string {
  const cuerpo = String(10_000_000 + n);
  let suma = 0;
  let mul = 2;
  for (let i = cuerpo.length - 1; i >= 0; i--) {
    suma += Number(cuerpo[i]) * mul;
    mul = mul === 7 ? 2 : mul + 1;
  }
  const r = 11 - (suma % 11);
  const dv = r === 11 ? '0' : r === 10 ? 'K' : String(r);
  return `${cuerpo}-${dv}`;
}

let app: import('express').Express;
let pool: import('pg').Pool;
let dbMod: typeof import('../db');
let la: typeof import('../leadAssignment');
let preparedTestDb: import('./test-db').PreparedTestDatabase | undefined;
let adminToken = '';
let ventasToken = '';
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function crearUsuario(o: {
  id: string; name: string; role?: string; recibe?: boolean; activo?: boolean; proyectos?: string[]; email?: string;
}): Promise<void> {
  await pool.query(
    `INSERT INTO users (id, name, email, password_hash, role, company, assigned_project_ids, activo, recibe_leads)
     VALUES ($1, $2, $3, 'x', $4, 'Danacorp', $5::jsonb, $6, $7)
     ON CONFLICT (id) DO UPDATE SET recibe_leads = EXCLUDED.recibe_leads, activo = EXCLUDED.activo,
       role = EXCLUDED.role, assigned_project_ids = EXCLUDED.assigned_project_ids`,
    [o.id, o.name, o.email ?? `${o.id}@test.cl`, o.role ?? 'Supervisor', JSON.stringify(o.proyectos ?? []),
      o.activo ?? true, o.recibe ?? false],
  );
}

let seq = 0;
let ipSeq = 0;
const lead = (extra: Record<string, unknown> = {}) => {
  seq++;
  return {
    nombre: `Lead ${seq}`,
    email: `lead${seq}@example.com`,
    telefono: '+56 9 1234 5678',
    rut: rutValido(seq),
    tipologia: 'estudio',
    rango_renta: '1500000-2500000',
    mensaje: 'Hola',
    consentimiento: true,
    website: '',
    ...extra,
  };
};
const postForm = (body: object) =>
  request(app).post('/api/leads/amunategui253').set('Origin', ORIGIN)
    .set('X-Forwarded-For', `203.0.113.${(ipSeq++ % 250) + 1}`).send(body);

const ejecutivoDe = async (clientId: string) =>
  (await pool.query('SELECT ejecutivo_id FROM clients WHERE id = $1', [clientId])).rows[0]?.ejecutivo_id as string | null;

async function conteoPorEjecutivo(projectId: string): Promise<Record<string, number>> {
  const r = await pool.query(
    `SELECT COALESCE(ejecutivo_id, '(nadie)') AS e, COUNT(*)::int AS n FROM clients WHERE project_id = $1 GROUP BY 1`,
    [projectId],
  );
  return Object.fromEntries(r.rows.map(x => [x.e, x.n]));
}

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret-0123456789-abcdefghij-xyz';
  process.env.LEADS_NOTIFY_ENABLED = 'false';
  process.env.LEADS_RATE_MAX = '1000';
  const testDb = await import('./test-db');
  preparedTestDb = await testDb.prepareIsolatedTestSchema();
  dbMod = await import('../db');
  pool = dbMod.pool;
  await dbMod.ensureSchema();
  const { ensureLeadsWebSchema } = await import('../leadsAmunategui');
  await ensureLeadsWebSchema();
  la = await import('../leadAssignment');
  await pool.query('TRUNCATE leads_web, clients, projects, users, notifications RESTART IDENTITY CASCADE');
  for (const [id, nombre] of [[AMU_253_PROJECT_ID, 'AMU 253'], [P_A, 'Proyecto A'], [P_B, 'Proyecto B']]) {
    await pool.query(`INSERT INTO projects (id, nombre, fecha_creacion, archivado) VALUES ($1, $2, '04-11-2026', false)`, [id, nombre]);
  }
  const { seedUsers } = await import('../scripts/seed-users');
  await seedUsers();
  const srv = await import('../server');
  app = srv.app;
  adminToken = (await request(app).post('/api/auth/login').send({ email: 'admin@danacorp.cl', password: 'admin123' })).body.token;
  ventasToken = (await request(app).post('/api/auth/login').send({ email: 'vendedor@danacorp.cl', password: 'vendedor123' })).body.token;
});

afterAll(async () => {
  if (pool) await pool.end();
  if (preparedTestDb) {
    const { dropIsolatedTestSchema } = await import('./test-db');
    await dropIsolatedTestSchema(preparedTestDb);
  }
});

beforeEach(async () => {
  delete process.env.LEADS_ASSIGN_EXCLUDE_PROJECT_IDS;
  process.env.LEADS_NOTIFY_ENABLED = 'false';
  sendMail.mockClear();
  await pool.query('TRUNCATE leads_web, clients, notifications RESTART IDENTITY CASCADE');
  // Ningún usuario de prueba recibe leads salvo que el test lo marque.
  await pool.query(`DELETE FROM users WHERE id LIKE 'ej-%'`);
  await pool.query(`UPDATE users SET recibe_leads = false`);
});

describe('migración recibe_leads', () => {
  it('la columna existe, es booleana, NOT NULL y con default false (nadie reparte por defecto)', async () => {
    const r = await pool.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'users' AND column_name = 'recibe_leads' AND table_schema = current_schema()`,
    );
    expect(r.rows[0].data_type).toBe('boolean');
    expect(r.rows[0].is_nullable).toBe('NO');
    expect(r.rows[0].column_default).toBe('false');
    const marcados = await pool.query('SELECT COUNT(*)::int AS n FROM users WHERE recibe_leads');
    expect(marcados.rows[0].n).toBe(0);
  });

  it('ensureLeadAssignmentSchema es idempotente', async () => {
    await la.ensureLeadAssignmentSchema();
    await la.ensureLeadAssignmentSchema();
  });
});

describe('esCanalConTurno', () => {
  it('solo el canal Web entra al turno', () => {
    expect(la.esCanalConTurno('Web')).toBe(true);
    expect(la.esCanalConTurno('web-amunategui253')).toBe(true);
    expect(la.esCanalConTurno('Sala de Ventas')).toBe(false);
    expect(la.esCanalConTurno(null)).toBe(false);
    expect(la.esCanalConTurno(undefined)).toBe(false);
  });
});

describe('pool vacío = no-op', () => {
  it('el lead del formulario se guarda sin ejecutivo y sin notificaciones', async () => {
    const r = await postForm(lead());
    expect(r.status).toBe(201);
    expect(await ejecutivoDe(r.body.clientId)).toBeNull();
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM notifications')).rows[0].n).toBe(0);
  });

  it('la respuesta pública del formulario no revela al ejecutivo', async () => {
    await crearUsuario({ id: 'ej-1', name: 'Ana', recibe: true });
    const r = await postForm(lead());
    expect(Object.keys(r.body).sort()).toEqual(['clientId', 'duplicate', 'id', 'ok']);
  });
});

describe('elegibilidad del pool', () => {
  it('excluye inactivos, sin marca, Lectura y Ventas/JefeSala sin el proyecto; incluye Supervisor/Admin', async () => {
    await crearUsuario({ id: 'ej-ok-sup', name: 'Sup Ok', role: 'Supervisor', recibe: true });
    await crearUsuario({ id: 'ej-ok-adm', name: 'Zeta Admin', role: 'Admin', recibe: true });
    await crearUsuario({ id: 'ej-ok-ven', name: 'Ven Con Proyecto', role: 'Ventas', recibe: true, proyectos: [P_A] });
    await crearUsuario({ id: 'ej-no-inact', name: 'Inactivo', recibe: true, activo: false });
    await crearUsuario({ id: 'ej-no-marca', name: 'Sin Marca', recibe: false });
    await crearUsuario({ id: 'ej-no-lect', name: 'Lectura', role: 'Lectura', recibe: true });
    await crearUsuario({ id: 'ej-no-ven', name: 'Ven Otro Proyecto', role: 'Ventas', recibe: true, proyectos: [P_B] });
    await crearUsuario({ id: 'ej-ok-jefe', name: 'Jefe Con Proyecto', role: 'JefeSala', recibe: true, proyectos: [P_A] });

    const enA = (await la.poolDelProyecto(dbMod.db, P_A)).map(p => p.id).sort();
    expect(enA).toEqual(['ej-ok-adm', 'ej-ok-jefe', 'ej-ok-sup', 'ej-ok-ven']);
    const enB = (await la.poolDelProyecto(dbMod.db, P_B)).map(p => p.id).sort();
    expect(enB).toEqual(['ej-no-ven', 'ej-ok-adm', 'ej-ok-sup']);
  });

  it('un proyecto en LEADS_ASSIGN_EXCLUDE_PROJECT_IDS nunca entra al turno', async () => {
    await crearUsuario({ id: 'ej-1', name: 'Ana', recibe: true });
    process.env.LEADS_ASSIGN_EXCLUDE_PROJECT_IDS = `otro, ${P_A}`;
    const elegido = await dbMod.withTx(tx => la.elegirEjecutivoPorTurno(tx, P_A));
    expect(elegido).toBeNull();
    const enB = await dbMod.withTx(tx => la.elegirEjecutivoPorTurno(tx, P_B));
    expect(enB?.id).toBe('ej-1');
  });
});

describe('reparto uniforme (formulario web AMU 253)', () => {
  it('6 leads entre 3 ejecutivos: 2 a cada uno, y todos con aviso en la app', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    await crearUsuario({ id: 'ej-b', name: 'Beto', recibe: true });
    await crearUsuario({ id: 'ej-c', name: 'Cata', recibe: true });
    for (let i = 0; i < 6; i++) expect((await postForm(lead())).status).toBe(201);
    expect(await conteoPorEjecutivo(AMU_253_PROJECT_ID)).toEqual({ 'ej-a': 2, 'ej-b': 2, 'ej-c': 2 });
    const n = await pool.query(`SELECT para_user_id, COUNT(*)::int AS n FROM notifications GROUP BY 1 ORDER BY 1`);
    expect(n.rows.map(r => [r.para_user_id, r.n])).toEqual([['ej-a', 2], ['ej-b', 2], ['ej-c', 2]]);
  });

  it('menor carga: quien ya tiene clientes en el proyecto recibe después', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    await crearUsuario({ id: 'ej-b', name: 'Beto', recibe: true });
    // Ana ya tiene 2 clientes manuales en AMU 253.
    for (const i of [1, 2]) {
      await pool.query(
        `INSERT INTO clients (id, project_id, nombre, rut, ejecutivo_id, estado, canal_registro, historial, documents)
         VALUES ($1, $2, $3, $4, 'ej-a', 'Activo', 'Sala de Ventas', '[]', '[]')`,
        [`m-${i}`, AMU_253_PROJECT_ID, `Manual ${i}`, rutValido(900 + i)],
      );
    }
    for (let i = 0; i < 4; i++) await postForm(lead());
    const c = await conteoPorEjecutivo(AMU_253_PROJECT_ID);
    // 2 + 4 nuevos repartidos hasta igualar: Ana 3, Beto 3 → los 4 nuevos fueron B, B, A?, ...
    expect(c['ej-a']).toBe(3);
    expect(c['ej-b']).toBe(3);
  });

  it('no cuenta clientes Cerrado/Desistido en la carga', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    await crearUsuario({ id: 'ej-b', name: 'Beto', recibe: true });
    await pool.query(
      `INSERT INTO clients (id, project_id, nombre, rut, ejecutivo_id, estado, canal_registro, historial, documents)
       VALUES ('c-1', $1, 'Cerrado 1', $2, 'ej-a', 'Cerrado', 'Web', '[]', '[]'),
              ('c-2', $1, 'Desistido 1', $3, 'ej-a', 'Desistido', 'Web', '[]', '[]')`,
      [AMU_253_PROJECT_ID, rutValido(801), rutValido(802)],
    );
    const r = await postForm(lead());
    // Con carga 0 y 0 gana el desempate por nombre: Ana (los cerrados no pesan).
    expect(await ejecutivoDe(r.body.clientId)).toBe('ej-a');
  });

  it('deja un registro en el historial del cliente', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    const r = await postForm(lead());
    const h = JSON.parse((await pool.query('SELECT historial FROM clients WHERE id = $1', [r.body.clientId])).rows[0].historial);
    expect(h.some((e: { descripcion?: string }) => (e.descripcion ?? '').includes('Ana'))).toBe(true);
  });

  it('es seguro con concurrencia: 12 leads simultáneos entre 3 ejecutivos quedan 4/4/4', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    await crearUsuario({ id: 'ej-b', name: 'Beto', recibe: true });
    await crearUsuario({ id: 'ej-c', name: 'Cata', recibe: true });
    const resp = await Promise.all(Array.from({ length: 12 }, () => postForm(lead())));
    expect(resp.every(r => r.status === 201)).toBe(true);
    expect(await conteoPorEjecutivo(AMU_253_PROJECT_ID)).toEqual({ 'ej-a': 4, 'ej-b': 4, 'ej-c': 4 });
  });
});

describe('lead repetido en el formulario', () => {
  it('si el cliente ya tiene ejecutivo, se queda con él', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    await crearUsuario({ id: 'ej-b', name: 'Beto', recibe: true });
    const body = lead();
    const primero = await postForm(body);
    const dueño = await ejecutivoDe(primero.body.clientId);
    expect(dueño).toBe('ej-a');
    // Lo reasigna a mano a Beto y el cliente vuelve a cotizar.
    await pool.query(`UPDATE clients SET ejecutivo_id = 'ej-b' WHERE id = $1`, [primero.body.clientId]);
    const otra = await postForm({ ...body, mensaje: 'De nuevo' });
    expect(otra.status).toBe(200);
    expect(otra.body.duplicate).toBe(true);
    expect(await ejecutivoDe(primero.body.clientId)).toBe('ej-b');
  });

  it('si el cliente existente no tiene ejecutivo, le toca turno', async () => {
    const body = lead();
    const primero = await postForm(body); // pool vacío: queda sin ejecutivo
    expect(await ejecutivoDe(primero.body.clientId)).toBeNull();
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    const otra = await postForm({ ...body, mensaje: 'De nuevo' });
    expect(otra.body.duplicate).toBe(true);
    expect(await ejecutivoDe(primero.body.clientId)).toBe('ej-a');
  });
});

describe('turno por proyecto, alta manual (POST /api/clients)', () => {
  const crear = (id: string, projectId: string, canalRegistro: string, extra: Record<string, unknown> = {}) =>
    request(app).post('/api/clients').set(auth(adminToken)).send({
      id, projectId, nombre: `Cliente ${id}`, rut: rutValido(Math.abs(id.length * 1000 + seq++)), email: `${id}@x.cl`,
      telefono: '912345678', estado: 'Prospecto', canalRegistro, ...extra,
    });

  it('cada proyecto tiene su propio turno', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    await crearUsuario({ id: 'ej-b', name: 'Beto', recibe: true });
    const r1 = await crear('a1', P_A, 'Web');
    const r2 = await crear('a2', P_A, 'Web');
    const r3 = await crear('b1', P_B, 'Web');
    expect(r1.body.ejecutivoId).toBe('ej-a');
    expect(r2.body.ejecutivoId).toBe('ej-b');
    // En el proyecto B el turno arranca de cero: vuelve a tocarle a Ana.
    expect(r3.body.ejecutivoId).toBe('ej-a');
    expect(await ejecutivoDe('b1')).toBe('ej-a');
  });

  it('Sala de Ventas NO entra al turno: se queda con quien lo registra', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    const sinEj = await crear('s1', P_A, 'Sala de Ventas');
    expect(sinEj.body.ejecutivoId).toBeUndefined();
    expect(await ejecutivoDe('s1')).toBeNull();
    const conEj = await crear('s2', P_A, 'Sala de Ventas', { ejecutivoId: 'u1' });
    expect(conEj.status).toBe(200);
    expect(await ejecutivoDe('s2')).toBe('u1');
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM notifications')).rows[0].n).toBe(0);
  });

  it('Web con ejecutivo explícito lo respeta', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    await crear('w1', P_A, 'Web', { ejecutivoId: 'u1' });
    expect(await ejecutivoDe('w1')).toBe('u1');
  });

  it('pool vacío: Web queda sin asignar, como antes', async () => {
    const r = await crear('w2', P_A, 'Web');
    expect(r.status).toBe(200);
    expect(await ejecutivoDe('w2')).toBeNull();
  });

  it('un segundo POST del mismo cliente (upsert) no borra el ejecutivo asignado', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    const r = await crear('u-1', P_A, 'Web');
    expect(r.body.ejecutivoId).toBe('ej-a');
    // El frontend reenvía el cliente sin ejecutivoId (p. ej. tras la carga masiva).
    const again = await crear('u-1', P_A, 'Web', { nombre: 'Cliente renombrado' });
    expect(again.status).toBe(200);
    expect(await ejecutivoDe('u-1')).toBe('ej-a');
  });

  it('avisa al ejecutivo en la app y por correo (misma config SMTP que Tatiana)', async () => {
    process.env.LEADS_NOTIFY_ENABLED = 'true';
    process.env.LEADS_SMTP_HOST = 'smtp.test';
    process.env.LEADS_SMTP_FROM = 'sofia@sanvest.cl';
    await crearUsuario({ id: 'ej-a', name: 'Ana', email: 'ana@danacorp.cl', recibe: true });
    await crear('n1', P_A, 'Web');
    const n = await pool.query(`SELECT para_user_id, titulo, related_id, link_view FROM notifications`);
    expect(n.rows).toEqual([{ para_user_id: 'ej-a', titulo: 'Nuevo lead asignado', related_id: 'n1', link_view: 'clients' }]);
    await vi.waitFor(() => expect(sendMail).toHaveBeenCalledTimes(1));
    const mail = sendMail.mock.calls[0][0];
    expect(mail.to).toBe('ana@danacorp.cl');
    expect(mail.from).toBe('sofia@sanvest.cl');
    expect(mail.subject).toContain('Proyecto A');
    expect(mail.text).toContain('Cliente n1');
  });

  it('LEADS_ASSIGN_NOTIFY_CC manda un aviso a Tatiana por cada lead, además del correo al ejecutivo', async () => {
    process.env.LEADS_NOTIFY_ENABLED = 'true';
    process.env.LEADS_SMTP_HOST = 'smtp.test';
    process.env.LEADS_ASSIGN_NOTIFY_CC = 'trojas@danacorp.cl';
    await crearUsuario({ id: 'ej-a', name: 'Ana', email: 'ana@danacorp.cl', recibe: true });
    await crear('n-cc', P_A, 'Web');
    await vi.waitFor(() => expect(sendMail).toHaveBeenCalledTimes(2));
    const destinos = sendMail.mock.calls.map(c => c[0].to).sort();
    expect(destinos).toEqual(['ana@danacorp.cl', 'trojas@danacorp.cl']);
    const aviso = sendMail.mock.calls.map(c => c[0]).find(m => m.to === 'trojas@danacorp.cl')!;
    expect(aviso.subject).toContain('Ana');
    expect(aviso.text).toContain('Cliente n-cc');
    delete process.env.LEADS_ASSIGN_NOTIFY_CC;
    delete process.env.LEADS_SMTP_HOST;
  });

  it('con LEADS_NOTIFY_EJECUTIVO=false el aviso a Tatiana igual sale', async () => {
    process.env.LEADS_NOTIFY_ENABLED = 'true';
    process.env.LEADS_NOTIFY_EJECUTIVO = 'false';
    process.env.LEADS_SMTP_HOST = 'smtp.test';
    process.env.LEADS_ASSIGN_NOTIFY_CC = 'trojas@danacorp.cl';
    await crearUsuario({ id: 'ej-a', name: 'Ana', email: 'ana@danacorp.cl', recibe: true });
    await crear('n-cc2', P_A, 'Web');
    await vi.waitFor(() => expect(sendMail).toHaveBeenCalledTimes(1));
    expect(sendMail.mock.calls[0][0].to).toBe('trojas@danacorp.cl');
    delete process.env.LEADS_NOTIFY_EJECUTIVO;
    delete process.env.LEADS_ASSIGN_NOTIFY_CC;
    delete process.env.LEADS_SMTP_HOST;
  });
});

describe('carga masiva (bulk-import)', () => {
  it('reparte solo las filas Web y devuelve el ejecutivo de cada una', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    await crearUsuario({ id: 'ej-b', name: 'Beto', recibe: true });
    const fila = (id: string, canal: string) => ({ id, nombre: `Bulk ${id}`, rut: rutValido(Number(id.slice(1)) + 2000), email: `${id}@x.cl`, telefono: '9', canalRegistro: canal });
    const r = await request(app).post('/api/clients/bulk-import').set(auth(adminToken)).send({
      projectId: P_A,
      clients: [fila('w1', 'Web'), fila('w2', 'Web'), fila('w3', 'Web'), fila('s1', 'Sala de Ventas'), fila('w4', 'Web')],
    });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(5);
    expect(Object.keys(r.body.ejecutivoPorCliente).sort()).toEqual(['w1', 'w2', 'w3', 'w4']);
    expect(await ejecutivoDe('s1')).toBeNull();
    const c = await conteoPorEjecutivo(P_A);
    expect(c).toEqual({ 'ej-a': 2, 'ej-b': 2, '(nadie)': 1 });
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM notifications')).rows[0].n).toBe(4);
  });

  it('con el pool vacío, no asigna nada', async () => {
    const r = await request(app).post('/api/clients/bulk-import').set(auth(adminToken)).send({
      projectId: P_A,
      clients: [{ id: 'z1', nombre: 'Zeta', rut: rutValido(3001), email: 'z@x.cl', telefono: '9', canalRegistro: 'Web' }],
    });
    expect(r.body.success).toBe(1);
    expect(r.body.ejecutivoPorCliente).toEqual({});
    expect(await ejecutivoDe('z1')).toBeNull();
  });

  it('una fila mala no frena el reparto de las demás', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    const r = await request(app).post('/api/clients/bulk-import').set(auth(adminToken)).send({
      projectId: P_A,
      clients: [
        { id: 'k1', nombre: '', rut: rutValido(4001), canalRegistro: 'Web' },
        { id: 'k2', nombre: 'Buena', rut: rutValido(4002), email: 'k2@x.cl', telefono: '9', canalRegistro: 'Web' },
      ],
    });
    expect(r.body.success).toBe(1);
    expect(r.body.errors).toHaveLength(1);
    expect(await ejecutivoDe('k2')).toBe('ej-a');
  });
});

describe('reasignación (PATCH /api/clients/:id)', () => {
  beforeEach(async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    await crearUsuario({ id: 'ej-b', name: 'Beto', recibe: true });
    await crearUsuario({ id: 'ej-off', name: 'Inactiva', activo: false });
    await pool.query(
      `INSERT INTO clients (id, project_id, nombre, rut, ejecutivo_id, estado, canal_registro, historial, documents)
       VALUES ('r-1', $1, 'Reasignable', $2, 'u2', 'Activo', 'Web', '[]', '[]')`,
      [P_A, rutValido(5001)],
    );
  });

  it('un Admin reasigna, queda guardado y el nuevo ejecutivo recibe aviso en la app', async () => {
    const r = await request(app).patch('/api/clients/r-1').set(auth(adminToken)).send({ ejecutivoId: 'ej-b' });
    expect(r.status).toBe(200);
    expect(await ejecutivoDe('r-1')).toBe('ej-b');
    const n = await pool.query(`SELECT para_user_id, titulo FROM notifications`);
    expect(n.rows).toEqual([{ para_user_id: 'ej-b', titulo: 'Cliente reasignado a ti' }]);
  });

  it('rechaza un destino inexistente o inactivo', async () => {
    expect((await request(app).patch('/api/clients/r-1').set(auth(adminToken)).send({ ejecutivoId: 'no-existe' })).status).toBe(400);
    expect((await request(app).patch('/api/clients/r-1').set(auth(adminToken)).send({ ejecutivoId: 'ej-off' })).status).toBe(400);
    expect(await ejecutivoDe('r-1')).toBe('u2');
  });

  it('un Ventas no puede pasarle su cliente a otro ejecutivo, pero sí editarlo', async () => {
    const mio = await request(app).patch('/api/clients/r-1').set(auth(ventasToken)).send({ ejecutivoId: 'ej-b' });
    expect(mio.status).toBe(403);
    expect(await ejecutivoDe('r-1')).toBe('u2');
    const edit = await request(app).patch('/api/clients/r-1').set(auth(ventasToken)).send({ nombre: 'Nuevo nombre', ejecutivoId: 'u2' });
    expect(edit.status).toBe(200);
  });

  it('un PATCH sin ejecutivoId conserva el actual y no avisa a nadie', async () => {
    await request(app).patch('/api/clients/r-1').set(auth(adminToken)).send({ nombre: 'Otro' });
    expect(await ejecutivoDe('r-1')).toBe('u2');
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM notifications')).rows[0].n).toBe(0);
  });
});

describe('API de usuarios: recibeLeads', () => {
  it('GET expone recibeLeads (false por defecto) y activo', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    const r = await request(app).get('/api/users').set(auth(adminToken));
    const ana = r.body.find((u: { id: string }) => u.id === 'ej-a');
    expect(ana.recibeLeads).toBe(true);
    expect(ana.activo).toBe(true);
    expect(r.body.find((u: { id: string }) => u.id === 'u1').recibeLeads).toBe(false);
  });

  it('PATCH lo enciende y lo apaga, lo conserva si no viene, y queda en la bitácora', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', email: 'ana@t.cl' });
    const on = await request(app).patch('/api/users/ej-a').set(auth(adminToken)).send({ recibeLeads: true });
    expect(on.status).toBe(200);
    expect(on.body.user.recibeLeads).toBe(true);
    const sinCampo = await request(app).patch('/api/users/ej-a').set(auth(adminToken)).send({ telefono: '123' });
    expect(sinCampo.body.user.recibeLeads).toBe(true);
    const off = await request(app).patch('/api/users/ej-a').set(auth(adminToken)).send({ recibeLeads: false });
    expect(off.body.user.recibeLeads).toBe(false);
    await vi.waitFor(async () => {
      const logs = await pool.query(`SELECT description FROM audit_logs WHERE action = 'Editar usuario' AND description LIKE '%recibe leads%'`);
      expect(logs.rows.length).toBeGreaterThanOrEqual(1);
    });
  });

  it('PATCH rechaza un valor que no es booleano y el rol Lectura', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana' });
    expect((await request(app).patch('/api/users/ej-a').set(auth(adminToken)).send({ recibeLeads: 'si' })).status).toBe(400);
    await crearUsuario({ id: 'ej-l', name: 'Lee', role: 'Lectura' });
    expect((await request(app).patch('/api/users/ej-l').set(auth(adminToken)).send({ recibeLeads: true })).status).toBe(400);
  });

  it('pasar a alguien a Lectura le apaga la marca', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    const r = await request(app).patch('/api/users/ej-a').set(auth(adminToken)).send({ role: 'Lectura' });
    expect(r.body.user.recibeLeads).toBe(false);
  });

  it('solo un Admin puede cambiarlo', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana' });
    const r = await request(app).patch('/api/users/ej-a').set(auth(ventasToken)).send({ recibeLeads: true });
    expect(r.status).toBe(403);
  });

  it('POST crea usuarios con recibeLeads=false por defecto, o true si se indica', async () => {
    const a = await request(app).post('/api/users').set(auth(adminToken))
      .send({ name: 'Nueva Uno', email: 'nueva1@danacorp.cl', role: 'Ventas', assignedProjectIds: [P_A] });
    expect(a.status).toBe(201);
    expect(a.body.user.recibeLeads).toBe(false);
    const b = await request(app).post('/api/users').set(auth(adminToken))
      .send({ name: 'Nueva Dos', email: 'nueva2@danacorp.cl', role: 'Ventas', assignedProjectIds: [P_A], recibeLeads: true });
    expect(b.body.user.recibeLeads).toBe(true);
    await pool.query(`DELETE FROM users WHERE email IN ('nueva1@danacorp.cl','nueva2@danacorp.cl')`);
  });
});

describe('resiliencia', () => {
  it('si el reparto falla, el lead igual se guarda sin ejecutivo', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    // Rompe la consulta del turno renombrando temporalmente la columna que usa.
    await pool.query('ALTER TABLE users RENAME COLUMN recibe_leads TO recibe_leads_roto');
    try {
      const r = await postForm(lead());
      expect(r.status).toBe(201);
      expect(await ejecutivoDe(r.body.clientId)).toBeNull();
    } finally {
      await pool.query('ALTER TABLE users RENAME COLUMN recibe_leads_roto TO recibe_leads');
    }
  });
});

describe('Tatiana sigue recibiendo su correo y el ejecutivo también', () => {
  afterEach(() => {
    delete process.env.LEADS_SMTP_HOST;
    delete process.env.LEADS_NOTIFY_EMAIL;
  });

  it('el formulario manda 2 correos: a Tatiana (con el ejecutivo asignado) y al ejecutivo', async () => {
    process.env.LEADS_NOTIFY_ENABLED = 'true';
    process.env.LEADS_SMTP_HOST = 'smtp.test';
    process.env.LEADS_NOTIFY_EMAIL = 'trojas@danacorp.cl';
    await crearUsuario({ id: 'ej-a', name: 'Ana', email: 'ana@danacorp.cl', recibe: true });
    const r = await postForm(lead());
    expect(r.status).toBe(201);
    const destinos = sendMail.mock.calls.map(c => c[0].to).sort();
    expect(destinos).toEqual(['ana@danacorp.cl', 'trojas@danacorp.cl']);
    const aTatiana = sendMail.mock.calls.map(c => c[0]).find(m => m.to === 'trojas@danacorp.cl')!;
    expect(aTatiana.text).toContain('Ejecutivo asignado: Ana');
  });

  it('LEADS_NOTIFY_EJECUTIVO=false apaga solo el correo al ejecutivo', async () => {
    process.env.LEADS_NOTIFY_ENABLED = 'true';
    process.env.LEADS_NOTIFY_EJECUTIVO = 'false';
    process.env.LEADS_SMTP_HOST = 'smtp.test';
    process.env.LEADS_NOTIFY_EMAIL = 'trojas@danacorp.cl';
    await crearUsuario({ id: 'ej-a', name: 'Ana', email: 'ana@danacorp.cl', recibe: true });
    await postForm(lead());
    delete process.env.LEADS_NOTIFY_EJECUTIVO;
    expect(sendMail.mock.calls.map(c => c[0].to)).toEqual(['trojas@danacorp.cl']);
  });

  it('con LEADS_NOTIFY_ENABLED=false no sale ningún correo (la asignación sí ocurre)', async () => {
    await crearUsuario({ id: 'ej-a', name: 'Ana', email: 'ana@danacorp.cl', recibe: true });
    const r = await postForm(lead());
    expect(sendMail).not.toHaveBeenCalled();
    expect(await ejecutivoDe(r.body.clientId)).toBe('ej-a');
  });
});

describe('backfill de leads web sin ejecutivo', () => {
  async function leadsSinEjecutivo(n: number) {
    // Pool vacío al crearlos: quedan sin ejecutivo, como los 3 reales del 1-dic.
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push((await postForm(lead())).body.clientId);
    return ids;
  }

  it('ensayo por defecto: muestra el plan y NO escribe nada', async () => {
    const { ejecutarBackfill } = await import('../scripts/backfill-reparto-leads');
    const ids = await leadsSinEjecutivo(3);
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    await crearUsuario({ id: 'ej-b', name: 'Beto', recibe: true });
    const r = await ejecutarBackfill({});
    expect(r.aplicado).toBe(false);
    expect(r.candidatos).toBe(3);
    expect(r.asignaciones.map(a => a.ejecutivoId)).toEqual(['ej-a', 'ej-b', 'ej-a']);
    for (const id of ids) expect(await ejecutivoDe(id)).toBeNull();
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM notifications')).rows[0].n).toBe(0);
  });

  it('--apply asigna de forma pareja, avisa en la app y no manda correo sin --email', async () => {
    const { ejecutarBackfill } = await import('../scripts/backfill-reparto-leads');
    process.env.LEADS_NOTIFY_ENABLED = 'true';
    process.env.LEADS_SMTP_HOST = 'smtp.test';
    const ids = await leadsSinEjecutivo(4);
    sendMail.mockClear(); // los avisos a Tatiana de la creación no cuentan
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    await crearUsuario({ id: 'ej-b', name: 'Beto', recibe: true });
    const r = await ejecutarBackfill({ apply: true });
    expect(r.aplicado).toBe(true);
    const dueños = await Promise.all(ids.map(ejecutivoDe));
    expect(dueños.filter(d => d === 'ej-a')).toHaveLength(2);
    expect(dueños.filter(d => d === 'ej-b')).toHaveLength(2);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM notifications')).rows[0].n).toBe(4);
    expect(sendMail).not.toHaveBeenCalled();
    delete process.env.LEADS_SMTP_HOST;
  });

  it('--apply --email manda un correo por ejecutivo', async () => {
    const { ejecutarBackfill } = await import('../scripts/backfill-reparto-leads');
    process.env.LEADS_NOTIFY_ENABLED = 'true';
    process.env.LEADS_SMTP_HOST = 'smtp.test';
    await leadsSinEjecutivo(3);
    sendMail.mockClear();
    await crearUsuario({ id: 'ej-a', name: 'Ana', email: 'ana@danacorp.cl', recibe: true });
    await crearUsuario({ id: 'ej-b', name: 'Beto', email: 'beto@danacorp.cl', recibe: true });
    await ejecutarBackfill({ apply: true, email: true });
    expect(sendMail.mock.calls.map(c => c[0].to).sort()).toEqual(['ana@danacorp.cl', 'beto@danacorp.cl']);
    delete process.env.LEADS_SMTP_HOST;
  });

  it('--apply --email con LEADS_ASSIGN_NOTIFY_CC avisa a Tatiana por cada lead y al ejecutivo', async () => {
    const { ejecutarBackfill } = await import('../scripts/backfill-reparto-leads');
    process.env.LEADS_NOTIFY_ENABLED = 'true';
    process.env.LEADS_SMTP_HOST = 'smtp.test';
    process.env.LEADS_ASSIGN_NOTIFY_CC = 'trojas@danacorp.cl';
    await leadsSinEjecutivo(3);
    sendMail.mockClear();
    await crearUsuario({ id: 'ej-a', name: 'Ana', email: 'ana@danacorp.cl', recibe: true });
    await crearUsuario({ id: 'ej-b', name: 'Beto', email: 'beto@danacorp.cl', recibe: true });
    await ejecutarBackfill({ apply: true, email: true });
    const destinos = sendMail.mock.calls.map(c => c[0].to);
    expect(destinos.filter(d => d === 'ana@danacorp.cl')).toHaveLength(1);
    expect(destinos.filter(d => d === 'beto@danacorp.cl')).toHaveLength(1);
    expect(destinos.filter(d => d === 'trojas@danacorp.cl')).toHaveLength(3);
    const avisos = sendMail.mock.calls.map(c => c[0]).filter(m => m.to === 'trojas@danacorp.cl');
    expect(avisos.every(m => String(m.subject).startsWith('Lead asignado a '))).toBe(true);
    expect(avisos.map(m => m.text).join('\n')).toContain('Ana');
    expect(avisos.map(m => m.text).join('\n')).toContain('Beto');
    delete process.env.LEADS_SMTP_HOST;
    delete process.env.LEADS_ASSIGN_NOTIFY_CC;
  });

  it('pool vacío: no cambia nada', async () => {
    const { ejecutarBackfill } = await import('../scripts/backfill-reparto-leads');
    const ids = await leadsSinEjecutivo(2);
    const r = await ejecutarBackfill({ apply: true });
    expect(r.sinPool).toBe(true);
    expect(r.asignaciones).toEqual([]);
    for (const id of ids) expect(await ejecutivoDe(id)).toBeNull();
  });

  it('no toca clientes que ya tienen ejecutivo', async () => {
    const { ejecutarBackfill } = await import('../scripts/backfill-reparto-leads');
    const ids = await leadsSinEjecutivo(2);
    await pool.query(`UPDATE clients SET ejecutivo_id = 'u1' WHERE id = $1`, [ids[0]]);
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    const r = await ejecutarBackfill({ apply: true });
    expect(r.candidatos).toBe(1);
    expect(await ejecutivoDe(ids[0])).toBe('u1');
    expect(await ejecutivoDe(ids[1])).toBe('ej-a');
  });

  it('--desde filtra por fecha (hora de Chile)', async () => {
    const { ejecutarBackfill } = await import('../scripts/backfill-reparto-leads');
    const ids = await leadsSinEjecutivo(2);
    await pool.query(`UPDATE leads_web SET created_at = '2026-11-20T12:00:00Z' WHERE client_id = $1`, [ids[0]]);
    await crearUsuario({ id: 'ej-a', name: 'Ana', recibe: true });
    const r = await ejecutarBackfill({ apply: true, desde: '2026-12-01' });
    expect(r.candidatos).toBe(1);
    expect(await ejecutivoDe(ids[0])).toBeNull();
    expect(await ejecutivoDe(ids[1])).toBe('ej-a');
  });

  it('se niega a correr sobre SV155', async () => {
    const { ejecutarBackfill, SV155_PROJECT_ID } = await import('../scripts/backfill-reparto-leads');
    await expect(ejecutarBackfill({ apply: true, projectId: SV155_PROJECT_ID })).rejects.toThrow(/SV155/);
  });
});
