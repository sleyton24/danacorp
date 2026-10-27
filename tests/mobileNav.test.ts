import { describe, it, expect } from 'vitest';
import { canSee } from '../src/components/MobileNav';
import type { AppView } from '../src/utils/viewAccess';

const ROLES = ['Admin', 'Supervisor', 'JefeSala', 'Ventas', 'Lectura'] as const;
const VIEWS: AppView[] = [
  'clients', 'inventory', 'prices', 'create_project', 'manage_projects', 'summary', 'settings',
  'audit', 'profile_admin', 'quoter', 'notifications', 'downloads', 'approvals', 'performance',
];

// Copia literal del canSee que MobileNav tenía antes de pasar a usar canViewView: el
// menú móvil no debe cambiar para ninguna vista que ya existía.
function canSeeAnterior(role: string, id: string): boolean {
  if (['audit', 'downloads', 'profile_admin', 'manage_projects', 'create_project'].includes(id)) {
    return role === 'Admin';
  }
  if (id === 'approvals') return ['JefeSala', 'Supervisor', 'Admin'].includes(role);
  if (id === 'performance') return role !== 'Lectura';
  if (id === 'summary') return role !== 'Ventas';
  if (role === 'Ventas') {
    return ['quoter', 'clients', 'prices', 'inventory', 'notifications', 'settings'].includes(id);
  }
  return true;
}

describe('MobileNav canSee', () => {
  it('coincide con las reglas anteriores en todas las vistas existentes', () => {
    for (const role of ROLES) {
      for (const view of VIEWS) {
        expect([role, view, canSee(role, view)]).toEqual([role, view, canSeeAnterior(role, view)]);
      }
    }
  });

  it('Gestión del proyecto aparece solo para Admin', () => {
    for (const role of ROLES) {
      expect(canSee(role, 'gestion')).toBe(role === 'Admin');
    }
  });
});
