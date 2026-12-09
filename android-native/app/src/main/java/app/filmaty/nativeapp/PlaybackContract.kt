package app.filmaty.nativeapp

import org.json.JSONObject
import java.net.URI

/** The resolve service is the only source of playable media. A title id without
 * its media type and, for TV, season/episode is not a playback identity. */
internal data class MediaKey(val type: String, val id: Int, val season: Int?, val episode: Int?) {
    init {
        require(id > 0 && ((type == "movie" && season == null && episode == null) ||
            (type == "tv" && season != null && season > 0 && episode != null && episode > 0)))
    }
    fun query(): String = "type=$type&id=$id" + if (type == "tv") "&s=$season&e=$episode" else ""
    fun matches(o: JSONObject): Boolean =
        o.optString("type") == type && o.optInt("id", -1) == id &&
            if (type == "tv") o.optInt("s", -1) == season && o.optInt("e", -1) == episode
            else o.has("s") && o.isNull("s") && o.has("e") && o.isNull("e")
}

internal data class PlaySource(val name: String, val quality: String, val stream: String)
internal sealed class Resolution {
    data class Ready(val sources: List<PlaySource>) : Resolution()
    object Missing : Resolution()
    object Busy : Resolution()
    object Offline : Resolution()
}

/** Accept only the signed Worker stream, never a raw provider URL, download,
 * web page, iframe, or a fallback synthesized from a title. */
internal fun decodeResolution(key: MediaKey, status: Int, json: JSONObject?, base: String): Resolution {
    if (status == 429) return Resolution.Busy
    if (json == null || json.optInt("resolveVersion") != 2 ||
        json.optJSONObject("media")?.let(key::matches) != true) return Resolution.Offline
    if (status == 404 && !json.optBoolean("ok") && json.optString("error") == "not_found") return Resolution.Missing
    if (status != 200 || !json.optBoolean("ok")) return Resolution.Offline
    val servers = json.optJSONArray("servers") ?: return Resolution.Offline
    val origin = URI(base)
    val sources = mutableListOf<PlaySource>()
    val seen = HashSet<String>()
    for (i in 0 until servers.length()) {
        val s = servers.optJSONObject(i) ?: continue
        if (s.optBoolean("embed") || s.optBoolean("ads")) continue
        val q = s.optJSONArray("qualities") ?: continue
        val name = s.optString("name").ifBlank { "مصدر" }
        for (j in 0 until q.length()) {
            val v = q.optJSONObject(j) ?: continue
            val link = v.optString("stream")
            val uri = runCatching { URI(link) }.getOrNull() ?: continue
            if (uri.scheme != "https" || uri.rawAuthority != origin.rawAuthority ||
                uri.rawPath != "/stream" || uri.rawUserInfo != null || uri.rawFragment != null ||
                uri.rawQuery?.matches(Regex("t=[A-Za-z0-9%_.~-]+")) != true || !seen.add(link)) continue
            sources += PlaySource(name, v.optString("quality").ifBlank { "تلقائي" }, link)
        }
    }
    return if (sources.isEmpty()) Resolution.Missing else Resolution.Ready(sources)
}

/** A seek or a single prepared frame isn't evidence that video played. */
internal class WatchSampler {
    var advanced = false
        private set
    private var previous: Int? = null
    private var saved: Int? = null
    fun tick(positionMs: Int, isPlaying: Boolean): Int? {
        val prior = previous
        previous = positionMs.takeIf { isPlaying && positionMs >= 0 }
        if (!isPlaying || prior == null || positionMs <= prior || positionMs - prior > 5000) return null
        val seconds = positionMs / 1000
        if (seconds <= 0) return null
        advanced = true
        if (saved?.let { kotlin.math.abs(seconds - it) < 15 } == true) return null
        saved = seconds
        return seconds
    }
}
