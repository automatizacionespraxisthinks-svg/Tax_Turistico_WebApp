package co.taxturistico.conductor

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

/** Los colores de packages/ui/src/styles/tokens.css. */
object Marca {
    val tinta = Color(0xFF1F1A17)
    val sobreTinta = Color(0xFFE9E4DF)
    /** El azul de marca. Encima va texto blanco (`sobreMarca`), no tinta. */
    val marca = Color(0xFF0070B2)
    val sobreMarca = Color.White
    /** El azul aclarado, para escribir sobre tinta: el de marca no se lee ahí. */
    val marcaSobreTinta = Color(0xFF4FA8EC)
    /** El verde de «En vivo» sobre tinta. */
    val vivoSobreTinta = Color(0xFF7CE0A4)
    val fondo = Color(0xFFE3EEF7)
    val superficie = Color.White
    val apagado = Color(0xFF4F5D6E)
    val verdeRelleno = Color(0xFF028E33)
    val rojo = Color(0xFFC21F18)
    val rojoRelleno = Color(0xFFDA251C)
    val naranja = Color(0xFFA35400)
    val dorado = Color(0xFFB38900)
    val doradoClaro = Color(0xFFFBF1D3)
    /** El recordatorio que ya está cerca: dorado más intenso, con texto en tinta. */
    val doradoFuerte = Color(0xFFF0D47E)

    /*
     * Un color, un significado (29/11/2026), los mismos del panel:
     * verde disponible, gris pausa, naranja buscando taxi, azul en camino,
     * morado en el lugar, azul petróleo en curso. El rojo, solo alertas.
     */
    val disponible = Color(0xFF028E33)
    val pausaClaro = Color(0xFFEEEFF0)
    val buscando = Color(0xFFA35400)
    val enCamino = Color(0xFF1F5FD1)
    val enElLugar = Color(0xFF7B2FB5)
    val enCurso = Color(0xFF0A6C8C)
}

@Composable
fun TemaTaxTuristico(contenido: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = lightColorScheme(
            primary = Marca.marca,
            onPrimary = Marca.sobreMarca,
            background = Marca.fondo,
            surface = Marca.superficie,
            onSurface = Marca.tinta,
            error = Marca.rojoRelleno,
        ),
        content = contenido,
    )
}
