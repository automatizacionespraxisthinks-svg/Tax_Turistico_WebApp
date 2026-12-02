import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Circle } from 'lucide-react';
import { Button, cn } from '@tax/ui';
import {
  alCambiarPermisos,
  marcarPermisosCompletos,
  permisosCompletosAlgunaVez,
  probarGpsSiHayPermiso,
  revisarPermisos,
  type Requisito,
} from '../api/permisos';
import { gpsLeyendo } from '../api/gps-estado';
import { Screen } from './Chrome';

/**
 * Los permisos, siempre al día (01/12/2026): al montar, cada 3 s mientras la
 * app está a la vista, al volver a ella (de Ajustes, por ejemplo) y cuando
 * el navegador avisa que un permiso cambió. `null` mientras se revisa la
 * primera vez: no se muestra nada todavía, para no hacer parpadear la
 * pantalla de permisos a quien ya los tiene todos.
 */
export function usePermisos(opciones: { activo: boolean; enTurno: boolean; soloInstalar?: boolean }) {
  const { activo, enTurno, soloInstalar } = opciones;
  const [requisitos, setRequisitos] = useState<Requisito[] | null>(null);
  /**
   * Cada vez que se deja de revisar (oferta, carrera) cambia: una revisión
   * que estaba en vuelo y vuelve después ya no vale (antes podía pausar el
   * turno con una lista vieja al volver a «disponible»).
   */
  const vuelta = useRef(0);

  const revisar = useCallback(async () => {
    const mia = vuelta.current;
    const lista = await revisarPermisos({ enTurno, soloInstalar });
    if (mia !== vuelta.current) return;
    setRequisitos(lista);
    if (!soloInstalar && lista.every((r) => r.listo)) marcarPermisosCompletos();
  }, [enTurno, soloInstalar]);

  useEffect(() => {
    if (!activo) {
      // En la oferta o la carrera no se revisa: al volver, la lista vieja no
      // puede pausar el turno antes de la revisión nueva.
      vuelta.current += 1;
      setRequisitos(null);
      return;
    }
    void revisar();
    // Fuera de turno no hay vigilante del GPS: una lectura dice si está encendido.
    if (!enTurno && !soloInstalar) void probarGpsSiHayPermiso().then(revisar);

    const alVolver = () => {
      if (document.visibilityState !== 'visible') return;
      void revisar();
      if (!enTurno && !soloInstalar) void probarGpsSiHayPermiso().then(revisar);
    };
    const reloj = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void revisar();
      // Fuera de turno, si el GPS falló, se vuelve a leer: un fallo suelto
      // (bajo techo) no puede dejar la pantalla puesta hasta que toque dos veces.
      if (!enTurno && !soloInstalar && gpsLeyendo() !== true) void probarGpsSiHayPermiso().then(revisar);
    }, 3_000);
    const quitar = alCambiarPermisos(() => void revisar());
    document.addEventListener('visibilitychange', alVolver);
    return () => {
      window.clearInterval(reloj);
      quitar();
      document.removeEventListener('visibilitychange', alVolver);
    };
  }, [activo, enTurno, soloInstalar, revisar]);

  return { requisitos, revisar };
}

function tituloEnTurno(r: Requisito): string {
  switch (r.clave) {
    case 'gps':
      return 'Se apagó el GPS';
    case 'ubicacion':
      return 'Se quitó el permiso de ubicación';
    case 'notificaciones':
      return 'Se apagaron las notificaciones';
    default:
      return `Falta: ${r.nombre.toLowerCase()}`;
  }
}

/**
 * La pantalla que tapa todo mientras falte algo: un permiso a la vez, con
 * su botón grande, y la lista para ver cuánto falta. Se va sola cuando todo
 * está listo; no tiene botón de «Entrar».
 */
export function PantallaPermisos({
  requisitos,
  fase,
  onRevisar,
  onSalir,
  pausaDelConductor = false,
}: {
  requisitos: Requisito[];
  fase: 'login' | 'off_shift' | 'available' | 'paused';
  onRevisar: () => Promise<void>;
  /**
   * Cerrar el turno (en turno) o cambiar de conductor (fuera de turno). Sin
   * esto, quien no podía dar un permiso no tenía cómo salir (revisión del
   * 01/12/2026). Antes de entrar no hay nada que cerrar.
   */
  onSalir?: () => void;
  /** La pausa la puso el conductor, no la app: al arreglarlo sigue en pausa. */
  pausaDelConductor?: boolean;
}) {
  const [trabajando, setTrabajando] = useState(false);
  const [verPasos, setVerPasos] = useState(false);
  const pendientes = requisitos.filter((r) => !r.listo);
  const actual = pendientes[0];

  // Al pasar al siguiente permiso, los pasos del anterior se cierran.
  useEffect(() => setVerPasos(false), [actual?.clave]);

  if (!actual) return null;

  const listos = requisitos.length - pendientes.length;
  const enTurno = fase === 'available' || fase === 'paused';
  // Antes de entrar (iPhone sin instalar) siempre es la primera vez.
  const momento = enTurno ? 'turno' : fase !== 'login' && permisosCompletosAlgunaVez() ? 'volver' : 'primera';
  const falta = pendientes.length === 1 ? '1 permiso' : `${pendientes.length} permisos`;

  const titulo =
    momento === 'primera' ? 'Antes de empezar' : momento === 'volver' ? `Falta activar ${falta}` : tituloEnTurno(actual);
  const texto =
    momento === 'primera'
      ? 'Activa estos permisos para poder trabajar. Sin ellos no te llegan carreras.'
      : momento === 'volver'
        ? 'Desde la última vez se desactivó algo. Actívalo para seguir trabajando.'
        : pausaDelConductor
          ? 'Actívalo para seguir trabajando. Tu turno sigue abierto y en la pausa que tomaste.'
          : actual.enTurno
            ? 'Mientras falte, no te llegan carreras. Tu turno sigue abierto y vuelves a estar disponible apenas lo arregles.'
            : 'Actívalo para no perder carreras. Tu turno sigue abierto.';

  const pulsar = async () => {
    // Lo que la app no puede pedir se explica; el botón solo vuelve a revisar.
    if (actual.pasos && !verPasos) {
      setVerPasos(true);
      return;
    }
    setTrabajando(true);
    try {
      await actual.arreglar?.();
      await onRevisar();
    } finally {
      setTrabajando(false);
    }
  };

  const textoBoton = actual.pasos && !verPasos ? 'Ver cómo activarlo' : actual.accion;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className={cn(
          'shrink-0 px-5 py-5',
          momento === 'primera' && 'bg-brand text-on-brand',
          momento === 'volver' && 'tone-warning bg-[var(--tone-bg)] text-[var(--tone-ink)]',
          momento === 'turno' && 'tone-critical bg-[var(--tone-bg)] text-[var(--tone-ink)]',
        )}
      >
        {enTurno ? (
          <p className="text-caption font-semibold">{fase === 'paused' ? 'En turno · en pausa' : 'En turno'}</p>
        ) : null}
        <h1 className="text-[1.75rem] font-semibold leading-tight tracking-[-0.015em]">{titulo}</h1>
        <p className="mt-1 text-base opacity-90">{texto}</p>
      </div>

      <Screen className="gap-4 pt-4">
        <div className="space-y-1.5">
          <div className="h-2 overflow-hidden rounded-full bg-surface-sunk">
            <div
              className="h-full rounded-full bg-[var(--estado-disponible)] transition-[width] duration-300"
              style={{ width: `${Math.round((100 * listos) / requisitos.length)}%` }}
            />
          </div>
          <p className="text-caption text-ink-muted">
            {listos} de {requisitos.length} listos
          </p>
        </div>

        <div className="tone-info space-y-2 rounded-lg border border-[var(--tone-line)] bg-[var(--tone-bg)] px-4 py-4">
          <p className="text-lg font-semibold text-brand-ink">{actual.nombre}</p>
          <p className="text-base text-ink">{actual.detalle}</p>
          {verPasos && actual.pasos ? (
            <ol className="list-decimal space-y-1 pl-5 text-base text-ink">
              {actual.pasos.map((paso) => (
                <li key={paso}>{paso}</li>
              ))}
            </ol>
          ) : null}
          <Button size="lg" variant="primary" className="w-full" loading={trabajando} onClick={() => void pulsar()}>
            {textoBoton}
          </Button>
        </div>

        <ul className="rounded-lg bg-surface px-4 shadow-sm">
          {requisitos.map((r) => (
            <li
              key={r.clave}
              className="flex items-center gap-3 border-b border-line py-3 text-base last:border-b-0"
            >
              {r.listo ? (
                <Check className="size-5 shrink-0 text-[var(--estado-disponible)]" aria-label="Listo" />
              ) : (
                <Circle
                  className={cn('size-5 shrink-0', r === actual ? 'text-brand-ink' : 'text-ink-muted')}
                  aria-label="Falta"
                />
              )}
              <span className={cn(r.listo ? 'text-ink-muted' : 'text-ink', r === actual && 'font-semibold')}>
                {r.nombre}
              </span>
            </li>
          ))}
        </ul>

        <p className="text-center text-base font-semibold text-ink-muted">
          {pendientes.length === 1 ? 'Falta 1 para seguir' : `Faltan ${pendientes.length} para seguir`}
        </p>

        {onSalir ? (
          <Button
            size="lg"
            variant={enTurno ? 'ghost-danger' : 'ghost'}
            className="w-full"
            onClick={onSalir}
          >
            {enTurno ? 'Cerrar turno' : 'Cambiar de conductor en este celular'}
          </Button>
        ) : null}
      </Screen>
    </div>
  );
}
