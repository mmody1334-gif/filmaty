package app.filmaty.nativeapp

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

    suspend fun tmdb(path: String, append: String? = null, extra: String = ""): JSONObject? =
        withContext(Dispatchers.IO) {
            try {
                var u = "$BASE/api/tmdb?path=${enc(path)}&lang=ar"
                if (append != null) u += "&append=${enc(append)}"
                val c = URL(u).openConnection() as HttpURLConnection
                c.connectTimeout = 15000
                c.readTimeout = 25000
                if (c.responseCode != 200) null else JSONObject(c.inputStream.bufferedReader().readText())
            } catch (e: Exception) {
                null
            }
        }

    fun parseItems(arr: JSONArray?, defType: String): List<Item> {
        if (arr == null) return emptyList()
        val out = ArrayList<Item>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val type = o.optString("media_type", defType).ifEmpty { defType }
            if (type != "movie" && type != "tv") continue
            val title = o.optString("title", "").ifEmpty { o.optString("name", "") }
            if (title.isEmpty()) continue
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

    suspend fun row(path: String, defType: String): List<Item> =
        parseItems(tmdb(path)?.optJSONArray("results"), defType)

    suspend fun detail(type: String, id: Int): Detail? {
        val o = tmdb("/$type/$id", append = "credits,similar") ?: return null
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

    suspend fun episodeCount(id: Int, season: Int): Int =
        tmdb("/tv/$id/season/$season")?.optJSONArray("episodes")?.length() ?: 1
}

// Embed servers, verified live 2026-11-28 in Chrome.
// ads = false: plays inside a sandboxed iframe (no popups, no redirects).
// ads = true: refuses the sandbox, so it runs without one; the player then
// blocks popups, page hijacks and known ad hosts itself.
data class EmbedServer(val name: String, val url: String, val ads: Boolean)

fun embedServers(type: String, id: Int, s: Int, e: Int): List<EmbedServer> {
    val tv = type == "tv"
    val free = listOf(
        "vidzee" to if (tv) "https://player.vidzee.wtf/embed/tv/$id/$s/$e" else "https://player.vidzee.wtf/embed/movie/$id",
        "vidsrc-pk" to if (tv) "https://embed.vidsrc.pk/tv/$id/$s-$e" else "https://embed.vidsrc.pk/movie/$id",
        "vidsrc-pm" to if (tv) "https://vidsrc.pm/embed/tv/$id/$s/$e" else "https://vidsrc.pm/embed/movie/$id",
        // Matches by title: a remake can pick the wrong year, so it goes last.
        "moviesapi" to if (tv) "https://moviesapi.to/tv/$id-$s-$e" else "https://moviesapi.to/movie/$id",
    ).map { EmbedServer(it.first, it.second, false) }
    val ads = listOf(
        if (tv) "https://vidnest.fun/tv/$id/$s/$e" else "https://vidnest.fun/movie/$id",
        if (tv) "https://vidsrc.to/embed/tv/$id/$s/$e" else "https://vidsrc.to/embed/movie/$id",
        if (tv) "https://vidrock.net/tv/$id/$s/$e" else "https://vidrock.net/movie/$id",
        if (tv) "https://vidsrc.me/embed/tv?tmdb=$id&season=$s&episode=$e" else "https://vidsrc.me/embed/movie?tmdb=$id",
        if (tv) "https://embedwave.cc/embed/tv/$id/$s/$e" else "https://embedwave.cc/embed/movie/$id",
        if (tv) "https://www.2embed.cc/embedtv/$id&s=$s&e=$e" else "https://www.2embed.cc/embed/$id",
    ).mapIndexed { i, u -> EmbedServer("Server ${i + 1} (ads)", u, true) }
    return free + ads
}

val AD_HOSTS = setOf(
    "doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google.com",
    "google-analytics.com", "googletagmanager.com", "popads.net", "popcash.net",
    "propellerads.com", "propellerclick.com", "adsterra.com", "adsterratools.com",
    "exoclick.com", "exosrv.com", "juicyads.com", "trafficjunky.net", "hilltopads.net",
    "a-ads.com", "adcash.com", "admaven.com", "ad-maven.com", "clickadu.com", "onclickads.net",
    "onclkds.com", "richpush.co", "pushame.com", "mgid.com", "outbrain.com", "taboola.com",
    "revcontent.com", "zeropark.com", "monetag.com", "ophoacit.com", "acscdn.com",
    "highperformanceformat.com", "profitableratecpm.com", "effectivegatecpm.com",
    "realsrv.com", "tsyndicate.com", "dtscout.com", "histats.com", "yandex.ru",
    "adskeeper.co.uk", "bidvertiser.com", "popmyads.com", "whos.amung.us",
    "cloudfront-ads.net", "ads.mobidea.com", "tagivi.com",
)

fun isAdHost(host: String?): Boolean {
    val h = host?.lowercase() ?: return false
    return AD_HOSTS.any { h == it || h.endsWith(".$it") }
}
