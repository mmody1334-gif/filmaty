package app.filmaty.nativeapp

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

const val BASE = "https://filmaty.hudhaifa-bio.workers.dev"
const val IMG = "https://image.tmdb.org/t/p/"

data class Item(
    val id: Int,
    val type: String,
    val title: String,
    val overview: String,
    val poster: String?,
    val backdrop: String?,
    val year: String,
    val rating: Double,
    val resumeSeason: Int = 1,
    val resumeEpisode: Int = 1,
    val resumeSeconds: Int = 0,
)

data class Cast(val name: String, val role: String, val photo: String?)

data class Detail(
    val item: Item,
    val genres: List<String>,
    val runtime: Int,
    val seasons: Int,
    val cast: List<Cast>,
    val similar: List<Item>,
)

object Api {
    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8")

    internal data class Reply(val status: Int, val json: JSONObject?)

    internal suspend fun get(path: String, readMs: Int = 25000): Reply = withContext(Dispatchers.IO) {
        val c = URL(BASE + path).openConnection() as HttpURLConnection
        try {
            c.connectTimeout = 10000
            c.readTimeout = readMs
            val status = c.responseCode
            val stream = if (status in 200..299) c.inputStream else c.errorStream
            val payload = stream?.bufferedReader()?.use { it.readText() }
            Reply(status, payload?.let { runCatching { JSONObject(it) }.getOrNull() })
        } catch (e: CancellationException) { throw e }
        catch (_: java.io.IOException) { Reply(0, null) }
        finally { c.disconnect() }
    }

    suspend fun tmdb(path: String, append: String? = null): JSONObject? {
        val r = get("/api/tmdb?path=${enc(path)}&lang=ar" + (append?.let { "&append=${enc(it)}" } ?: ""))
        return r.json.takeIf { r.status == 200 }
    }

    internal suspend fun resolve(key: MediaKey): Resolution {
        val r = get("/api/resolve?${key.query()}", readMs = 45000)
        return decodeResolution(key, r.status, r.json, BASE)
    }

    fun parseItems(arr: JSONArray?, defType: String): List<Item> {
        if (arr == null) return emptyList()
        val out = ArrayList<Item>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val type = o.optString("media_type", defType).ifEmpty { defType }
            if (type != "movie" && type != "tv") continue
            val title = o.optString("title", "").ifEmpty { o.optString("name", "") }
            if (title.isEmpty() || o.optInt("id") <= 0) continue
            val date = o.optString("release_date", "").ifEmpty { o.optString("first_air_date", "") }
            out.add(
                Item(
                    id = o.optInt("id"),
                    type = type,
                    title = title,
                    overview = o.optString("overview", ""),
                    poster = o.optString("poster_path", "").takeIf { it.isNotEmpty() && it != "null" },
                    backdrop = o.optString("backdrop_path", "").takeIf { it.isNotEmpty() && it != "null" },
                    year = date.take(4),
                    rating = o.optDouble("vote_average", 0.0),
                )
            )
        }
        return out
    }

    data class SearchPage(val items: List<Item>, val unlinkedTitles: List<String>)

    fun parseSearch(status: Int, o: JSONObject?): SearchPage? {
        if (status != 200 || o == null || !o.optBoolean("ok")) return null
        val rows = o.optJSONArray("results") ?: return null
        val unlinked = (0 until rows.length()).mapNotNull { i ->
            val row = rows.optJSONObject(i) ?: return@mapNotNull null
            // Only the new catalog_only flag distinguishes actual provider entries
            // from old synthesized query echoes; neither has a playable identity.
            if (!row.optBoolean("catalog_only") || row.optInt("id", 0) > 0) return@mapNotNull null
            row.optString("title").ifBlank { row.optString("name") }.takeIf { it.isNotBlank() }
        }.distinct()
        return SearchPage(parseItems(rows, "movie"), unlinked)
    }

    suspend fun row(path: String, defType: String): List<Item> =
        parseItems(tmdb(path)?.optJSONArray("results"), defType)

    suspend fun detail(type: String, id: Int): Detail? {
        val o = tmdb("/$type/$id", append = "credits,similar") ?: return null
        if (o.optInt("id", -1) != id) return null
        val item = parseItems(JSONArray().put(o.put("media_type", type)), type).firstOrNull() ?: return null
        val gs = ArrayList<String>()
        o.optJSONArray("genres")?.let { for (i in 0 until it.length()) gs.add(it.getJSONObject(i).optString("name")) }
        val cast = ArrayList<Cast>()
        o.optJSONObject("credits")?.optJSONArray("cast")?.let {
            for (i in 0 until minOf(it.length(), 14)) {
                val c = it.getJSONObject(i)
                cast.add(
                    Cast(
                        c.optString("name"),
                        c.optString("character"),
                        c.optString("profile_path", "").takeIf { p -> p.isNotEmpty() && p != "null" },
                    )
                )
            }
        }
        val sim = parseItems(o.optJSONObject("similar")?.optJSONArray("results"), type)
        val rt = o.optInt("runtime", 0).let { if (it == 0) o.optJSONArray("episode_run_time")?.optInt(0, 0) ?: 0 else it }
        return Detail(item, gs, rt, o.optInt("number_of_seasons", 1), cast, sim)
    }

    suspend fun episodes(id: Int, season: Int): List<Int>? {
        val rows = tmdb("/tv/$id/season/$season")?.optJSONArray("episodes") ?: return null
        return (0 until rows.length()).mapNotNull { rows.optJSONObject(it)?.optInt("episode_number") }
            .filter { it > 0 }.distinct().sorted()
    }
}
