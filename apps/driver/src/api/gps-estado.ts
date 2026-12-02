/**
 * Si el GPS está entregando lecturas (01/12/2026). Lo marca el vigilante del
 * turno en cada lectura o error, y la prueba suelta de `permisos.ts` fuera
 * de turno; lo lee la pantalla de permisos.
 *
 * Un error suelto no es «GPS apagado»: bajo techo o al arrancar, el
 * navegador también contesta que no hay posición. Solo cuenta si falla
 * durante [ESPERA_MS] sin una sola lectura buena; así el turno no se pausa
 * y se reanuda por un fallo pasajero.
 *
 * Va aparte, sin importar nada, para que el vigilante del GPS no arrastre
 * lo de instalar la app ni los avisos.
 */
export const ESPERA_MS = 15_000;

let fallaDesde: number | undefined;
let alguna = false;
const oyentes = new Set<() => void>();

export function marcarGps(lee: boolean, ahora = Date.now()): void {
  if (lee) {
    const cambia = fallaDesde !== undefined || !alguna;
    fallaDesde = undefined;
    alguna = true;
    if (cambia) avisarCambio();
    return;
  }
  alguna = true;
  fallaDesde ??= ahora;
}

/** `undefined`: todavía no se sabe, y no se bloquea por eso. */
export function gpsLeyendo(ahora = Date.now()): boolean | undefined {
  if (!alguna) return undefined;
  if (fallaDesde === undefined) return true;
  return ahora - fallaDesde < ESPERA_MS;
}

/** Si la última noticia del GPS fue una lectura buena (sin ningún fallo después). */
export function gpsConLecturaBuena(): boolean {
  return alguna && fallaDesde === undefined;
}

/** También avisa cuando cambia un permiso (lo dispara `permisos.ts`). */
export function alCambiarPermisos(f: () => void): () => void {
  oyentes.add(f);
  return () => oyentes.delete(f);
}

export function avisarCambio(): void {
  for (const f of oyentes) f();
}

/** Solo para las pruebas. */
export function reiniciarGps(): void {
  fallaDesde = undefined;
  alguna = false;
}
