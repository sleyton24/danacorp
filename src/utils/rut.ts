// ── RUT chileno: formato y validación ────────────────────────────────────────
// Punto 2: el usuario escribe el RUT sin puntos ni guión ("123456789") y el campo
// lo normaliza al salir del foco ("12.345.678-9"). Centralizado acá para que el
// cotizador y la ficha de cliente usen exactamente la misma regla.

/** Deja solo dígitos y K, en mayúscula. */
export function limpiarRut(rut: string): string {
  return (rut || '').replace(/[^0-9kK]/g, '').toUpperCase();
}

/**
 * Normaliza a 12.345.678-9. Es idempotente: aplicarlo a un RUT ya formateado
 * devuelve lo mismo. Si la entrada no tiene forma de RUT (menos de 2 caracteres
 * útiles, o cuerpo no numérico) se devuelve el texto original sin tocar: formatear
 * nunca debe destruir lo que la persona escribió.
 */
export function formatRut(rut: string): string {
  const clean = limpiarRut(rut);
  if (clean.length < 2) return (rut || '').trim();
  const body = clean.slice(0, -1);
  const dv = clean.slice(-1);
  if (!/^\d+$/.test(body)) return (rut || '').trim();
  const conPuntos = body.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${conPuntos}-${dv}`;
}

/** Validación por módulo 11 (dígito verificador). */
export function isValidRut(rut: string): boolean {
  if (!rut) return false;
  const clean = limpiarRut(rut);
  if (clean.length < 2) return false;
  const body = clean.slice(0, -1);
  const dv = clean.slice(-1);
  if (!/^\d+$/.test(body)) return false;
  let sum = 0; let mul = 2;
  for (let i = body.length - 1; i >= 0; i--) {
    sum += parseInt(body[i], 10) * mul;
    mul = mul === 7 ? 2 : mul + 1;
  }
  const expected = 11 - (sum % 11);
  const expectedChar = expected === 11 ? '0' : expected === 10 ? 'K' : String(expected);
  return dv === expectedChar;
}
