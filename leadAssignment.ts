/**
 * Reparto de leads web entre los ejecutivos de ventas.
 *
 * Reglas (decididas por Sebastián el 2-dic-2026):
 *  - Turno POR PROYECTO: cada proyecto tiene su propio reparto, independiente.
 *  - Gana el ejecutivo con MENOS carga en ese proyecto (clientes Activo + Prospecto con
 *    ejecutivo_id = él). Empate: el que hace más tiempo no recibe un cliente en el
 *    proyecto, luego nombre e id. Con cargas iguales eso equivale a un round-robin.
 *  - Entran al turno solo los usuarios con users.recibe_leads = true (default false, lo
 *    marca un Admin en Admin · Perfiles) y users.activo = true. Los roles Admin y
 *    Supervisor operan todos los proyectos; JefeSala y Ventas solo los que tengan en
 *    assigned_project_ids. El rol Lectura nunca entra.
 *  - El turno es SOLO para el canal Web (formulario del landing, alta o carga masiva con
 *    canal Web). Un cliente de Sala de Ventas se queda con quien lo registra.
 *  - Si el pool está vacío (nadie marcado) NO se asigna nada: el lead queda sin ejecutivo,
 *    igual que antes de esta función.
 *  - Seguro con concurrencia: pg_advisory_xact_lock por proyecto, tomado dentro de la
 *    MISMA transacción que inserta/actualiza el cliente. El lock se suelta al COMMIT, así
 *    el siguiente lead ya ve la carga actualizada.
 *
 * Variables de entorno:
 *  - LEADS_ASSIGN_EXCLUDE_PROJECT_IDS: ids de proyecto (separados por coma) que NUNCA
 *    entran al turno (p. ej. SV155).
 *  - LEADS_NOTIFY_ENABLED / LEADS_SMTP_*: las mismas del aviso a Tatiana; el correo al
 *    ejecutivo sale por esa configuración. LEADS_NOTIFY_EJECUTIVO=false lo apaga solo a él.
 *  - LEADS_ASSIGN_NOTIFY_CC: correos (separados por coma) que reciben un aviso por cada
 *    lead asignado (backfill y asignación automática). Ej.: trojas@danacorp.cl.
 */
import crypto from 'crypto';
import { db, type Db } from './db';

export const ROLES_CON_TURNO = ['Admin', 'Supervisor', 'JefeSala', 'Ventas'] as const;

export type Ejecutivo = { id: string; name: string; email: string; telefono: string };

export type AsignacionLead = {
  ejecutivo: Ejecutivo;
  clientId: string;
  nombre: string;
  proyectoId: string;
  proyecto: string;
  email?: string | null;
  telefono?: string | null;
  rut?: string | null;
  tipologia?: string | null;
  mensaje?: string | null;
  canal?: string | null;
  /** 'turno' (default): lead repartido automáticamente. 'reasignacion': alguien movió el cliente a este ejecutivo. */
  motivo?: 'turno' | 'reasignacion';
};

let esquemaListo = false;

/**
 * Migración idempotente: agrega users.recibe_leads (default false para TODOS). Se recuerda
 * en memoria que ya corrió para no volver a pedir el lock del ALTER en cada request.
 */
export async function ensureLeadAssignmentSchema(exec: Db = db): Promise<void> {
  if (esquemaListo) return;
  await exec.exec(`ALTER TABLE users ADD COLUMN IF NOT EXISTS recibe_leads BOOLEAN NOT NULL DEFAULT false`);
  esquemaListo = true;
}

/**
 * ¿El canal del cliente entra al turno? Solo Web: 'Web' (alta manual / Excel) o los
 * canales del formulario del landing ('web-amunategui253', 'web-…').
 */
export function esCanalConTurno(canal: unknown): boolean {
  if (typeof canal !== 'string') return false;
  const c = canal.trim().toLowerCase();
  return c === 'web' || c.startsWith('web-');
}

export function proyectosExcluidosDelTurno(): Set<string> {
  return new Set(
    (process.env.LEADS_ASSIGN_EXCLUDE_PROJECT_IDS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
  );
}

/**
 * Elige al ejecutivo al que le toca el siguiente lead del proyecto. Debe llamarse DENTRO
 * de una transacción (tx de withTx): toma el lock del proyecto y lo mantiene hasta el
 * COMMIT/ROLLBACK del que llama, que es quien guarda el cliente con ese ejecutivo_id.
 * Devuelve null si el proyecto está excluido o si no hay nadie en el pool.
 */
export async function elegirEjecutivoPorTurno(tx: Db, projectId: string): Promise<Ejecutivo | null> {
  if (!projectId || proyectosExcluidosDelTurno().has(projectId)) return null;

  // SAVEPOINT: si el reparto fallara por cualquier motivo (columna ausente, etc.), se deshace
  // solo esto y la transacción del que llama sigue viva. Capturar el lead es más importante
  // que repartirlo: en el peor caso queda sin ejecutivo, como antes.
  await tx.exec('SAVEPOINT reparto_leads');
  try {
    await tx.prepare('SELECT pg_advisory_xact_lock(hashtext(?))').get(`reparto-leads:${projectId}`);

    const fila = await tx.prepare(`
      SELECT u.id, u.name, u.email, COALESCE(u.telefono, '') AS telefono,
             COUNT(c.id) AS carga,
             MAX(c.created_at) AS ultimo
        FROM users u
        LEFT JOIN clients c
               ON c.ejecutivo_id = u.id
              AND c.project_id = ?
              AND c.estado IN ('Activo', 'Prospecto')
       WHERE u.activo = true
         AND u.recibe_leads = true
         AND u.role IN ('Admin', 'Supervisor', 'JefeSala', 'Ventas')
         AND (
              u.role IN ('Admin', 'Supervisor')
              OR u.assigned_project_ids @> jsonb_build_array(?::text)
         )
       GROUP BY u.id, u.name, u.email, u.telefono
       ORDER BY carga ASC, ultimo ASC NULLS FIRST, u.name ASC, u.id ASC
       LIMIT 1
    `).get(projectId, projectId) as Record<string, unknown> | undefined;

    await tx.exec('RELEASE SAVEPOINT reparto_leads');
    if (!fila) return null;
    return {
      id: fila.id as string,
      name: fila.name as string,
      email: fila.email as string,
      telefono: (fila.telefono as string) ?? '',
    };
  } catch (err) {
    await tx.exec('ROLLBACK TO SAVEPOINT reparto_leads');
    console.error('[reparto-leads] no se pudo elegir ejecutivo; el cliente queda sin asignar:', (err as Error).message);
    return null;
  }
}

/** Quiénes están hoy en el pool de un proyecto (para diagnóstico y para el script de backfill). */
export async function poolDelProyecto(exec: Db, projectId: string): Promise<Array<Ejecutivo & { carga: number }>> {
  if (!projectId || proyectosExcluidosDelTurno().has(projectId)) return [];
  const filas = await exec.prepare(`
    SELECT u.id, u.name, u.email, COALESCE(u.telefono, '') AS telefono, COUNT(c.id) AS carga
      FROM users u
      LEFT JOIN clients c
             ON c.ejecutivo_id = u.id AND c.project_id = ? AND c.estado IN ('Activo', 'Prospecto')
     WHERE u.activo = true AND u.recibe_leads = true
       AND u.role IN ('Admin', 'Supervisor', 'JefeSala', 'Ventas')
       AND (u.role IN ('Admin', 'Supervisor') OR u.assigned_project_ids @> jsonb_build_array(?::text))
     GROUP BY u.id, u.name, u.email, u.telefono
     ORDER BY u.name
  `).all(projectId, projectId) as Array<Record<string, unknown>>;
  return filas.map(f => ({
    id: f.id as string,
    name: f.name as string,
    email: f.email as string,
    telefono: (f.telefono as string) ?? '',
    carga: Number(f.carga),
  }));
}

/** Entrada del historial del cliente (mismo formato que usa la ficha: fecha/tipo/descripcion/usuario). */
export function entradaHistorialAsignacion(ejecutivo: Ejecutivo, usuario = 'Sistema'): Record<string, unknown> {
  return {
    fecha: new Date().toLocaleDateString('es-CL', { timeZone: 'America/Santiago' }),
    tipo: 'Nota',
    descripcion: `Asignado por turno de leads web a ${ejecutivo.name}`,
    usuario,
  };
}

/** Agrega al historial (JSON en texto) la entrada de asignación y devuelve el JSON nuevo. */
export function agregarAlHistorial(existente: string | null | undefined, entrada: Record<string, unknown>): string {
  let arr: unknown[] = [];
  try {
    const parsed = existente ? JSON.parse(existente) : [];
    if (Array.isArray(parsed)) arr = parsed;
  } catch {
    arr = [];
  }
  arr.push(entrada);
  return JSON.stringify(arr);
}

/** Aviso dentro de la app (campana) al ejecutivo. No lanza: un fallo no debe perder el lead. */
export async function notificarAsignacionesEnApp(asignaciones: AsignacionLead[], exec: Db = db): Promise<void> {
  for (const a of asignaciones) {
    try {
      await exec.prepare(`
        INSERT INTO notifications (id, para_user_id, para_rol, titulo, mensaje, tipo, leida, link_view, related_id, created_at)
        VALUES (?, ?, NULL, ?, ?, 'info', 0, 'clients', ?, ?)
      `).run(
        crypto.randomUUID(),
        a.ejecutivo.id,
        a.motivo === 'reasignacion' ? 'Cliente reasignado a ti' : 'Nuevo lead asignado',
        a.motivo === 'reasignacion'
          ? `${a.nombre}${a.proyecto ? ` (${a.proyecto})` : ''} fue reasignado a ti.`
          : `${a.nombre} (${a.proyecto}) quedó asignado a ti por turno de leads web.`,
        a.clientId,
        new Date().toISOString(),
      );
    } catch (err) {
      console.error('[reparto-leads] no se pudo crear la notificación en la app:', (err as Error).message);
    }
  }
}

function cuerpoCorreo(ejecutivo: Ejecutivo, items: AsignacionLead[]): { subject: string; text: string } {
  const proyectos = [...new Set(items.map(i => i.proyecto))].join(', ');
  const url = process.env.FRONTEND_URL ? `\n\nÁbrelo en Danaworks: ${process.env.FRONTEND_URL}` : '';
  if (items.length === 1) {
    const a = items[0];
    return {
      subject: `Nuevo lead asignado — ${a.proyecto}: ${a.nombre}`,
      text: [
        `Hola ${ejecutivo.name}, te tocó un nuevo lead por el turno de ${a.proyecto}.`,
        '',
        `Nombre: ${a.nombre}`,
        `Email: ${a.email || '-'}`,
        `Teléfono: ${a.telefono || '-'}`,
        `RUT: ${a.rut || '-'}`,
        ...(a.tipologia ? [`Tipología: ${a.tipologia}`] : []),
        ...(a.mensaje ? [`Mensaje: ${a.mensaje}`] : []),
        `Canal: ${a.canal || 'Web'}`,
      ].join('\n') + url,
    };
  }
  return {
    subject: `${items.length} leads nuevos asignados — ${proyectos}`,
    text: [
      `Hola ${ejecutivo.name}, te tocaron ${items.length} leads nuevos por el turno de ${proyectos}:`,
      '',
      ...items.map(a => `- ${a.nombre} (${a.proyecto}) · ${a.email || '-'} · ${a.telefono || '-'}`),
    ].join('\n') + url,
  };
}

/**
 * Correo al ejecutivo (uno por ejecutivo; si le tocaron varios, un resumen). Usa la misma
 * configuración LEADS_SMTP_* y el mismo interruptor LEADS_NOTIFY_ENABLED que el aviso a
 * Tatiana. No lanza.
 */
/** Destinatarios del aviso por cada lead asignado (LEADS_ASSIGN_NOTIFY_CC, separados por coma). */
export function destinatariosAvisoAsignacion(): string[] {
  return (process.env.LEADS_ASSIGN_NOTIFY_CC || '')
    .split(',')
    .map(s => s.trim())
    .filter(s => s.includes('@'));
}

function cuerpoAvisoAsignacion(a: AsignacionLead): { subject: string; text: string } {
  const url = process.env.FRONTEND_URL ? `\n\nÁbrelo en Danaworks: ${process.env.FRONTEND_URL}` : '';
  return {
    subject: `Lead asignado a ${a.ejecutivo.name} — ${a.proyecto}: ${a.nombre}`,
    text: [
      `Se asignó un lead de ${a.proyecto} a ${a.ejecutivo.name} <${a.ejecutivo.email}>.`,
      '',
      `Nombre: ${a.nombre}`,
      `Email: ${a.email || '-'}`,
      `Teléfono: ${a.telefono || '-'}`,
      `RUT: ${a.rut || '-'}`,
      ...(a.tipologia ? [`Tipología: ${a.tipologia}`] : []),
      ...(a.mensaje ? [`Mensaje: ${a.mensaje}`] : []),
      `Canal: ${a.canal || 'Web'}`,
    ].join('\n') + url,
  };
}

/**
 * Correo al ejecutivo (uno por ejecutivo; si le tocaron varios, un resumen) y, si está
 * LEADS_ASSIGN_NOTIFY_CC, un aviso por cada lead a esos destinatarios (p. ej. Tatiana).
 * Usa la misma configuración LEADS_SMTP_* y el mismo interruptor LEADS_NOTIFY_ENABLED
 * que el aviso del formulario. LEADS_NOTIFY_EJECUTIVO=false apaga solo el correo al
 * ejecutivo; el aviso a CC sigue saliendo. No lanza.
 */
export async function enviarCorreosAsignacion(asignaciones: AsignacionLead[]): Promise<void> {
  if (asignaciones.length === 0) return;
  if (process.env.LEADS_NOTIFY_ENABLED !== 'true') return;
  const avisoCc = destinatariosAvisoAsignacion();
  const enviarEjecutivo = process.env.LEADS_NOTIFY_EJECUTIVO !== 'false';
  if (!enviarEjecutivo && avisoCc.length === 0) return;
  const host = process.env.LEADS_SMTP_HOST || process.env.SMTP_HOST;
  if (!host) {
    console.warn('[reparto-leads] LEADS_NOTIFY_ENABLED=true pero no hay LEADS_SMTP_HOST/SMTP_HOST; no se envía correo');
    return;
  }
  const porEjecutivo = new Map<string, AsignacionLead[]>();
  if (enviarEjecutivo) {
    for (const a of asignaciones) {
      if (!a.ejecutivo.email) continue;
      porEjecutivo.set(a.ejecutivo.id, [...(porEjecutivo.get(a.ejecutivo.id) ?? []), a]);
    }
  }
  if (porEjecutivo.size === 0 && avisoCc.length === 0) return;
  try {
    const nodemailer = await import('nodemailer');
    const transporter = nodemailer.createTransport({
      host,
      port: Number(process.env.LEADS_SMTP_PORT || process.env.SMTP_PORT || 587),
      secure: process.env.LEADS_SMTP_SECURE === 'true',
      auth: process.env.LEADS_SMTP_USER
        ? { user: process.env.LEADS_SMTP_USER, pass: process.env.LEADS_SMTP_PASS || '' }
        : undefined,
    });
    const from = process.env.LEADS_SMTP_FROM || process.env.SMTP_FROM || 'no-reply@danacorp.cl';
    for (const items of porEjecutivo.values()) {
      const ejecutivo = items[0].ejecutivo;
      const { subject, text } = cuerpoCorreo(ejecutivo, items);
      try {
        const info = await transporter.sendMail({ from, to: ejecutivo.email, subject, text });
        const rechazados = Array.isArray(info.rejected) ? info.rejected : [];
        console.log(`[reparto-leads] correo al ejecutivo ${ejecutivo.email} messageId=${info.messageId || '-'} rechazados=${rechazados.length}`);
        if (rechazados.length) console.error('[reparto-leads] destinatarios rechazados:', rechazados.join(', '));
      } catch (err) {
        console.error('[reparto-leads] no se pudo enviar el correo al ejecutivo:', (err as Error).message);
      }
    }
    if (avisoCc.length > 0) {
      const toCc = avisoCc.join(', ');
      for (const a of asignaciones) {
        const { subject, text } = cuerpoAvisoAsignacion(a);
        try {
          const info = await transporter.sendMail({ from, to: toCc, subject, text });
          const rechazados = Array.isArray(info.rejected) ? info.rejected : [];
          console.log(`[reparto-leads] aviso de asignación a ${toCc} (${a.nombre} → ${a.ejecutivo.name}) messageId=${info.messageId || '-'} rechazados=${rechazados.length}`);
          if (rechazados.length) console.error('[reparto-leads] destinatarios rechazados:', rechazados.join(', '));
        } catch (err) {
          console.error('[reparto-leads] no se pudo enviar el aviso de asignación:', (err as Error).message);
        }
      }
    }
  } catch (err) {
    console.error('[reparto-leads] error preparando el correo de asignación:', (err as Error).message);
  }
}
