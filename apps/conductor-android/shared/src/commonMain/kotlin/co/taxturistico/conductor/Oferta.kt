package co.taxturistico.conductor

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Lo que llega en `ride:offer` (OfferPush en realtime.gateway.ts). */
data class OfertaDeCarrera(
    val rideId: String,
    val codigo: String,
    val recogida: String,
    val referencia: String?,
    val pagoElectronico: Boolean,
    val pasajeros: Int,
    val medioPago: String? = null,
    val servicio: String? = null,
    val distanciaKm: Double,
    val etaMin: Int,
    val venceEn: Long,
    val prueba: Boolean = false,
    /** El id de la oferta y su firma: con ellos se le confirma a la oficina que llegó. */
    val offerId: String? = null,
    val firma: String? = null,
) {
    companion object {
        fun deJson(json: JsonObject) = OfertaDeCarrera(
            rideId = json.texto("rideId") ?: error("Oferta sin carrera"),
            codigo = json.texto("code").orEmpty(),
            recogida = json.texto("pickupText").orEmpty(),
            referencia = json.texto("pickupReference"),
            pagoElectronico = json.booleano("pagoElectronico"),
            medioPago = json.texto("medioPago"),
            servicio = json.texto("servicio"),
            pasajeros = json.entero("passengers") ?: 1,
            distanciaKm = json.doble("distanceKm") ?: 0.0,
            etaMin = json.entero("etaMinutes") ?: 0,
            venceEn = instanteMs(json.texto("expiresAt")) ?: (ahoraMs() + 45_000),
            offerId = json.texto("offerId"),
            firma = json.texto("firma"),
        )

        /** Una oferta inventada para probar la alerta sin la oficina. */
        fun deMentira() = OfertaDeCarrera(
            rideId = "prueba",
            codigo = "PRUEBA",
            recogida = "Parque principal de Paipa",
            referencia = "Prueba de la alerta: no es una carrera real",
            pagoElectronico = false,
            pasajeros = 1,
            distanciaKm = 1.2,
            etaMin = 4,
            venceEn = ahoraMs() + 30_000,
            prueba = true,
        )
    }
}

/**
 * La oferta en pantalla y lo que se hace con ella.
 *
 * Una oferta entra como una llamada: aviso del sistema encima del bloqueo y
 * alarma en bucle. Cómo se ve y cómo suena lo pone cada sistema
 * (`Plataforma.presentarOferta`, `sonarAlarma`); cuándo vence y qué se le
 * dice a la API es lo mismo en Android y en iPhone.
 */
object Ofertas {
    private val escena = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private val actual = MutableStateFlow<OfertaDeCarrera?>(null)
    val flujo: StateFlow<OfertaDeCarrera?> = actual

    private var vencimiento: Job? = null

    /** La carrera cuyo «aceptar» está en vuelo: los botones se apagan. */
    private val aceptandoFlujo = MutableStateFlow<String?>(null)
    val aceptando: StateFlow<String?> = aceptandoFlujo

    /**
     * Ofertas ya contestadas en esta sesión de la app. `refrescar` puede leer
     * `pendingOffer` antes de que la API procese el rechazo, y sin esto la
     * misma oferta volvía a la pantalla con la alarma sonando otra vez.
     */
    private val contestadas = ArrayDeque<String>()

    /** Las ofertas cuyo recibido ya se mandó: cada ronda la vuelve a traer. */
    private val confirmadas = ArrayDeque<String>()

    /**
     * Le confirma a la oficina que la oferta llegó a este teléfono
     * (`POST /v1/driver/push/recibido`, el mismo acuse de la PWA), 30/11/2026.
     *
     * Sin esto, en la ficha de la carrera el conductor salía en rojo, «Sin
     * avisos activos», aunque la alarma le hubiera sonado: la app recibe la
     * oferta por el socket y no tiene suscripción de avisos web, que es lo
     * único que el servidor sabía comprobar.
     */
    private fun confirmarRecibida(oferta: OfertaDeCarrera) {
        val offerId = oferta.offerId ?: return
        val firma = oferta.firma ?: return
        if (oferta.prueba || offerId in confirmadas) return
        confirmadas.addLast(offerId)
        while (confirmadas.size > 50) confirmadas.removeFirst()
        escena.launch {
            runCatching {
                Api.post(
                    "/v1/driver/push/recibido",
                    buildJsonObject {
                        put("offerId", offerId)
                        put("firma", firma)
                    },
                )
            }.onFailure {
                // No llegó: que se intente otra vez si la oferta vuelve a entrar.
                confirmadas.remove(offerId)
            }
        }
    }

    private fun marcarContestada(rideId: String) {
        if (rideId in contestadas) return
        contestadas.addLast(rideId)
        while (contestadas.size > 50) contestadas.removeFirst()
    }

    fun mostrar(oferta: OfertaDeCarrera) {
        if (oferta.rideId in contestadas) return
        confirmarRecibida(oferta)
        actual.value = oferta
        Diagnostico.evento("Oferta ${oferta.codigo}: ${oferta.recogida}")
        plataforma.sonarAlarma()
        plataforma.presentarOferta(oferta)

        vencimiento?.cancel()
        vencimiento = escena.launch {
            delay(maxOf(1_000, oferta.venceEn - ahoraMs()))
            retirar(oferta.rideId, "La oferta venció")
        }
    }

    /** Quita la oferta de la pantalla: la retiró la oficina, venció o ya se contestó. */
    fun retirar(rideId: String, motivo: String) {
        if (actual.value?.rideId != rideId) return
        actual.value = null
        plataforma.callarAlarma()
        plataforma.retirarOferta()
        Diagnostico.evento(motivo)
        // Al final: si quien llama es el propio vencimiento, cancelarlo antes
        // no cambia nada (lo de arriba no suspende), pero así se lee claro.
        vencimiento?.cancel()
        vencimiento = null
    }

    fun aceptar(rideId: String, alTerminar: (String?) -> Unit = {}) {
        val oferta = actual.value?.takeIf { it.rideId == rideId } ?: return alTerminar("La oferta ya no está")
        // Un segundo toque (o la pantalla recreada) mientras viaja el primero
        // no manda otro «aceptar»: el segundo respondía «no se pudo» aunque
        // el primero sí hubiera entrado.
        if (aceptandoFlujo.value == rideId) return
        plataforma.callarAlarma()
        if (oferta.prueba) {
            retirar(rideId, "Prueba aceptada (no se llamó a la API)")
            return alTerminar(null)
        }
        aceptandoFlujo.value = rideId
        escena.launch {
            try {
                Api.post("/v1/driver/rides/$rideId/accept", idempotencia = Api.nuevaClave())
                marcarContestada(rideId)
                retirar(rideId, "Aceptó la carrera ${oferta.codigo}")
                Sesion.refrescar()
                alTerminar(null)
            } catch (e: Exception) {
                retirar(rideId, "No se pudo aceptar: ${e.message}")
                // Si se agotó el tiempo pero llegó al servidor, el conductor
                // puede estar asignado: se pregunta a la API en vez de dejar
                // la pantalla en «Esperando carrera».
                runCatching { Sesion.refrescar() }
                val asignada = Sesion.flujo.value.carrera?.rideId == rideId
                alTerminar(if (asignada) null else e.message ?: "No se pudo aceptar")
            } finally {
                aceptandoFlujo.value = null
            }
        }
    }

    fun rechazar(rideId: String) {
        val oferta = actual.value?.takeIf { it.rideId == rideId } ?: return
        if (aceptandoFlujo.value == rideId) return
        marcarContestada(rideId)
        retirar(rideId, "Rechazó la oferta ${oferta.codigo}")
        if (oferta.prueba) return
        escena.launch { runCatching { Api.post("/v1/driver/rides/$rideId/reject") } }
    }

    /** Para el piloto: una oferta de mentira dentro de un rato, a tiempo de bloquear el teléfono. */
    fun probarEn(milisegundos: Long) {
        escena.launch {
            delay(milisegundos)
            mostrar(OfertaDeCarrera.deMentira())
        }
    }
}
