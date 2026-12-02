import { describe, expect, it } from 'vitest';
import { decidirPausa } from './pausa-por-permisos';

const d = (fase: Parameters<typeof decidirPausa>[0]['fase'], falta: boolean, nuestra: boolean, ocupado = false) =>
  decidirPausa({ fase, falta, pausadoPorNosotros: nuestra, ocupado });

describe('PWA · pausa por permisos', () => {
  it('falta algo y está disponible: pausa', () => expect(d('available', true, false)).toBe('pausar'));
  it('la marca dice que pausamos pero sigue disponible: la pausa no llegó, se reintenta', () =>
    expect(d('available', true, true)).toBe('pausar'));
  it('mientras va una llamada o se espera el reintento, nada', () => {
    expect(d('available', true, false, true)).toBe('nada');
    expect(d('paused', false, true, true)).toBe('nada');
  });
  it('arreglado y la pausa fue nuestra: reanuda', () => expect(d('paused', false, true)).toBe('reanudar'));
  it('la pausa del conductor se respeta', () => {
    expect(d('paused', false, false)).toBe('nada');
    expect(d('paused', true, false)).toBe('nada');
  });
  it('ya disponible y arreglado: solo olvida la marca', () => expect(d('available', false, true)).toBe('olvidar'));
  it('la pausa no tuvo respuesta y ya lo arregló: manda reanudar (por si sí llegó)', () =>
    expect(
      decidirPausa({ fase: 'available', falta: false, pausadoPorNosotros: true, ocupado: false, pausaSinConfirmar: true }),
    ).toBe('reanudar'));
  it('en la oferta o la carrera no se toca nada', () => {
    for (const f of ['offer', 'ride'] as const) {
      expect(d(f, true, false)).toBe('nada');
      expect(d(f, false, true)).toBe('nada');
    }
  });
  it('en el resumen de la carrera (ya disponible para la oficina) también se pausa', () =>
    expect(d('summary', true, false)).toBe('pausar'));
  it('fuera de turno se olvida la marca', () => {
    expect(d('off_shift', true, true)).toBe('olvidar');
    expect(d('login', false, false)).toBe('nada');
  });
});
