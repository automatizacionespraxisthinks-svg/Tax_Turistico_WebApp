package co.taxturistico.conductor

import co.taxturistico.conductor.Permisos.AccionPermisos
import kotlin.test.Test
import kotlin.test.assertEquals

/** Cuándo se pausa y se reanuda el turno por los permisos (01/12/2026). */
class PermisosTest {
    private fun d(fase: Fase, falta: Boolean, nadaFalta: Boolean, nuestra: Boolean, pidiendo: Boolean = false) =
        Permisos.decidir(fase, falta, nadaFalta, nuestra, pidiendo)

    @Test
    fun disponibleYFaltaDesdeHaceRatoSePausa() =
        assertEquals(AccionPermisos.PAUSAR, d(Fase.DISPONIBLE, falta = true, nadaFalta = false, nuestra = false))

    @Test
    fun siLaMarcaDiceQuePausamosPeroSigueDisponibleSeReintenta() =
        assertEquals(AccionPermisos.PAUSAR, d(Fase.DISPONIBLE, falta = true, nadaFalta = false, nuestra = true))

    @Test
    fun yaEnPausaNuestraYTodaviaFaltaNoSeHaceNada() =
        assertEquals(AccionPermisos.NADA, d(Fase.PAUSA, falta = true, nadaFalta = false, nuestra = true))

    @Test
    fun mientrasVaLaPausaNoSeHaceNadaMas() =
        assertEquals(AccionPermisos.NADA, d(Fase.PAUSA, falta = false, nadaFalta = true, nuestra = true, pidiendo = true))

    @Test
    fun faltaPeroAunNoSeConfirmaNoSePausa() =
        assertEquals(AccionPermisos.NADA, d(Fase.DISPONIBLE, falta = false, nadaFalta = false, nuestra = false))

    @Test
    fun arregladoYLaPausaFueNuestraSeReanuda() =
        assertEquals(AccionPermisos.REANUDAR, d(Fase.PAUSA, falta = false, nadaFalta = true, nuestra = true))

    @Test
    fun laPausaDelConductorSeRespeta() =
        assertEquals(AccionPermisos.NADA, d(Fase.PAUSA, falta = false, nadaFalta = true, nuestra = false))

    @Test
    fun siYaEstaDisponibleSoloSeOlvidaLaMarca() =
        assertEquals(AccionPermisos.OLVIDAR, d(Fase.DISPONIBLE, falta = false, nadaFalta = true, nuestra = true))

    @Test
    fun enCarreraNoSePausaNiSeReanuda() {
        assertEquals(AccionPermisos.NADA, d(Fase.CARRERA, falta = true, nadaFalta = false, nuestra = false))
        assertEquals(AccionPermisos.NADA, d(Fase.CARRERA, falta = false, nadaFalta = true, nuestra = true))
    }

    @Test
    fun yaEnPausaPorElConductorNoSeMarcaComoNuestra() =
        assertEquals(AccionPermisos.NADA, d(Fase.PAUSA, falta = true, nadaFalta = false, nuestra = false))

    @Test
    fun enElResumenDeLaCarreraTambienSePausa() =
        assertEquals(AccionPermisos.PAUSAR, d(Fase.RESUMEN, falta = true, nadaFalta = false, nuestra = false))

    @Test
    fun pausaSinRespuestaYYaArregladoSeMandaReanudar() =
        assertEquals(
            AccionPermisos.REANUDAR,
            Permisos.decidir(Fase.DISPONIBLE, false, true, true, false, pausaSinConfirmar = true),
        )

    @Test
    fun fueraDeTurnoSeOlvidaLaMarca() {
        assertEquals(AccionPermisos.OLVIDAR, d(Fase.FUERA_DE_TURNO, falta = true, nadaFalta = false, nuestra = true))
        assertEquals(AccionPermisos.NADA, d(Fase.ACCESO, falta = true, nadaFalta = false, nuestra = false))
    }
}
