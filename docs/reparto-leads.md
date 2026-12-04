# Reparto automático de leads web (turno por proyecto)

## Qué hace
- Los clientes que llegan por el canal **Web** (formulario de landing `web-*`, POST /api/clients con canal Web, importación masiva con canal Web) se asignan solos a un ejecutivo.
- **Pool**: usuarios activos con `users.recibe_leads = true` y rol Admin/Supervisor/JefeSala/Ventas. Admin y Supervisor valen para todos los proyectos; JefeSala y Ventas solo para los proyectos de `assigned_project_ids`. Lectura nunca entra.
- **Turno por proyecto, menor carga**: gana quien tiene menos clientes Activo/Prospecto en ese proyecto; empate → quien recibió su último cliente hace más tiempo → nombre → id. Se toma `pg_advisory_xact_lock` por proyecto dentro de la misma transacción del INSERT, así lead simultáneos no se pisan.
- **Pool vacío = no-op**: el lead queda sin ejecutivo, igual que antes. Un fallo del reparto nunca pierde el lead (SAVEPOINT).
- Sala de Ventas (y cualquier canal ≠ Web) queda con quien registra. Un `ejecutivoId` explícito siempre se respeta.
- Duplicado: conserva su ejecutivo; si no tenía, entra al turno.
- Avisos: notificación en la app + correo al ejecutivo (mismo SMTP `LEADS_SMTP_*`, gobernado por `LEADS_NOTIFY_ENABLED`; `LEADS_NOTIFY_EJECUTIVO=false` apaga solo ese correo). El correo a Tatiana se mantiene y ahora indica el ejecutivo asignado.
- UI: casilla "Recibe leads web" en Admin · Perfiles; columna "Ejecutivo" con reasignación (Admin/JefeSala/Supervisor) en Clientes; combo de ejecutivo de la unidad incluye a quienes reciben leads.

## Variables de entorno (opcionales)
- `LEADS_ASSIGN_EXCLUDE_PROJECT_IDS` — ids de proyecto (coma) que nunca entran al turno. Recomendado: `5abd7eaf-4d2b-4e80-8112-c5034db4579d` (SV155).
- `LEADS_NOTIFY_EJECUTIVO=false` — no enviar el correo al ejecutivo.
- `LEADS_ASSIGN_NOTIFY_CC` — correos (separados por coma) que reciben un aviso por cada lead asignado (backfill y asignación automática). En producción: `trojas@danacorp.cl`.

## Migración
`scripts/migrate-recibe-leads.sql` (idempotente). `init()` del servidor ejecuta el mismo ALTER al arrancar; no es necesario aplicarla a mano.

## Backfill (no se ejecuta solo)
```
cd /var/www/danacorp
npx tsx scripts/backfill-reparto-leads.ts                 # dry-run (rollback), imprime el plan
npx tsx scripts/backfill-reparto-leads.ts --apply         # aplica + notificación en app
npx tsx scripts/backfill-reparto-leads.ts --apply --email # además correo a cada ejecutivo
# opciones: --project=<id> (defecto AMU 253) --desde=YYYY-MM-DD
```
Rechaza SV155, sale con código 2 si el pool está vacío y no toca clientes que ya tienen ejecutivo.
