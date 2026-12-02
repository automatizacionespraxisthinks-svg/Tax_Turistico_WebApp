package co.taxturistico.conductor

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Permisos obligatorios (01/12/2026, decisión de la empresa).
 *
 * Sin la ubicación, el GPS encendido, las notificaciones y lo demás, el
 * conductor quedaba «en turno» sin recibir carreras y la oficina lo veía
 * como un taxi fantasma. Ahora la app no deja seguir sin ellos:
 *
 *  - después de entrar, y cada vez que vuelve a la app, si falta algo sale
 *    esta pantalla en lugar de la de turno, y se queda hasta que todo esté
 *    listo. Pide un permiso a la vez y se revisa sola al volver de Ajustes;
 *  - lo mismo en el resumen de una carrera, que para la oficina ya es
 *    «disponible»;
 *  - con el turno abierto, si se apaga algo de lo que hace llegar las
 *    carreras (`Requisito.enTurno`), el turno se pone en pausa y se avisa
 *    aunque la app esté cerrada (`MotorDeTurno.vigilarPermisos`). Al
 *    arreglarlo vuelve solo a disponible.
 *
 * En carrera no se bloquea la pantalla: con un pasajero a bordo, un letrero
 * pide arreglarlo sin quitarle los botones de la carrera.
 */
object Permisos {
    /** El turno lo puso en pausa la app, no el conductor: al arreglarlo se reanuda solo. */
    var pausadoPorPermisos: Boolean
        get() = Prefs.pausadoPorPermisos
        set(value) {
            Prefs.pausadoPorPermisos = value
        }

    /**
     * Cuánto tiene que faltar algo antes de pausar: un GPS que tarda en
     * contestar o un permiso que el sistema aún no ha leído (iPhone al
     * revivir el turno) no pueden poner el turno en pausa y sacarlo enseguida.
     */
    const val ESPERA_MS = 5_000L

    /**
     * Si la app está en pantalla: entonces lo dice la pantalla de permisos y
     * el aviso del sistema sobra (en el emulador salía encima de la app).
     */
    var appEnPantalla = false
        set(value) {
            field = value
            if (!value) fueraDesde = ahoraMs() else visitas++
        }

    /** Cuántas veces volvió a la app: al abrirla se quita el aviso, y si sale sin arreglarlo, se vuelve a avisar. */
    var visitas = 0
        private set

    /** Desde cuándo la app no está en pantalla. */
    private var fueraDesde = 0L

    /**
     * Si toca avisar por el sistema: la app lleva un rato fuera de pantalla.
     * Al tocar «Encender GPS» la app abre Ajustes; si el aviso saliera en ese
     * momento, taparía la pantalla donde lo está arreglando.
     */
    fun avisarPorElSistema(ahora: Long = ahoraMs()): Boolean =
        !appEnPantalla && ahora - fueraDesde >= FUERA_PARA_AVISAR_MS

    const val FUERA_PARA_AVISAR_MS = 15_000L

    private val escena = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var faltaDesde = 0L
    private var pidiendo = false

    /**
     * Tras una pausa o una reanudación que no llegó (sin señal), cuándo se
     * vuelve a intentar. Sin reintento, un conductor con el GPS apagado
     * seguía «disponible» para la oficina, o uno que ya lo arregló seguía en
     * pausa sin saberlo (auditoría del 01/12/2026). Sin espera, se intentaba
     * cada segundo y medio.
     */
    const val REINTENTO_MS = 30_000L
    private var esperarHasta = 0L

    /** La última pausa no tuvo respuesta: no se sabe si llegó al servidor. */
    private var pausaSinConfirmar = false

    fun faltantes(): List<Requisito> = runCatching { plataforma.requisitos() }.getOrDefault(emptyList()).filterNot { it.listo }

    /**
     * Pausa o reanuda el turno según lo que falte. La llaman el motor del
     * turno (cada 3 s, también con la app cerrada) y la pantalla (cada 1,5 s):
     * si el conductor quita un permiso, Android mata el proceso y el motor
     * no vuelve a arrancar sin él, así que la pantalla tiene que poder
     * pausar sola. Llamarla de los dos lados no duplica nada.
     *
     * Devuelve si falta algo desde hace más de [ESPERA_MS]: entonces el motor
     * avisa al conductor.
     */
    fun aplicarEnTurno(fase: Fase, faltanEnTurno: List<Requisito>, ahora: Long = ahoraMs(), sinEsperar: Boolean = false): Boolean {
        val falta = faltanEnTurno.isNotEmpty()
        if (!falta) faltaDesde = 0L else if (faltaDesde == 0L) faltaDesde = ahora
        val confirmada = falta && (sinEsperar || ahora - faltaDesde >= ESPERA_MS)
        when (decidir(fase, confirmada, !falta, pausadoPorPermisos, pidiendo || ahora < esperarHasta, pausaSinConfirmar)) {
            AccionPermisos.OLVIDAR -> {
                pausadoPorPermisos = false
                pausaSinConfirmar = false
            }
            AccionPermisos.PAUSAR -> {
                pausadoPorPermisos = true
                pidiendo = true
                escena.launch {
                    val error = Sesion.pausar()
                    Diagnostico.evento(if (error == null) "Turno en pausa: faltan permisos" else "No se pudo pausar: $error")
                    pausaSinConfirmar = error != null
                    if (error != null) {
                        // No llegó, o llegó y se perdió la respuesta (señal débil): la
                        // marca se queda. Si sigue disponible, se vuelve a pausar en
                        // 30 s; si la pausa sí llegó, al arreglarlo se reanuda sola
                        // (antes quedaba en pausa como si la hubiera tomado el conductor).
                        esperarHasta = ahoraMs() + REINTENTO_MS
                    } else if (faltantes().none { it.enTurno }) {
                        // Si mientras iba la pausa ya lo arregló, se reanuda ya.
                        reanudar()
                    }
                    pidiendo = false
                }
            }
            AccionPermisos.REANUDAR -> {
                pidiendo = true
                escena.launch {
                    reanudar()
                    pidiendo = false
                }
            }
            AccionPermisos.NADA -> Unit
        }
        return confirmada
    }

    /** La marca se quita solo si la API confirmó; si no, se reintenta en 30 s. */
    private suspend fun reanudar() {
        val error = Sesion.reanudar()
        Diagnostico.evento(if (error == null) "Permisos de vuelta: otra vez disponible" else "No se pudo reanudar: $error")
        if (error == null) {
            pausadoPorPermisos = false
            pausaSinConfirmar = false
        } else {
            pausadoPorPermisos = true
            esperarHasta = ahoraMs() + REINTENTO_MS
        }
    }

    enum class AccionPermisos { NADA, PAUSAR, REANUDAR, OLVIDAR }

    /**
     * La decisión, sin efectos, para poder probarla:
     *  - fuera de turno, la marca de «pausa nuestra» se olvida;
     *  - falta algo desde hace rato y está disponible: pausar (si ya la
     *    pedimos y sigue disponible, es que no llegó: se reintenta);
     *  - ya no falta nada y la pausa fue nuestra: reanudar si sigue en
     *    pausa, u olvidar la marca si ya no lo está (la quitó el conductor
     *    o la pausa no llegó a la API).
     * En carrera no se pausa ni se reanuda.
     */
    fun decidir(
        fase: Fase,
        faltaConfirmada: Boolean,
        nadaFalta: Boolean,
        pausadoPorNosotros: Boolean,
        pidiendo: Boolean,
        pausaSinConfirmar: Boolean = false,
    ): AccionPermisos {
        val enTurno = fase == Fase.DISPONIBLE || fase == Fase.PAUSA || fase == Fase.CARRERA || fase == Fase.RESUMEN
        if (!enTurno) return if (pausadoPorNosotros) AccionPermisos.OLVIDAR else AccionPermisos.NADA
        if (pidiendo) return AccionPermisos.NADA
        // El resumen de la carrera también es «disponible» para la oficina
        // (ronda 5): quien lo dejaba abierto con el GPS apagado seguía
        // recibiendo carreras donde ya no estaba.
        val disponible = fase == Fase.DISPONIBLE || fase == Fase.RESUMEN
        // También con la marca puesta: si sigue disponible, la pausa no llegó.
        if (faltaConfirmada && disponible) return AccionPermisos.PAUSAR
        if (nadaFalta && pausadoPorNosotros) {
            return when {
                fase == Fase.PAUSA -> AccionPermisos.REANUDAR
                // Si la última pausa no tuvo respuesta, pudo haber llegado:
                // se manda reanudar, que el servidor acepta aunque ya esté disponible.
                disponible -> if (pausaSinConfirmar) AccionPermisos.REANUDAR else AccionPermisos.OLVIDAR
                else -> AccionPermisos.NADA
            }
        }
        return AccionPermisos.NADA
    }

    /** Lo que se le dice al conductor cuando se apaga algo con el turno abierto. */
    fun titulo(requisito: Requisito): String = when (requisito.nombre) {
        "GPS encendido" -> "Se apagó el GPS"
        "Ubicación" -> "Se quitó el permiso de ubicación"
        "Ubicación todo el tiempo" -> "Falta la ubicación «todo el tiempo»"
        "Notificaciones" -> "Se apagaron las notificaciones"
        else -> "Falta activar: ${requisito.nombre.lowercase()}"
    }
}

/**
 * Los requisitos del teléfono, siempre al día: al volver a la app (de
 * Ajustes, por ejemplo) y cada segundo y medio mientras está en pantalla,
 * porque apagar el GPS desde la cortina de arriba no saca a la app de
 * pantalla.
 */
@Composable
fun rememberRequisitos(): Pair<State<List<Requisito>>, () -> Unit> {
    val estado = remember { mutableStateOf(runCatching { plataforma.requisitos() }.getOrDefault(emptyList())) }
    val revisar = remember { { estado.value = runCatching { plataforma.requisitos() }.getOrDefault(estado.value) } }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        Permisos.appEnPantalla = true
        revisar()
    }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { Permisos.appEnPantalla = false }
    LaunchedEffect(Unit) {
        while (true) {
            delay(1_500)
            revisar()
        }
    }
    return estado to revisar
}

private enum class Momento { PRIMERA_VEZ, AL_VOLVER, EN_TURNO }

/** La pantalla que tapa todo mientras falte algo. */
@Composable
fun PantallaPermisos(requisitos: List<Requisito>, fase: Fase, alPedirPermisos: () -> Unit) {
    val pendientes = requisitos.filterNot { it.listo }
    val listos = requisitos.size - pendientes.size
    val actual = pendientes.firstOrNull() ?: return
    val momento = when {
        fase == Fase.DISPONIBLE || fase == Fase.PAUSA -> Momento.EN_TURNO
        Prefs.permisosCompletos -> Momento.AL_VOLVER
        else -> Momento.PRIMERA_VEZ
    }
    val (fondo, letra) = when (momento) {
        Momento.PRIMERA_VEZ -> Marca.marca to Marca.sobreMarca
        Momento.AL_VOLVER -> Tono.ALERTA.fondo to Marca.tinta
        Momento.EN_TURNO -> Tono.CRITICO.fondo to Marca.tinta
    }
    val falta = if (pendientes.size == 1) "1 permiso" else "${pendientes.size} permisos"

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).navigationBarsPadding()) {
        Column(
            Modifier.fillMaxWidth().background(fondo).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (momento == Momento.EN_TURNO) {
                Text(if (fase == Fase.PAUSA) "En turno · en pausa" else "En turno", color = Marca.rojo, fontSize = 14.sp, fontWeight = FontWeight.Bold)
            }
            Text(
                when (momento) {
                    Momento.PRIMERA_VEZ -> "Antes de empezar"
                    Momento.AL_VOLVER -> "Falta activar $falta"
                    Momento.EN_TURNO -> Permisos.titulo(actual)
                },
                color = letra, fontSize = 28.sp, fontWeight = FontWeight.Bold, lineHeight = 32.sp,
            )
            Text(
                when (momento) {
                    Momento.PRIMERA_VEZ -> "Activa estos permisos para poder trabajar. Sin ellos no te llegan carreras."
                    Momento.AL_VOLVER -> "Desde la última vez se desactivó algo. Actívalo para seguir trabajando."
                    Momento.EN_TURNO -> when {
                        fase == Fase.PAUSA && !Permisos.pausadoPorPermisos -> "Actívalo para seguir trabajando. Tu turno sigue abierto y en la pausa que tomaste."
                        actual.enTurno -> "Mientras falte, no te llegan carreras. Tu turno sigue abierto y vuelves a estar disponible apenas lo arregles."
                        else -> "Actívalo para no perder carreras. Tu turno sigue abierto."
                    }
                },
                color = letra.copy(alpha = 0.85f), fontSize = 16.sp, lineHeight = 21.sp,
            )
        }

        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            // El avance.
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Box(Modifier.fillMaxWidth().height(8.dp).clip(RoundedCornerShape(50)).background(Color(0xFFE6E4DC))) {
                    if (listos > 0) {
                        Box(
                            Modifier
                                .fillMaxWidth(listos.toFloat() / requisitos.size)
                                .fillMaxHeight()
                                .background(Marca.disponible, RoundedCornerShape(50)),
                        )
                    }
                }
                Text("$listos de ${requisitos.size} listos", color = Marca.apagado, fontSize = 14.sp)
            }

            // El paso de ahora, con su botón grande.
            Column(
                Modifier
                    .fillMaxWidth()
                    .background(Tono.INFO.fondo, RoundedCornerShape(14.dp))
                    .border(1.dp, Tono.INFO.borde, RoundedCornerShape(14.dp))
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(actual.nombre, color = Marca.marca, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                actual.detalle?.let { Text(it, color = Marca.tinta, fontSize = 16.sp, lineHeight = 21.sp) }
                Spacer(Modifier.height(2.dp))
                Button(
                    onClick = actual.arreglar ?: alPedirPermisos,
                    modifier = Modifier.fillMaxWidth().height(56.dp),
                    shape = RoundedCornerShape(12.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = Marca.tinta, contentColor = Marca.sobreTinta),
                ) {
                    Text(actual.accion, fontSize = 18.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
                }
            }

            // Todos, para que vea cuánto le falta.
            Column(Modifier.fillMaxWidth().background(Marca.superficie, RoundedCornerShape(14.dp)).padding(horizontal = 14.dp, vertical = 6.dp)) {
                requisitos.forEachIndexed { indice, requisito ->
                    if (indice > 0) Spacer(Modifier.fillMaxWidth().height(1.dp).background(Color(0xFFEDEBE4)))
                    Row(Modifier.fillMaxWidth().padding(vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (requisito.listo) {
                            Distintivo(Tono.EXITO, tamano = 22)
                        } else {
                            Box(Modifier.size(22.dp).border(2.dp, if (requisito === actual) Marca.marca else Color(0xFFC9C6BD), CircleShape))
                        }
                        Spacer(Modifier.width(12.dp))
                        Text(
                            requisito.nombre,
                            color = if (requisito.listo) Marca.apagado else Marca.tinta,
                            fontSize = 16.sp,
                            fontWeight = if (requisito === actual) FontWeight.Bold else FontWeight.Normal,
                        )
                    }
                }
            }

            // No es un botón: se habilita solo cuando ya no hay nada que hacer,
            // y entonces esta pantalla se va sola.
            Text(
                if (pendientes.size == 1) "Falta 1 para seguir" else "Faltan ${pendientes.size} para seguir",
                color = Marca.apagado, fontSize = 15.sp, fontWeight = FontWeight.Bold,
                textAlign = TextAlign.Center, modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
            )

            // La salida (revisión del 01/12/2026): sin esto, quien no puede o no
            // quiere dar un permiso no podía ni cerrar el turno ni salir.
            SalidaDeLosPermisos(enTurno = momento == Momento.EN_TURNO)
        }
    }
}

@Composable
private fun SalidaDeLosPermisos(enTurno: Boolean) {
    val escena = rememberCoroutineScope()
    var error by remember { mutableStateOf<String?>(null) }
    var enviando by remember { mutableStateOf(false) }
    error?.let { Text(it, color = Marca.rojo, fontSize = 14.sp) }
    TextButton(
        onClick = {
            enviando = true
            error = null
            escena.launch {
                error = if (enTurno) {
                    Sesion.cerrarTurno().also { if (it == null) plataforma.detenerTurno() }
                } else {
                    Sesion.salir()
                }
                enviando = false
            }
        },
        enabled = !enviando,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            if (enTurno) "Cerrar turno" else "Cambiar de conductor en este celular",
            color = if (enTurno) Marca.rojo else Marca.apagado,
            fontSize = 16.sp,
            fontWeight = if (enTurno) FontWeight.Bold else FontWeight.Normal,
        )
    }
}
