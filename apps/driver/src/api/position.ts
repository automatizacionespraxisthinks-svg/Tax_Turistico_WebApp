import { ApiError, api } from './client';
import { marcarGps } from './gps-estado';

/**
 * Reporte de posición (§6, §9.2).
 *
 * Solo con turno abierto, y a la cadencia que manda la API en `/me`
 * (`POSITION_REPORT_*`, dos segundos por defecto). Esa cadencia es la del
 * mapa de la oficina: cada envío se reparte por el socket en cuanto llega,
 * así que el taxi se mueve en el panel al ritmo que se mande. Aquí no hay
 * número propio, para que cambiarlo en el servidor no deje a la PWA mandando
 * a otro ritmo ni obligue a recompilarla.
 *
 * Lo que se decide aquí es cada cuánto se ENVÍA, que es lo que gasta batería
 * y datos del conductor. Cada cuánto se guarda en la base lo decide el
 * servidor, y no es lo mismo: el panel puede ir a dos segundos sin que el
 * histórico del recorrido crezca por ello.
 */

export interface PositionIntervals {
  /** Segundos entre envíos con una carrera en curso. */
  ride: number;
  /** Segundos entre envíos en espera o en pausa. */
  idle: number;
}

/**
 * Último recurso, para una API que no mande `rules.positionSeconds`. No es
 * «la regla»: la regla vive en el entorno de la API. Esto solo evita que la
 * PWA se quede sin mandar nada si no la recibe.
 */
export const CADENCIA_POR_DEFECTO: PositionIntervals = { ride: 2, idle: 2 };

export interface PositionWatcher {
  stop: () => void;
  setRideId: (rideId: string | undefined) => void;
  /**
   * Manda la última posición ya, sin esperar la cadencia. Se usa al volver a
   * la aplicación: la oficina lleva un rato sin saber nada de ese taxi.
   */
  flush: () => void;
  /** Última posición conocida, para adjuntarla a los comandos de la carrera. */
  last: () => { lat: number; lng: number } | undefined;
}

/** Punto de respaldo SOLO en desarrollo, cuando el navegador niega el GPS. */
const DEV_FALLBACK = { lat: 5.7803, lng: -73.1142 };

/**
 * Más imprecisa que esto, la lectura es de antenas o wifi, no de GPS: puede
 * caer a un kilómetro de donde está el taxi.
 */
const PRECISION_MAXIMA_M = 100;

/** Cuánto vale una lectura buena para seguir descartando las imprecisas. */
const VIGENCIA_DE_LA_BUENA_MS = 30_000;

/**
 * Una lectura más vieja que esto no se manda como «posición de ahora»: se
 * pide otra al GPS. Antes, al volver a la aplicación se reenviaba la última
 * guardada —de media hora, si el teléfono estuvo bloqueado— y el servidor la
 * sellaba como recién llegada.
 */
const LECTURA_VIGENTE_MS = 20_000;

/** Envíos fallidos seguidos a partir de los cuales se le avisa al conductor. */
const FALLOS_PARA_AVISAR = 5;

export function watchPosition(options: {
  onError?: (message: string) => void;
  onSent?: () => void;
  /**
   * La API rechazó la posición (sin turno, sesión vencida): no es la señal.
   * La aplicación tiene que preguntar el estado real, no decirle al
   * conductor que revise los datos.
   */
  onRejected?: () => void;
  /** Cada lectura del GPS, también las que no toca enviar. */
  onPosition?: (point: { lat: number; lng: number }) => void;
  /**
   * La cadencia que dijo la API. Es una función y no un número porque se lee
   * en cada envío: el vigilante se crea al abrir el turno y vive hasta
   * cerrarlo, así que una reconexión que traiga otra cadencia manda desde el
   * envío siguiente sin tener que recrearlo.
   */
  intervals: () => PositionIntervals;
}): PositionWatcher {
  let rideId: string | undefined;
  let lastPoint: { lat: number; lng: number } | undefined;
  let lastAccuracy: number | undefined;
  /** Cuándo llegó la última lectura que se aceptó (la de `lastPoint`). */
  let lastReadingAt = 0;
  /** Cuándo llegó la última lectura precisa, para descartar las malas cerca de ella. */
  let lastGoodAt = 0;
  let lastSentAt = 0;
  let fallosSeguidos = 0;
  let avisado = false;
  let watchId: number | undefined;
  let fallbackTimer: number | undefined;
  let latido: number | undefined;
  let pidiendo = false;
  /** Tras `stop()` nada más sale: una lectura en vuelo puede llegar después. */
  let detenido = false;
  let ultimoRechazo = 0;

  const intervalMs = () =>
    (rideId ? options.intervals().ride : options.intervals().idle) * 1000;

  const enviar = (point: { lat: number; lng: number }, accuracyMeters?: number) => {
    if (detenido) return;
    lastSentAt = Date.now();

    void api
      .post('/v1/driver/position', {
        point,
        accuracyMeters: accuracyMeters ? Math.round(accuracyMeters) : undefined,
        rideId,
      })
      .then(() => {
        fallosSeguidos = 0;
        avisado = false;
        options.onSent?.();
      })
      .catch((error: unknown) => {
        if (detenido) return;
        // Un «no» del servidor no es falta de señal: se pregunta el estado
        // real, como mucho una vez cada medio minuto.
        if (error instanceof ApiError && !error.isRetryable) {
          if (Date.now() - ultimoRechazo > 30_000) {
            ultimoRechazo = Date.now();
            options.onRejected?.();
          }
          return;
        }
        /*
         * Una posición perdida no se reintenta: la siguiente llega en
         * segundos y vale más que la vieja. Pero si se pierden varias
         * seguidas, el conductor tiene que saberlo (30/11/2026): la oficina
         * deja de verlo, no le llegan las carreras cercanas y a los veinte
         * minutos se le cierra el turno. Antes esto pasaba en silencio.
         */
        fallosSeguidos += 1;
        if (fallosSeguidos >= FALLOS_PARA_AVISAR && !avisado) {
          avisado = true;
          options.onError?.('Tu ubicación no está llegando a la oficina. Revisa los datos del celular.');
        }
      });
  };

  const report = (lat: number, lng: number, accuracyMeters?: number) => {
    if (detenido) return;
    const ahora = Date.now();
    /*
     * Una lectura por antenas no reemplaza a una buena reciente (30/11/2026):
     * movería el taxi en el mapa y le cambiaría las carreras cercanas. Si no
     * hay ninguna buena reciente (bajo techo, GPS arrancando), vale la que
     * haya: una posición aproximada es mejor que ninguna.
     */
    const imprecisa = accuracyMeters !== undefined && accuracyMeters > PRECISION_MAXIMA_M;
    if (imprecisa && ahora - lastGoodAt < VIGENCIA_DE_LA_BUENA_MS) return;
    if (!imprecisa) lastGoodAt = ahora;

    // Se recuerda siempre, aunque toque no enviarla todavía: los comandos de
    // la carrera la necesitan para registrar dónde estaba el conductor.
    lastPoint = { lat, lng };
    lastAccuracy = accuracyMeters;
    lastReadingAt = ahora;
    options.onPosition?.(lastPoint);

    if (ahora - lastSentAt < intervalMs()) return;
    enviar(lastPoint, accuracyMeters);
  };

  /**
   * Una lectura nueva, pedida al GPS (30/11/2026).
   *
   * `watchPosition` solo entrega lecturas cuando el navegador quiere, y con
   * el taxi parqueado puede pasar mucho sin ninguna: la oficina lo veía como
   * «sin ubicación» estando en servicio, y con el cierre de turno a los
   * veinte minutos lo perdía. Se pide una de verdad, no se reenvía la vieja.
   */
  const pedirLectura = () => {
    if (detenido || pidiendo || !('geolocation' in navigator)) return;
    pidiendo = true;
    // Por si el navegador no llama a ninguna de las dos (permiso sin
    // contestar, página suspendida): que no deje de pedir para siempre.
    const seguro = window.setTimeout(() => {
      pidiendo = false;
    }, 20_000);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        window.clearTimeout(seguro);
        pidiendo = false;
        // También esta lectura dice que el GPS funciona.
        marcarGps(true);
        report(position.coords.latitude, position.coords.longitude, position.coords.accuracy);
      },
      (error) => {
        window.clearTimeout(seguro);
        pidiendo = false;
        // Si el GPS se apagó y el vigilante se quedó callado, esto lo detecta.
        if (error.code === error.POSITION_UNAVAILABLE || error.code === error.PERMISSION_DENIED) marcarGps(false);
      },
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 15_000 },
    );
  };

  if ('geolocation' in navigator) {
    watchId = navigator.geolocation.watchPosition(
      (position) => {
        marcarGps(true);
        report(position.coords.latitude, position.coords.longitude, position.coords.accuracy);
      },
      (error) => {
        // La pantalla de permisos se entera de que el GPS se apagó.
        // Con el permiso dado, «sin permiso» es la localización del teléfono
        // apagada (iPhone). La pantalla de permisos decide cuál de los dos es.
        if (error.code === error.POSITION_UNAVAILABLE || error.code === error.PERMISSION_DENIED) marcarGps(false);
        options.onError?.(
          error.code === error.PERMISSION_DENIED
            ? 'Sin permiso de ubicación: la oficina no puede ofrecerte carreras.'
            : 'No se pudo leer el GPS.',
        );

        // En desarrollo se reporta un punto fijo para poder probar el
        // despacho sin GPS. En producción no: una posición inventada haría
        // que el despacho ofreciera carreras a quien no está ahí.
        if (import.meta.env.DEV && fallbackTimer === undefined) {
          fallbackTimer = window.setInterval(
            () => report(DEV_FALLBACK.lat, DEV_FALLBACK.lng),
            5_000,
          );
          report(DEV_FALLBACK.lat, DEV_FALLBACK.lng);
        }
      },
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 15_000 },
    );

    /*
     * El latido: si en una cadencia no salió nada, se pide una lectura nueva.
     * Se revisa cada segundo (01/12/2026): antes cada 5 s y tras dos
     * cadencias, así que con el taxi parqueado —el navegador casi no entrega
     * lecturas si no hay movimiento— salía una posición cada 5 s y no cada 2,
     * que es la regla. Mientras hay una lectura pedida no se pide otra.
     */
    latido = window.setInterval(() => {
      if (Date.now() - lastSentAt >= intervalMs()) pedirLectura();
    }, 1_000);
  } else {
    options.onError?.('Este dispositivo no tiene ubicación.');
  }

  return {
    stop: () => {
      detenido = true;
      if (watchId !== undefined) navigator.geolocation.clearWatch(watchId);
      if (fallbackTimer !== undefined) window.clearInterval(fallbackTimer);
      if (latido !== undefined) window.clearInterval(latido);
    },
    setRideId: (next) => {
      rideId = next;
      // Al entrar en carrera puede cambiar la cadencia: se fuerza el próximo
      // envío para no arrastrar la espera de la anterior.
      lastSentAt = 0;
    },
    flush: () => {
      // Solo si la lectura es de ahora mismo; si no, se pide una nueva.
      if (lastPoint && Date.now() - lastReadingAt < LECTURA_VIGENTE_MS) enviar(lastPoint, lastAccuracy);
      else {
        lastSentAt = 0;
        pedirLectura();
      }
    },
    last: () => lastPoint,
  };
}
