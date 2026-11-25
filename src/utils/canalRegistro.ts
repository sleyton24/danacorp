/**
 * Canal de registro del prospecto: por dónde llegó a la inmobiliaria.
 *
 * Es distinto de `RealEstateUnit.canalVenta` (canal con que se cerró la venta de una
 * unidad): este vive en el cliente y se fija al crearlo desde el Cotizador, la ficha de
 * Clientes o la carga masiva. Si el cliente vuelve a cotizar, el canal se sobrescribe con
 * el de la última cotización (decisión de negocio, 2026-11-25).
 *
 * Lo usan el frontend y server.ts, así que no debe importar nada del navegador.
 */
export const CANALES_REGISTRO = ['Sala de Ventas', 'Web'] as const;
export type CanalRegistro = typeof CANALES_REGISTRO[number];

/** Texto que se muestra cuando un cliente antiguo no tiene canal. */
export const CANAL_SIN_REGISTRAR = 'Sin registrar';

/**
 * Normaliza lo que venga del body o de una celda de Excel. Tolera mayúsculas, espacios
 * y tildes ("sala de ventas", " WEB ", "Sala"). Devuelve null si está vacío o no se
 * reconoce: quien llama decide si eso es un error o un "sin dato".
 */
export function normalizarCanalRegistro(valor: unknown): CanalRegistro | null {
  if (typeof valor !== 'string') return null;
  const v = valor.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (v === '') return null;
  if (v === 'web' || v === 'pagina web' || v === 'sitio web') return 'Web';
  if (v === 'sala de ventas' || v === 'sala de venta' || v === 'sala') return 'Sala de Ventas';
  return null;
}

/** true si el valor viene informado (no vacío) pero no corresponde a un canal válido. */
export function canalRegistroInvalido(valor: unknown): boolean {
  if (valor == null) return false;
  if (typeof valor === 'string' && valor.trim() === '') return false;
  return normalizarCanalRegistro(valor) === null;
}
