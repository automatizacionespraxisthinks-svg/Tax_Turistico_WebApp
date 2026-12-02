/**
 * Cuándo la app pausa o reanuda el turno por los permisos (01/12/2026).
 *
 * La misma regla que la app de Android (`Permisos.decidir`), sin efectos
 * para poder probarla:
 *  - fuera de turno, la marca de «la pausa la puso la app» se olvida;
 *  - mientras va una llamada o se espera para reintentar, nada;
 *  - falta algo y está disponible: pausar. También si la marca ya dice que
 *    pausamos: si sigue disponible es que la pausa no llegó y se reintenta;
 *  - ya no falta nada y la pausa fue nuestra: reanudar si sigue en pausa, u
 *    olvidar la marca si ya está disponible.
 *
 * La marca solo se quita cuando la API confirma la reanudación. Si una pausa
 * llegó al servidor pero la respuesta se perdió (señal débil), la marca
 * sigue puesta y, al arreglarlo, se reanuda: antes quedaba en pausa como si
 * la hubiera tomado el conductor. Y si la pantalla todavía dice «disponible»
 * porque la respuesta de esa pausa no llegó (`pausaSinConfirmar`), tampoco
 * se olvida la marca: se manda reanudar, que el servidor acepta aunque ya
 * esté disponible (`cambiarEstadoDeTurno`), y así queda bien en los dos casos.
 */
export type FaseDeTurno = 'login' | 'off_shift' | 'available' | 'paused' | 'offer' | 'ride' | 'summary';
export type AccionPorPermisos = 'nada' | 'pausar' | 'reanudar' | 'olvidar';

/** Tras una llamada que no llegó, cuánto se espera para reintentar. */
export const REINTENTO_MS = 30_000;

export function decidirPausa(e: {
  fase: FaseDeTurno;
  falta: boolean;
  pausadoPorNosotros: boolean;
  ocupado: boolean;
  /** La última pausa que pidió la app no tuvo respuesta: no se sabe si llegó. */
  pausaSinConfirmar?: boolean;
}): AccionPorPermisos {
  if (e.fase === 'login' || e.fase === 'off_shift') return e.pausadoPorNosotros ? 'olvidar' : 'nada';
  if (e.ocupado) return 'nada';
  // El resumen de una carrera ya es «disponible» para la oficina: quien lo
  // deja abierto con el GPS apagado también se pausa (ronda 5).
  const disponible = e.fase === 'available' || e.fase === 'summary';
  if (e.falta && disponible) return 'pausar';
  if (!e.falta && e.pausadoPorNosotros) {
    if (e.fase === 'paused') return 'reanudar';
    if (disponible) return e.pausaSinConfirmar ? 'reanudar' : 'olvidar';
  }
  return 'nada';
}
