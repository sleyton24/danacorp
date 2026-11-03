import type * as XLSXTipos from 'xlsx';

/**
 * Carga SheetJS bajo demanda. Importarlo de forma estática lo metía en el bundle principal
 * (~400 kB) aunque solo se usa al importar/exportar planillas.
 */
export const cargarXlsx = (): Promise<typeof XLSXTipos> => import('xlsx');

/**
 * Descarga un libro como .xlsx. XLSX.writeFile no dispara la descarga de forma fiable en
 * el build de producción (Vite + build CDN de SheetJS — ver ProjectCreationWizard), así
 * que se genera el archivo como blob y se descarga con un <a>.
 */
export function descargarXlsx(XLSX: typeof XLSXTipos, wb: XLSXTipos.WorkBook, nombreArchivo: string) {
  const wbout = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  const blob = new Blob([wbout], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nombreArchivo;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
