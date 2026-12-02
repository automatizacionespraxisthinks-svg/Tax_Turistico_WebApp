import { enablePush } from './push';
import { esIOS, instalada } from './instalacion';
import { avisarCambio, gpsConLecturaBuena, gpsLeyendo, marcarGps } from './gps-estado';

export { alCambiarPermisos } from './gps-estado';

/**
 * Permisos obligatorios de la PWA (01/12/2026, decisión de la empresa).
 *
 * Lo mismo que la app de Android, con lo que la web deja ver:
 *
 *  - iPhone: instalada en la pantalla de inicio (sin eso no hay avisos ni
 *    permiso de notificaciones), ubicación, GPS que lee, notificaciones y
 *    que el conductor sepa que la app tiene que quedar abierta en turno
 *    (Safari no lee el GPS con la app cerrada, y eso no hay permiso que lo
 *    arregle).
 *  - Android o computador desde el navegador: ubicación, GPS y notificaciones.
 *
 * La web no puede abrir los ajustes del teléfono. Cuando el permiso ya se
 * negó, el navegador no vuelve a preguntar: solo queda explicar dónde se
 * activa (`pasos`).
 */
export interface Requisito {
  clave: 'instalada' | 'ubicacion' | 'gps' | 'notificaciones' | 'pantalla';
  nombre: string;
  listo: boolean;
  detalle: string;
  /** Texto del botón. Sin `arreglar`, el botón solo vuelve a revisar. */
  accion: string;
  /** Sin él no llegan carreras: con el turno abierto, se pausa. */
  enTurno: boolean;
  arreglar?: () => Promise<void> | void;
  /** Dónde activarlo a mano, cuando la app no puede pedirlo. */
  pasos?: string[];
}

/* ------------------------------------------------------------------ GPS */

/** Una lectura suelta: dice si el GPS está encendido (y pide el permiso si no se ha pedido). */
let probando: Promise<void> | undefined;

export function probarGps(): Promise<void> {
  // Una lectura a la vez: fuera de turno se repite cada 3 s mientras falle.
  probando ??= leerUnaVez().finally(() => {
    probando = undefined;
  });
  return probando;
}

function leerUnaVez(): Promise<void> {
  return new Promise((resolve) => {
    if (!('geolocation' in navigator)) return resolve();
    navigator.geolocation.getCurrentPosition(
      () => {
        guardar(CLAVE_UBICACION, '1');
        marcarGps(true);
        resolve();
      },
      (error) => {
        // Un fallo suelto no cuenta: `gps-estado` espera 15 s sin lecturas.
        if (error.code === error.POSITION_UNAVAILABLE || error.code === error.PERMISSION_DENIED) marcarGps(false);
        // Negada sin mostrar diálogo (iPhone con «No permitir» o con la
        // localización apagada, donde Safari suele seguir diciendo «prompt»):
        // se recuerda para enseñar los pasos de Ajustes en vez de un botón
        // que no hace nada (ronda 6).
        if (error.code === error.PERMISSION_DENIED) guardar(CLAVE_UBICACION, '0');
        resolve();
      },
      { enableHighAccuracy: true, maximumAge: 30_000, timeout: 12_000 },
    );
  });
}

/**
 * Fuera de turno no hay vigilante del GPS: una lectura suelta dice si está
 * encendido. Solo con el permiso ya dado: con el permiso sin pedir, la
 * lectura sacaría el diálogo del navegador sin que el conductor tocara nada,
 * y si lo cierra varias veces Chrome lo bloquea solo.
 */
export async function probarGpsSiHayPermiso(): Promise<void> {
  // Lo que dice el navegador, no lo último que se supo: con «prompt» la
  // lectura sacaría el diálogo cada 3 s sin que el conductor tocara nada.
  const real = await permisoReal();
  if (real === 'granted' || (real === undefined && (await estadoUbicacion()) === 'granted')) await probarGps();
}

/* --------------------------------------------------------------- estado */

const CLAVE_UBICACION = 'tax.ubicacionConcedida';
const CLAVE_PANTALLA = 'tax.avisoPantallaAbierta';
const CLAVE_COMPLETOS = 'tax.permisosCompletos';

function leer(clave: string): string | null {
  try {
    return localStorage.getItem(clave);
  } catch {
    return null;
  }
}

function guardar(clave: string, valor: string): void {
  try {
    localStorage.setItem(clave, valor);
  } catch {
    /* modo privado: se volverá a mostrar, nada más */
  }
}

const CLAVE_PAUSA = 'tax.pausadoPorPermisos';

/** Si la pausa del turno la puso la app (no el conductor). */
export function leerMarcaDePausa(): boolean {
  return leer(CLAVE_PAUSA) === '1';
}

export function guardarMarcaDePausa(valor: boolean): void {
  try {
    if (valor) localStorage.setItem(CLAVE_PAUSA, '1');
    else localStorage.removeItem(CLAVE_PAUSA);
  } catch {
    /* modo privado */
  }
}

/** Si alguna vez tuvo todo: «Antes de empezar» la primera vez, «Falta activar…» después. */
export function permisosCompletosAlgunaVez(): boolean {
  return leer(CLAVE_COMPLETOS) === '1';
}

export function marcarPermisosCompletos(): void {
  guardar(CLAVE_COMPLETOS, '1');
}

/**
 * Un solo objeto de permiso para toda la app: pedir uno nuevo cada 3 s con
 * su `onchange` los iba acumulando, y al cambiar el permiso cada uno
 * disparaba otra revisión.
 */
let permisoUbicacion: Promise<PermissionStatus | null> | undefined;

/** El estado que da el navegador; `undefined` si no tiene la API de permisos. */
async function permisoReal(): Promise<PermissionState | undefined> {
  await estadoUbicacion();
  return (await permisoUbicacion)?.state;
}

async function estadoUbicacion(): Promise<PermissionState> {
  // Sin la API de permisos (iPhone anterior a iOS 16, algunos WebView) no se
  // rompe la revisión: antes la llamada fallaba antes del `.catch` y la
  // pantalla de permisos no salía nunca en ese teléfono.
  permisoUbicacion ??= (navigator.permissions?.query({ name: 'geolocation' }) ?? Promise.reject(new Error('sin api')))
    .then((estado) => {
      // Si cambia mientras la app está abierta, se revisa ya.
      estado.onchange = avisarCambio;
      return estado;
    })
    .catch(() => null);
  const estado = await permisoUbicacion;
  const lectura = estado?.state;
  if (lectura === 'denied') guardar(CLAVE_UBICACION, '0');
  if (lectura === 'granted' || lectura === 'denied') return lectura;
  // Si el GPS del turno está leyendo, la ubicación está permitida aunque el
  // navegador diga «prompt» (Firefox sin «recordar»): no se pausa a quien
  // está mandando posiciones.
  // Solo una lectura buena de verdad: durante los 15 s de gracia de un fallo
  // `gpsLeyendo` todavía dice que sí.
  if (gpsConLecturaBuena()) return 'granted';
  /*
   * Sin la API de permisos (Safari viejo), o «prompt» aunque ya funcione
   * (Firefox sin «recordar»): vale lo último que se supo. Sin esto, ese
   * conductor se quedaba en la pantalla de permisos para siempre.
   */
  const guardada = leer(CLAVE_UBICACION);
  return guardada === '1' ? 'granted' : guardada === '0' ? 'denied' : 'prompt';
}

function estadoNotificaciones(): NotificationPermission | 'sin-soporte' {
  return 'Notification' in window ? Notification.permission : 'sin-soporte';
}

/**
 * La lista, en el orden en que se piden. `soloInstalar`: antes de entrar en
 * iPhone solo importa instalarla —si entra desde Safari y luego la instala,
 * tiene que volver a escribir su código—.
 */
export async function revisarPermisos(opciones: { enTurno: boolean; soloInstalar?: boolean }): Promise<Requisito[]> {
  const ios = esIOS();
  const lista: Requisito[] = [];

  if (ios) {
    lista.push({
      clave: 'instalada',
      nombre: 'Instalada en la pantalla de inicio',
      listo: instalada(),
      detalle:
        'En iPhone las ofertas solo llegan si la app está en la pantalla de inicio. Después ábrela desde el ícono y entra con tu código.',
      accion: 'Ya la instalé',
      enTurno: false,
      pasos: [
        'Si la abriste desde WhatsApp, Instagram o Facebook, ábrela en Safari (toca ⋯ o el ícono de brújula › «Abrir en Safari»).',
        'En Safari, toca Compartir (el cuadro con la flecha, abajo).',
        'Elige «Agregar a pantalla de inicio» y toca «Agregar».',
        'Cierra Safari y abre Tax Turístico desde el ícono nuevo.',
      ],
    });
    if (opciones.soloInstalar) return lista;
  }

  const ubicacion = await estadoUbicacion();
  lista.push({
    clave: 'ubicacion',
    nombre: 'Ubicación',
    // En turno, «prompt» antes de la primera lectura del GPS todavía no dice
    // nada (iPhone al recargar la app): no se pausa por eso.
    listo: ubicacion === 'granted' || (opciones.enTurno && ubicacion === 'prompt' && gpsLeyendo() === undefined),
    detalle: 'Para ofrecerte las carreras que te quedan cerca.',
    accion: ubicacion === 'denied' ? 'Ya la permití' : 'Permitir ubicación',
    enTurno: true,
    // Negada, el botón vuelve a leer: si ya la permitió en Ajustes, queda lista.
    arreglar: probarGps,
    pasos:
      ubicacion !== 'denied'
        ? undefined
        : ios
          ? [
              'Abre Ajustes › Privacidad y seguridad › Localización y actívala.',
              'Ahí mismo, en «Sitios web de Safari», elige «Al usar la app» y activa «Ubicación exacta».',
              'Vuelve a Tax Turístico.',
            ]
          : [
              'Mantén presionado el ícono de Tax Turístico › Información de la app.',
              'Permisos › Ubicación › «Permitir». Si la usas desde Chrome: toca el candado junto a la dirección › Permisos › Ubicación.',
              'Vuelve a Tax Turístico.',
            ],
  });

  lista.push({
    clave: 'gps',
    nombre: 'GPS encendido',
    // Solo se puede saber con permiso; sin él, el paso de arriba va primero.
    listo: ubicacion !== 'granted' || gpsLeyendo() !== false,
    detalle: 'El GPS del teléfono está apagado.',
    accion: 'Ya lo encendí',
    enTurno: true,
    arreglar: probarGps,
    pasos: ios
      ? ['Abre Ajustes › Privacidad y seguridad › Localización y actívala.', 'Vuelve a Tax Turístico.']
      : ['Desliza desde arriba de la pantalla y toca «Ubicación» para encenderla.', 'Vuelve a Tax Turístico.'],
  });

  const avisos = estadoNotificaciones();
  /*
   * Un navegador sin avisos (el de Facebook, Instagram o WhatsApp, o un
   * iPhone anterior a iOS 16.4) no tiene botón que los active: solo queda
   * decir dónde abrirla. Antes el botón no hacía nada y no había salida.
   */
  const sinAvisos = avisos === 'sin-soporte';
  lista.push({
    clave: 'notificaciones',
    nombre: 'Notificaciones',
    listo: avisos === 'granted',
    detalle: 'Para que te lleguen las ofertas de carrera aunque el teléfono esté bloqueado.',
    accion: avisos === 'denied' ? 'Ya las permití' : sinAvisos ? 'Ya lo hice' : 'Permitir notificaciones',
    enTurno: true,
    arreglar:
      avisos === 'default'
        ? async () => {
            const respuesta = await Notification.requestPermission();
            // Con el turno abierto, además se registra el teléfono para los avisos.
            if (respuesta === 'granted' && opciones.enTurno) await enablePush().catch(() => undefined);
          }
        : undefined,
    pasos: sinAvisos
      ? ios
        ? [
            'Tu iPhone necesita iOS 16.4 o más reciente: Ajustes › General › Actualización de software.',
            'Después abre Tax Turístico desde el ícono de la pantalla de inicio.',
          ]
        : [
            'Este navegador no recibe avisos. Abre la app en Google Chrome:',
            'Copia la dirección de esta página y pégala en Chrome (no en Facebook, Instagram ni WhatsApp).',
          ]
      : avisos === 'denied'
        ? ios
          ? ['Abre Ajustes › Notificaciones › Tax Turístico.', 'Activa «Permitir notificaciones».', 'Vuelve a Tax Turístico.']
          : [
              'Mantén presionado el ícono de Tax Turístico › Información de la app › Notificaciones.',
              'Actívalas. Si la usas desde Chrome: candado junto a la dirección › Permisos › Notificaciones.',
              'Vuelve a Tax Turístico.',
            ]
        : undefined,
  });

  if (ios) {
    lista.push({
      clave: 'pantalla',
      nombre: 'App abierta durante el turno',
      listo: leer(CLAVE_PANTALLA) === '1',
      detalle:
        'En iPhone el GPS solo funciona con la app abierta en pantalla. Durante el turno no la cierres ni cambies a otra app: nosotros evitamos que la pantalla se apague. Si la cierras, a los 20 minutos se cierra tu turno.',
      accion: 'Entendido',
      enTurno: false,
      arreglar: () => guardar(CLAVE_PANTALLA, '1'),
    });
  }

  return lista;
}
