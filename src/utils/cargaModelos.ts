import { RealEstateUnit } from '../types';

/**
 * Interpretación de la plantilla Excel de carga de modelos. La comparten la creación de
 * proyecto (ProjectCreationWizard) y la reimportación sobre un proyecto limpio
 * (ProjectAdministration): las dos tienen que leer el Excel exactamente igual.
 */

export interface ValidationError {
  row: number;
  col: string;
  message: string;
  suggestion?: string;
}

// Las superficies (Superficie y Terraza) se truncan siempre a 2 decimales, sin redondear:
// 12.349 → 12.34. Math.trunc(n * 100) por sí solo falla por representación binaria
// (4.57 * 100 = 456.99999999999994 → daría 4.56), así que absorbemos ese ruido con un
// redondeo previo a 1e-6 antes de truncar.
export const truncar2Decimales = (n: number): number => {
  if (!Number.isFinite(n)) return n;
  return Math.trunc(Math.round(n * 100 * 1e6) / 1e6) / 100;
};

export const REQUIRED_HEADERS = [
  'Numero de Unidad', 'Tipo', 'Precio Lista (UF)', 'Superficie (m2)', 'Terraza (m2)', 'Piso', 'Orientación', 'Dormitorios', 'Baños',
  'Est. 1', 'Est. 2', 'Est. 3', 'Est. 4', 'Bodega 1', 'Bodega 2', 'Atributo'
];

export function parsearPlantillaModelos(jsonData: any[]): { units: RealEstateUnit[], errors: ValidationError[], colErrors: Record<string, string> } {
  const units: RealEstateUnit[] = [];
  const errors: ValidationError[] = [];
  const colErrors: Record<string, string> = {};
  const tempId = crypto.randomUUID();

  const typeFailures: Record<string, number> = {};

  jsonData.forEach((row, index) => {
    const rowIndex = index; 
    const numero = row['Numero de Unidad'] || row['Nº Unidad']; 
    
    if (!numero) {
      errors.push({ row: rowIndex, col: 'Numero de Unidad', message: 'Campo obligatorio' });
    }

    const typeRaw = row['Tipo'];
    let unitType: 'Departamento' | 'Bodega' | 'Estacionamiento' = 'Departamento';
    
    if (typeRaw) {
        const t = String(typeRaw).toLowerCase();
        if (t.includes('estacionamiento')) unitType = 'Estacionamiento';
        else if (t.includes('bodega')) unitType = 'Bodega';
    }

    let precio = row['Precio Lista (UF)'];
    if (precio === undefined || precio === null || String(precio).trim() === '') {
      errors.push({ row: rowIndex, col: 'Precio Lista (UF)', message: 'Campo obligatorio' });
    } else {
      if (typeof precio === 'string') {
         const cleanPrice = precio.replace(/[$.]/g, '').replace(',', '.');
         if (!isNaN(parseFloat(cleanPrice))) {
           precio = parseFloat(cleanPrice);
         } else {
           errors.push({ row: rowIndex, col: 'Precio Lista (UF)', message: 'Debe ser numérico' });
           typeFailures['Precio Lista (UF)'] = (typeFailures['Precio Lista (UF)'] || 0) + 1;
         }
      } else if (typeof precio !== 'number') {
          errors.push({ row: rowIndex, col: 'Precio Lista (UF)', message: 'Formato inválido' });
          typeFailures['Precio Lista (UF)'] = (typeFailures['Precio Lista (UF)'] || 0) + 1;
      }
    }

    let superficie = row['Superficie (m2)'] || row['Superficie'];
    if (superficie) {
       if (typeof superficie === 'string') {
          const cleanSurf = superficie.replace(',', '.');
          if(!isNaN(parseFloat(cleanSurf))) {
              superficie = truncar2Decimales(parseFloat(cleanSurf));
          } else {
              errors.push({ row: rowIndex, col: 'Superficie', message: 'Debe ser numérico' });
          }
       } else if (typeof superficie === 'number') {
          superficie = truncar2Decimales(superficie);
       }
    }

    let terraza = row['Terraza (m2)'] || row['Terraza'];
    if (terraza) {
       if (typeof terraza === 'string') {
          const cleanTerr = terraza.replace(',', '.');
          if(!isNaN(parseFloat(cleanTerr))) {
              terraza = truncar2Decimales(parseFloat(cleanTerr));
          } else {
              errors.push({ row: rowIndex, col: 'Terraza', message: 'Debe ser numérico' });
          }
       } else if (typeof terraza === 'number') {
          terraza = truncar2Decimales(terraza);
       }
    }

    ['Piso', 'Dormitorios', 'Baños'].forEach(field => {
      if (row[field] && isNaN(parseInt(row[field]))) {
          errors.push({ row: rowIndex, col: field, message: 'Debe ser número entero' });
          typeFailures[field] = (typeFailures[field] || 0) + 1;
      }
    });

    const estacionamientos = [row['Est. 1'], row['Est. 2'], row['Est. 3'], row['Est. 4']].filter(x => x && String(x).trim() !== '' && x !== '-');
    const bodegas = [row['Bodega 1'], row['Bodega 2']].filter(x => x && String(x).trim() !== '' && x !== '-');

    // El atributo ahora se toma de la columna única al final de la fila
    const observations = row['Atributo'] || (unitType !== 'Departamento' ? 'Sin atributo' : '');

    units.push({
      id: crypto.randomUUID(),
      projectId: tempId,
      type: unitType,
      numero: String(numero || 'ERROR'),
      estado: unitType === 'Departamento' ? 'Disponible' : 'Libre Asignación', 
      
      precioLista: typeof precio === 'number' ? precio : 0,
      precioVenta: typeof precio === 'number' ? precio : 0,
      
      superficie: typeof superficie === 'number' ? superficie : undefined,
      terraza: typeof terraza === 'number' ? terraza : undefined,
      piso: row['Piso'] ? parseInt(row['Piso']) : undefined,
      orientacion: row['Orientación'] || undefined,
      dormitorios: row['Dormitorios'] ? parseInt(row['Dormitorios']) : undefined,
      banos: row['Baños'] ? parseInt(row['Baños']) : undefined,

      bodegas: bodegas.map(String),
      estacionamientos: estacionamientos.map(String),

      pie: 0,
      bonoDescuento: 0,
      reservaMonto: 0,
      creditoHipotecario: 0,
      totalPagado: 0,
      saldoPorPagar: 0,
      planPagos: [],
      observaciones: observations
    });
  });

  Object.keys(typeFailures).forEach(col => {
      if (typeFailures[col] > jsonData.length * 0.5) {
          colErrors[col] = "Formato de columna incorrecto.";
      }
  });

  return { units, errors, colErrors };
}
