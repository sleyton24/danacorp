import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import {
  AMU_253_PROJECT_ID,
  CANAL_WEB_AMUNATEGUI,
  validarLeadAmunategui,
  honeypotLleno,
  ensureLeadsWebSchema,
} from '../leadsAmunategui';

const ORIGIN = 'https://danacorp.cl';
const ORIGIN_WWW = 'https://www.danacorp.cl';

const leadOk = {
  nombre: 'Patricia Demo',
  email: 'patricia.demo@example.com',
  telefono: '+56 9 1234 5678',
  rut: '12.345.678-5',
  tipologia: 'estudio',
  rango_renta: '1500000-2500000',
  mensaje: 'Quiero visitar el sábado',
  consentimiento: true,
  website: '',
};

describe('validarLeadAmunategui', () => {
  it('acepta un lead completo y formatea el RUT', () => {
    const r = validarLeadAmunategui(leadOk);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.lead.rut).toBe('12.345.678-5');
      expect(r.lead.email).toBe('patricia.demo@example.com');
    }
  });

  it('rechaza RUT con dígito verificador incorrecto', () => {
    const r = validarLeadAmunategui({ ...leadOk, rut: '12.345.678-9' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/RUT/i);
  });

  it('rechaza campos obligatorios vacíos, email/teléfono inválidos y mensaje largo', () => {
    expect(validarLeadAmunategui({ ...leadOk, nombre: '' }).ok).toBe(false);
    expect(validarLeadAmunategui({ ...leadOk, email: 'no-es-correo' }).ok).toBe(false);
    expect(validarLeadAmunategui({ ...leadOk, telefono: '123' }).ok).toBe(false);
    expect(validarLeadAmunategui({ ...leadOk, tipologia: 'penthouse' }).ok).toBe(false);
    expect(validarLeadAmunategui({ ...leadOk, consentimiento: false }).ok).toBe(false);
    expect(validarLeadAmunategui({ ...leadOk, mensaje: 'x'.repeat(2001) }).ok).toBe(false);
  });

  it('detecta el honeypot lleno y no el vacío', () => {
    expect(honeypotLleno({ website: '' })).toBe(false);
    expect(honeypotLleno({ website: 'http://spam.test' })).toBe(true);
  });
});

let app: import('express').Express;
let pool: import('pg').Pool;
let preparedTestDb: import('./test-db').PreparedTestDatabase | undefined;

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-secret-0123456789-abcdefghij-xyz';
  process.env.LEADS_NOTIFY_ENABLED = 'false';
  process.env.LEADS_RATE_MAX = '5';
  process.env.LEADS_RATE_WINDOW_MS = String(10 * 60 * 1000);
  const testDb = await import('./test-db');
  preparedTestDb = await testDb.prepareIsolatedTestSchema();
  const dbMod = await import('../db');
  pool = dbMod.pool;
  await dbMod.ensureSchema();
  await ensureLeadsWebSchema();
  await pool.query('TRUNCATE leads_web, clients, projects, users RESTART IDENTITY CASCADE');
  await pool.query(
    `INSERT INTO projects (id, nombre, fecha_creacion, archivado)
     VALUES ($1, 'AMU 253', '04-11-2026', false)`,
    [AMU_253_PROJECT_ID],
  );
  const srv = await import('../server');
  app = srv.app;
});

afterAll(async () => {
  if (pool) await pool.end();
  if (preparedTestDb) {
    const { dropIsolatedTestSchema } = await import('./test-db');
    await dropIsolatedTestSchema(preparedTestDb);
  }
});

beforeEach(async () => {
  await pool.query('TRUNCATE leads_web, clients RESTART IDENTITY CASCADE');
});

let ipSeq = 0;
const post = (body: object, origin = ORIGIN, ip?: string) => {
  // IP distinta por llamada, salvo cuando el test de rate limit fija una.
  const forwarded = ip || `198.51.100.${(ipSeq++ % 200) + 1}`;
  return request(app)
    .post('/api/leads/amunategui253')
    .set('Origin', origin)
    .set('X-Forwarded-For', forwarded)
    .send(body);
};

describe('POST /api/leads/amunategui253', () => {
  it('crea el cliente en AMU 253 y el registro en leads_web', async () => {
    const r = await post(leadOk);
    expect(r.status).toBe(201);
    expect(r.body.ok).toBe(true);
    expect(r.body.duplicate).toBe(false);
    expect(r.body.clientId).toBeTruthy();

    const client = (await pool.query('SELECT * FROM clients WHERE id = $1', [r.body.clientId])).rows[0];
    expect(client.project_id).toBe(AMU_253_PROJECT_ID);
    expect(client.nombre).toBe('Patricia Demo');
    expect(client.email).toBe('patricia.demo@example.com');
    expect(client.rut).toBe('12.345.678-5');
    expect(client.canal_registro).toBe(CANAL_WEB_AMUNATEGUI);
    expect(client.sueldo_range).toBe('1500000-2500000');
    const historial = JSON.parse(client.historial);
    expect(historial[0].tipologia).toBe('estudio');
    expect(historial[0].mensaje).toBe('Quiero visitar el sábado');

    const web = (await pool.query('SELECT * FROM leads_web WHERE id = $1', [r.body.id])).rows[0];
    expect(web.client_id).toBe(r.body.clientId);
    expect(web.tipologia).toBe('estudio');
    expect(web.mensaje).toBe('Quiero visitar el sábado');
  });

  it('deduplica por email o RUT dentro del proyecto y no crea un segundo cliente', async () => {
    const first = await post(leadOk);
    expect(first.status).toBe(201);
    const sameEmail = await post({ ...leadOk, nombre: 'Patricia Otra', rut: '7.686.869-7', telefono: '+56 9 8765 4321' });
    expect(sameEmail.status).toBe(200);
    expect(sameEmail.body.duplicate).toBe(true);
    expect(sameEmail.body.clientId).toBe(first.body.clientId);

    const sameRut = await post({ ...leadOk, email: 'otro.correo@example.com', nombre: 'Patricia RUT' });
    expect(sameRut.status).toBe(200);
    expect(sameRut.body.clientId).toBe(first.body.clientId);

    const counts = await pool.query('SELECT (SELECT count(*)::int FROM clients) AS clients, (SELECT count(*)::int FROM leads_web) AS leads');
    expect(counts.rows[0]).toEqual({ clients: 1, leads: 3 });
  });

  it('el honeypot lleno responde 200 y no guarda nada', async () => {
    const r = await post({ ...leadOk, website: 'http://bot.example' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const counts = await pool.query('SELECT count(*)::int AS n FROM clients');
    expect(counts.rows[0].n).toBe(0);
    const leads = await pool.query('SELECT count(*)::int AS n FROM leads_web');
    expect(leads.rows[0].n).toBe(0);
  });

  it('rechaza un body inválido con 400', async () => {
    const r = await post({ ...leadOk, rut: '12.345.678-9' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/RUT/i);
  });

  it('permite el origen www y rechaza otro origen', async () => {
    const ok = await post(leadOk, ORIGIN_WWW);
    expect(ok.status).toBe(201);
    const bad = await post({ ...leadOk, email: 'otro@example.com', rut: '16.837.869-6' }, 'https://evil.example');
    expect(bad.status).toBe(403);
  });

  it('responde el preflight OPTIONS con CORS del landing', async () => {
    const r = await request(app)
      .options('/api/leads/amunategui253')
      .set('Origin', ORIGIN)
      .set('Access-Control-Request-Method', 'POST');
    expect(r.status).toBeLessThan(300);
    expect(r.headers['access-control-allow-origin']).toBe(ORIGIN);
  });

  it('aplica rate limit de 5 envíos cada 10 minutos por IP', async () => {
    const ip = '203.0.113.50';
    for (let i = 0; i < 5; i += 1) {
      const r = await post({ ...leadOk, email: `lead${i}@example.com`, rut: ['12.345.678-5','10.000.001-6','10.000.002-4','10.000.003-2','10.000.004-0'][i], nombre: `Lead ${i}` }, ORIGIN, ip);
      // Cinco envíos distintos desde la misma IP
      expect([200, 201]).toContain(r.status);
    }
    const limited = await post({ ...leadOk, email: 'lead-extra@example.com', nombre: 'Extra' }, ORIGIN, ip);
    expect(limited.status).toBe(429);
  });
});
