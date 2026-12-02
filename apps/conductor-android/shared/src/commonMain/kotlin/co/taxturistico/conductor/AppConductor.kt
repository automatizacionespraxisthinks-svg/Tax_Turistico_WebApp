package co.taxturistico.conductor

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * La app entera, igual en Android y en iPhone.
 *
 * `ofertaIntegrada`: la oferta se pinta aquí mismo, encima de todo. En
 * Android no hace falta, porque la oferta tiene su propia pantalla que se
 * pone sobre el bloqueo (`OfertaActivity`); en iPhone no existe eso, y la
 * oferta se ve al abrir la app desde el aviso.
 */
@Composable
fun AppConductor(ofertaIntegrada: Boolean = false) {
    TemaTaxTuristico {
        Box(Modifier.fillMaxSize()) {
            Raiz()
            if (ofertaIntegrada) {
                val oferta by Ofertas.flujo.collectAsState()
                oferta?.let { actual ->
                    Box(Modifier.fillMaxSize().background(Marca.tinta).safeDrawingPadding()) {
                        PantallaOferta(
                            oferta = actual,
                            alAceptar = {
                                Ofertas.aceptar(actual.rideId) { error ->
                                    if (error != null) plataforma.mensajeBreve(error)
                                }
                            },
                            alRechazar = { Ofertas.rechazar(actual.rideId) },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun Raiz() {
    val escena = rememberCoroutineScope()
    val sesion by Sesion.flujo.collectAsState()
    val diag by Diagnostico.flujo.collectAsState()
    val versionNueva by Actualizacion.flujo.collectAsState()

    // Al volver a la app: el estado real de la API, y el turno alineado con
    // él. Si el turno está abierto pero el sistema lo mató, se vuelve a
    // iniciar desde aquí, que es primer plano.
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        Avisos.quitar()
        escena.launch {
            Sesion.refrescar()
            alinearTurno(Sesion.flujo.value.fase, Diagnostico.flujo.value.turnoDesde != null)
            Actualizacion.revisar()
        }
    }

    // Cada vez que cambia la fase con la app en pantalla. No depende del
    // callback de «Iniciar turno»: al abrirlo la fase cambia, esa pantalla
    // se desmonta y su corrutina se cancela antes de poder llamarlo. La
    // primera composición se salta: la fase guardada puede ser vieja y la
    // alinea ON_RESUME después de preguntar a la API.
    val primeraFase = remember { mutableStateOf(true) }
    LaunchedEffect(sesion.fase) {
        if (primeraFase.value) {
            primeraFase.value = false
        } else {
            alinearTurno(sesion.fase, Diagnostico.flujo.value.turnoDesde != null)
        }
    }

    // Permisos obligatorios (01/12/2026): ver `Permisos.kt`.
    val (requisitos, revisarRequisitos) = rememberRequisitos()
    val pedirPermisos = rememberPedirPermisos { revisarRequisitos() }
    val pendientes = requisitos.value.filterNot { it.listo }
    LaunchedEffect(pendientes.isEmpty()) {
        if (pendientes.isEmpty() && requisitos.value.isNotEmpty()) Prefs.permisosCompletos = true
    }
    // También desde aquí: quitar un permiso mata la app y el turno no vuelve
    // a arrancar sin él, así que el motor no está para pausar.
    LaunchedEffect(requisitos.value, sesion.fase) {
        Permisos.aplicarEnTurno(sesion.fase, pendientes.filter { it.enTurno })
    }
    val bloquea = pendientes.isNotEmpty() &&
        (sesion.fase == Fase.FUERA_DE_TURNO || sesion.fase == Fase.DISPONIBLE || sesion.fase == Fase.PAUSA)

    Column(Modifier.fillMaxSize().background(Marca.fondo)) {
        Cabecera(sesion, diag.turnoDesde != null)
        // Los letreros van también sobre la pantalla de permisos: una versión
        // obligatoria o un documento vencido no pueden quedar escondidos.
        Letreros(sesion, versionNueva)
        if (bloquea) {
            PantallaPermisos(requisitos.value, sesion.fase, alPedirPermisos = pedirPermisos)
            return@Column
        }
        // En carrera no se tapa la pantalla: el letrero pide arreglarlo.
        if (sesion.fase == Fase.CARRERA || sesion.fase == Fase.RESUMEN) {
            pendientes.firstOrNull { it.enTurno }?.let { falta ->
                Box(Modifier.padding(start = 12.dp, end = 12.dp, top = 12.dp)) {
                    Letrero(
                        Tono.CRITICO,
                        titulo = Permisos.titulo(falta),
                        texto = "La oficina no ve dónde estás. Arréglalo apenas puedas.",
                        accion = falta.accion,
                        alPulsar = falta.arreglar ?: pedirPermisos,
                    )
                }
            }
        }
        when (sesion.fase) {
            Fase.ACCESO -> PantallaAcceso(sesion)
            Fase.FUERA_DE_TURNO -> PantallaFueraDeTurno(sesion, alAbrir = {
                alinearTurno(Fase.DISPONIBLE, false)
            })
            Fase.DISPONIBLE, Fase.PAUSA -> PantallaEnTurno(sesion, alCerrar = {
                plataforma.detenerTurno()
            })
            Fase.CARRERA -> PantallaCarrera(sesion)
            Fase.RESUMEN -> PantallaResumen(sesion)
        }
    }
}

/** El turno corre en el teléfono si y solo si hay turno abierto en la oficina. */
private fun alinearTurno(fase: Fase, corriendo: Boolean) {
    val enTurno = fase == Fase.DISPONIBLE || fase == Fase.PAUSA || fase == Fase.CARRERA || fase == Fase.RESUMEN
    if (enTurno && !corriendo && plataforma.tienePermisoDeUbicacion()) plataforma.iniciarTurno()
    if (!enTurno && corriendo) plataforma.detenerTurno()
}

@Composable
private fun Cabecera(sesion: EstadoSesion, servicio: Boolean) {
    // En carrera, la franja de arriba lleva el color del estado (29/11/2026).
    val fondo = if (sesion.fase == Fase.CARRERA) colorDelEstado(sesion.estadoCarrera) else Marca.tinta
    Column(Modifier.background(fondo).statusBarsPadding()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column {
                Text("Tax Turístico · Conductor", color = Marca.sobreTinta, fontWeight = FontWeight.Bold, fontSize = 18.sp)
                if (sesion.fase != Fase.ACCESO && Prefs.conductor != null) {
                    Text(
                        listOfNotNull(Prefs.conductor, sesion.placa?.takeIf { servicio }).joinToString(" · "),
                        color = Marca.sobreTinta.copy(alpha = 0.7f), fontSize = 13.sp,
                    )
                }
            }
            if (servicio) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Spacer(
                        Modifier.size(8.dp).background(if (sesion.enLinea) Marca.vivoSobreTinta else Marca.rojoRelleno, CircleShape),
                    )
                    Spacer(Modifier.size(6.dp))
                    Text(if (sesion.enLinea) "En vivo" else "Sin señal", color = Marca.sobreTinta, fontSize = 13.sp)
                }
            }
        }
        // La franja de marca: azul 60 %, verde 20 %, rojo 20 %, como en el panel.
        Row(Modifier.fillMaxWidth().height(4.dp)) {
            Spacer(Modifier.weight(3f).height(4.dp).background(Marca.marca))
            Spacer(Modifier.weight(1f).height(4.dp).background(Marca.verdeRelleno))
            Spacer(Modifier.weight(1f).height(4.dp).background(Marca.rojoRelleno))
        }
    }
}

/**
 * Lo que el conductor tiene que saber antes que nada, entre la cabecera y la
 * pantalla: etapas sin enviar, lo que dijo la oficina, una versión nueva y
 * los documentos que se le vencen. Sin nada que decir, no ocupa sitio.
 *
 * En carrera solo queda lo que afecta a la carrera: con un cliente a bordo
 * no va a actualizar la app ni a renovar el SOAT.
 */
@Composable
private fun Letreros(sesion: EstadoSesion, versionNueva: VersionNueva?) {
    val enCarrera = sesion.fase == Fase.CARRERA
    val version = versionNueva?.takeIf { !enCarrera }
    val documentos = sesion.documentos.takeIf { !enCarrera && sesion.fase != Fase.ACCESO }.orEmpty()
    val conDocumentos = documentos.any { it.bloquea || !it.visto } || (sesion.excepciones.isNotEmpty() && !enCarrera && sesion.fase != Fase.ACCESO)
    if (sesion.encoladas == 0 && sesion.aviso == null && version == null && !conDocumentos) return

    // Con tope y desplazamiento propio: en un teléfono pequeño, tres letreros
    // no pueden dejar sin sitio el botón de iniciar turno.
    Column(
        Modifier
            .fillMaxWidth()
            .heightIn(max = 260.dp)
            .verticalScroll(rememberScrollState())
            .padding(start = 12.dp, end = 12.dp, top = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (sesion.encoladas > 0) {
            val una = sesion.encoladas == 1
            Letrero(
                Tono.ALERTA,
                titulo = if (una) "Una etapa sin enviar" else "${sesion.encoladas} etapas sin enviar",
                texto = "Queda${if (una) "" else "n"} guardada${if (una) "" else "s"} en el teléfono y se envía${if (una) "" else "n"} al volver la señal.",
            )
        }
        sesion.aviso?.let { aviso ->
            val suspendido = aviso.startsWith("Está suspendido") || aviso.startsWith("Quedó suspendido")
            Letrero(
                if (suspendido) Tono.CRITICO else Tono.INFO,
                titulo = if (suspendido) "Cuenta suspendida" else "Aviso",
                texto = aviso,
                accion = "Entendido",
                alPulsar = { Sesion.avisar(null) },
            )
        }
        version?.let {
            Letrero(
                if (it.obligatoria) Tono.CRITICO else Tono.EXITO,
                titulo = if (it.obligatoria) "Actualiza la app para abrir turno" else "Hay una versión nueva",
                texto = listOfNotNull(
                    it.nombre?.let { nombre -> "Versión $nombre." },
                    if (it.obligatoria) "La que tienes ya no funciona con la oficina." else "Instálala cuando estés sin carrera.",
                ).joinToString(" "),
                accion = "Actualizar",
                alPulsar = { plataforma.abrirEnlace(it.enlace) },
            )
        }
        LetreroDeDocumentos(documentos, sesion.excepciones.takeIf { !enCarrera }.orEmpty()) { aviso ->
            Sesion.avisoLeido(aviso.id)
        }
    }
}

/* ------------------------------------------------------------------ oferta */

/** La oferta a pantalla completa, como una llamada entrante. */
@Composable
fun PantallaOferta(oferta: OfertaDeCarrera, alAceptar: () -> Unit, alRechazar: () -> Unit) {
    val restante = remember { mutableLongStateOf(0L) }
    val aceptando by Ofertas.aceptando.collectAsState()
    val ocupada = aceptando == oferta.rideId
    LaunchedEffect(oferta.rideId) {
        while (true) {
            restante.longValue = ((oferta.venceEn - ahoraMs()) / 1000).coerceAtLeast(0)
            delay(250)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Marca.tinta)
            .padding(24.dp),
        verticalArrangement = Arrangement.SpaceBetween,
    ) {
        Column {
            Text(
                "Nueva carrera",
                color = Color.White, fontSize = 20.sp, fontWeight = FontWeight.Bold,
                modifier = Modifier.background(Marca.buscando, RoundedCornerShape(50)).padding(horizontal = 14.dp, vertical = 6.dp),
            )
            Spacer(Modifier.height(6.dp))
            Text(
                "${oferta.etaMin} min · ${unDecimal(oferta.distanciaKm)} km",
                color = Marca.sobreTinta, fontSize = 40.sp, fontWeight = FontWeight.Bold,
            )
            Spacer(Modifier.height(20.dp))
            Text(oferta.recogida, color = Marca.sobreTinta, fontSize = 30.sp, fontWeight = FontWeight.Bold, lineHeight = 34.sp)
            oferta.referencia?.let {
                Spacer(Modifier.height(8.dp))
                Text(it, color = Marca.sobreTinta.copy(alpha = 0.8f), fontSize = 20.sp)
            }
            Spacer(Modifier.height(16.dp))
            Text(
                buildString {
                    append("${oferta.pasajeros} pasajero${if (oferta.pasajeros == 1) "" else "s"}")
                    if (oferta.pagoElectronico) append(" · ${textoDelPago(true, oferta.medioPago)}")
                    textoDelServicio(oferta.servicio)?.let { append(" · $it") }
                    append(" · ${oferta.codigo}")
                },
                color = Marca.sobreTinta.copy(alpha = 0.75f), fontSize = 16.sp,
            )
        }

        Column {
            Text(
                "Vence en ${restante.longValue} s",
                color = Marca.marcaSobreTinta, fontSize = 20.sp, fontWeight = FontWeight.Bold,
            )
            Spacer(Modifier.height(16.dp))
            Button(
                onClick = alAceptar,
                enabled = !ocupada,
                modifier = Modifier.fillMaxWidth().height(96.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = Marca.buscando, contentColor = Color.White,
                    disabledContainerColor = Marca.buscando.copy(alpha = 0.6f), disabledContentColor = Color.White,
                ),
            ) { Text(if (ocupada) "Aceptando…" else "ACEPTAR", fontSize = 30.sp, fontWeight = FontWeight.Bold) }
            Spacer(Modifier.height(4.dp))
            // Rechazar va pequeño: el botón grande es para aceptar.
            TextButton(
                onClick = alRechazar,
                enabled = !ocupada,
                modifier = Modifier.fillMaxWidth().height(48.dp),
            ) { Text("Rechazar", color = Marca.sobreTinta.copy(alpha = 0.75f), fontSize = 16.sp) }
        }
    }
}
