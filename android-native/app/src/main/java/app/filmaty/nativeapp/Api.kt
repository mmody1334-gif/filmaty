package app.filmaty.nativeapp

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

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

data class ResolvedQuality(
    val quality: String,
    val stream: String,
    val direct: String? = null,
    val hls: Boolean = false,
)

data class PlayableServer(
    val name: String,
    val qualities: List<ResolvedQuality>,
    val embed: Boolean,
    val ads: Boolean = false,
)

data class SubTrack(
    val id: String,
    val langCode: String,
    val label: String,
    val proxyUrl: String,
)

data class MatchTeam(
    val name: String,
    val shortName: String,
    val logo: String,
    val score: String,
)

data class MatchItem(
    val id: String,
    val league: String,
    val leagueSlug: String,
    val startTime: String,
    val state: String,
    val detail: String,
    val clock: String,
    val home: MatchTeam,
    val away: MatchTeam,
)

data class LiveChannel(
    val id: String,
    val name: String,
    val group: String,
    val kind: String,
    val url: String,
    val logo: String,
)

data class PublicSettingsData(
    val minNativeVersionCode: Int = 0,
    val forceUpdateMessage: String = "",
    val latestChangelog: String = "",
)

data class AdminSettingsData(
    val xtreamHost: String = "",
    val xtreamUser: String = "",
    val hasXtreamPass: Boolean = false,
    val stremioAddons: String = "",
    val siteTitle: String = "فيلماتي",
    val announcementBanner: String = "",
    val disabledProviders: String = "",
    val enableMatches: Boolean = true,
    val enableLiveChannels: Boolean = true,
    val maintenanceMode: Boolean = false,
    val maintenanceMessage: String = "",
    val minNativeVersionCode: Int = 0,
    val forceUpdateMessage: String = "",
    val latestChangelog: String = "",
)

data class StremioTestItem(
    val base: String,
    val ok: Boolean,
    val name: String = "",
    val error: String = "",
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

    private fun todayDateStr(): String = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date())

    fun isReleased(date: String): Boolean {
        val d = date.trim()
        if (d.length >= 10) return d.take(10) <= todayDateStr()
        if (d.length >= 4) {
            val y = d.take(4).toIntOrNull() ?: return true
            val cy = todayDateStr().take(4).toIntOrNull() ?: 2026
            return y <= cy
        }
        return true
    }

    fun parseItems(arr: JSONArray?, defType: String, onlyReleased: Boolean = false): List<Item> {
        if (arr == null) return emptyList()
        val out = ArrayList<Item>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val type = o.optString("media_type", defType).ifEmpty { defType }
            if (type != "movie" && type != "tv") continue
            val title = o.optString("title", "").ifEmpty { o.optString("name", "") }
            if (title.isEmpty()) continue
            val date = o.optString("release_date", "").ifEmpty { o.optString("first_air_date", "") }
            if (onlyReleased && !isReleased(date)) continue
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
        parseItems(tmdb(path)?.optJSONArray("results"), defType, onlyReleased = true)

    suspend fun browse(
        type: String,
        lang: String? = null,
        sort: String = "popular",
        collection: String? = null,
        genre: String? = null,
        page: Int = 1,
    ): List<Item> {
        val qs = buildString {
            append("type=").append(enc(type)).append("&sort=").append(enc(sort)).append("&page=").append(page)
            if (!lang.isNullOrEmpty()) append("&lang=").append(enc(lang))
            if (!collection.isNullOrEmpty()) append("&collection=").append(enc(collection))
            if (!genre.isNullOrEmpty()) append("&genre=").append(enc(genre))
        }
        val o = requestJson("$BASE/api/browse?$qs", timeoutMs = 15000) ?: return emptyList()
        return parseItems(o.optJSONArray("results"), type, onlyReleased = true)
    }

    suspend fun top10Egypt(): List<Item> {
        val o = requestJson("$BASE/api/top10-egypt", timeoutMs = 15000) ?: return emptyList()
        val plats = o.optJSONObject("platforms") ?: return emptyList()
        val out = ArrayList<Item>()
        val seen = HashSet<String>()
        for (pKey in listOf("netflix", "shahid", "watchit", "yango")) {
            val items = parseItems(plats.optJSONArray(pKey), "movie", onlyReleased = true)
            for (it in items) {
                if (seen.add("${it.type}:${it.id}")) out.add(it)
            }
        }
        return out
    }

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

    private suspend fun requestJson(
        url: String,
        method: String = "GET",
        body: String? = null,
        bearer: String? = null,
        timeoutMs: Int = 18000,
    ): JSONObject? = withContext(Dispatchers.IO) {
        var c: HttpURLConnection? = null
        try {
            c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = 10000
            c.readTimeout = timeoutMs
            c.requestMethod = method
            if (!bearer.isNullOrBlank()) c.setRequestProperty("Authorization", "Bearer $bearer")
            if (body != null) {
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                c.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val stream = if (c.responseCode in 200..299) c.inputStream else c.errorStream
            val text = stream?.bufferedReader()?.readText() ?: return@withContext null
            JSONObject(text)
        } catch (e: Exception) {
            null
        } finally {
            c?.disconnect()
        }
    }

    suspend fun fetchText(url: String): String? = withContext(Dispatchers.IO) {
        var c: HttpURLConnection? = null
        try {
            c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = 10000
            c.readTimeout = 15000
            if (c.responseCode !in 200..299) return@withContext null
            c.inputStream.bufferedReader().readText()
        } catch (e: Exception) {
            null
        } finally {
            c?.disconnect()
        }
    }

    suspend fun resolve(type: String, id: Int, s: Int, e: Int): List<PlayableServer> {
        val qs = if (type == "tv") "type=tv&id=$id&s=$s&e=$e" else "type=movie&id=$id"
        val o = requestJson("$BASE/api/resolve?$qs", timeoutMs = 40000) ?: return emptyList()
        if (!o.optBoolean("ok", false)) return emptyList()
        val arr = o.optJSONArray("servers") ?: return emptyList()
        val out = ArrayList<PlayableServer>()
        for (i in 0 until arr.length()) {
            val srv = arr.optJSONObject(i) ?: continue
            if (srv.optBoolean("embed", false)) continue
            val name = srv.optString("name", "")
            if (name.equals("embedwave", ignoreCase = true)) continue
            val qArr = srv.optJSONArray("qualities") ?: continue
            val qsList = ArrayList<ResolvedQuality>()
            for (j in 0 until qArr.length()) {
                val q = qArr.optJSONObject(j) ?: continue
                val streamUrl = q.optString("stream", "")
                if (streamUrl.isEmpty()) continue
                val directUrl = q.optString("direct", "").takeIf { it.isNotEmpty() && it != "null" }
                qsList.add(
                    ResolvedQuality(
                        quality = q.optString("quality", "Auto"),
                        stream = streamUrl,
                        direct = directUrl,
                        hls = q.optBoolean("hls", false),
                    )
                )
            }
            if (qsList.isNotEmpty()) {
                out.add(PlayableServer(name = name.ifEmpty { "مباشر" }, qualities = qsList, embed = false))
            }
        }
        return out
    }

    suspend fun subtitles(type: String, id: Int, s: Int, e: Int): List<SubTrack> {
        val qs = if (type == "tv") "type=tv&id=$id&s=$s&e=$e" else "type=movie&id=$id"
        val o = requestJson("$BASE/api/subtitles?$qs") ?: return emptyList()
        val arr = o.optJSONArray("tracks") ?: return emptyList()
        val out = ArrayList<SubTrack>()
        for (i in 0 until arr.length()) {
            val tr = arr.optJSONObject(i) ?: continue
            val proxy = tr.optString("proxyUrl", "")
            if (proxy.isEmpty()) continue
            out.add(
                SubTrack(
                    id = tr.optString("id", i.toString()),
                    langCode = tr.optString("langCode", "ar"),
                    label = tr.optString("label", "ترجمة"),
                    proxyUrl = proxy,
                )
            )
        }
        return out
    }

    suspend fun matches(dateStr: String): List<MatchItem> {
        val o = requestJson("$BASE/api/matches?date=${enc(dateStr)}") ?: return emptyList()
        val arr = o.optJSONArray("matches") ?: return emptyList()
        val out = ArrayList<MatchItem>()
        for (i in 0 until arr.length()) {
            val m = arr.optJSONObject(i) ?: continue
            val h = m.optJSONObject("home") ?: continue
            val a = m.optJSONObject("away") ?: continue
            out.add(
                MatchItem(
                    id = m.optString("id", i.toString()),
                    league = m.optString("league", ""),
                    leagueSlug = m.optString("leagueSlug", ""),
                    startTime = m.optString("startTime", ""),
                    state = m.optString("state", "pre"),
                    detail = m.optString("detail", ""),
                    clock = m.optString("clock", ""),
                    home = MatchTeam(
                        name = h.optString("name", ""),
                        shortName = h.optString("shortName", ""),
                        logo = h.optString("logo", ""),
                        score = h.optString("score", "0"),
                    ),
                    away = MatchTeam(
                        name = a.optString("name", ""),
                        shortName = a.optString("shortName", ""),
                        logo = a.optString("logo", ""),
                        score = a.optString("score", "0"),
                    ),
                )
            )
        }
        return out
    }

    suspend fun liveChannels(): List<LiveChannel> {
        val o = requestJson("$BASE/api/live-channels", timeoutMs = 25000) ?: return emptyList()
        val arr = o.optJSONArray("channels") ?: return emptyList()
        val out = ArrayList<LiveChannel>(arr.length())
        for (i in 0 until arr.length()) {
            val c = arr.optJSONObject(i) ?: continue
            out.add(
                LiveChannel(
                    id = c.optString("id", i.toString()),
                    name = c.optString("name", ""),
                    group = c.optString("group", ""),
                    kind = c.optString("kind", "hls"),
                    url = c.optString("url", ""),
                    logo = c.optString("logo", ""),
                )
            )
        }
        return out
    }

    suspend fun livePlay(id: String, name: String): String? {
        val o = requestJson("$BASE/api/live-play?id=${enc(id)}&name=${enc(name)}") ?: return null
        if (!o.optBoolean("ok", false)) return null
        return o.optString("stream", "").takeIf { it.isNotEmpty() }
    }

    suspend fun adminLogin(user: String, pass: String): Pair<String?, String?> {
        val body = JSONObject().put("username", user.trim()).put("password", pass).toString()
        val o = requestJson("$BASE/api/admin/login", method = "POST", body = body)
            ?: return null to "تعذر الاتصال بالسيرفر"
        val tok = o.optString("token", "").takeIf { it.isNotEmpty() }
        if (tok == null) {
            val err = when (o.optString("error", "")) {
                "admin_not_configured" -> "كلمة سر الأدمن غير مضبوطة في Cloudflare"
                "rate_limited" -> "محاولات كثيرة، انتظر قليلاً"
                else -> "اسم الأدمن أو كلمة المرور غير صحيحة"
            }
            return null to err
        }
        return tok to null
    }

    suspend fun publicSettings(): PublicSettingsData? {
        val o = requestJson("$BASE/api/public-settings", timeoutMs = 8000) ?: return null
        if (!o.optBoolean("ok", false)) return null
        val s = o.optJSONObject("settings") ?: return null
        return PublicSettingsData(
            minNativeVersionCode = s.optInt("minNativeVersionCode", 0),
            forceUpdateMessage = s.optString("forceUpdateMessage", ""),
            latestChangelog = s.optString("latestChangelog", ""),
        )
    }

    suspend fun getAdminSettings(token: String): AdminSettingsData? {
        val o = requestJson("$BASE/api/admin/settings", bearer = token) ?: return null
        if (!o.optBoolean("ok", false)) return null
        val s = o.optJSONObject("settings") ?: return null
        return AdminSettingsData(
            xtreamHost = s.optString("xtreamHost", ""),
            xtreamUser = s.optString("xtreamUser", ""),
            hasXtreamPass = s.optBoolean("hasXtreamPass", false),
            stremioAddons = s.optString("stremioAddons", ""),
            siteTitle = s.optString("siteTitle", "فيلماتي"),
            announcementBanner = s.optString("announcementBanner", ""),
            disabledProviders = s.optString("disabledProviders", ""),
            enableMatches = s.optBoolean("enableMatches", true),
            enableLiveChannels = s.optBoolean("enableLiveChannels", true),
            maintenanceMode = s.optBoolean("maintenanceMode", false),
            maintenanceMessage = s.optString("maintenanceMessage", ""),
            minNativeVersionCode = s.optInt("minNativeVersionCode", 0),
            forceUpdateMessage = s.optString("forceUpdateMessage", ""),
            latestChangelog = s.optString("latestChangelog", ""),
        )
    }

    suspend fun saveAdminSettings(token: String, data: AdminSettingsData, newXtreamPass: String): Boolean {
        val b = JSONObject()
            .put("xtreamHost", data.xtreamHost.trim())
            .put("xtreamUser", data.xtreamUser.trim())
            .put("stremioAddons", data.stremioAddons.trim())
            .put("siteTitle", data.siteTitle.trim())
            .put("announcementBanner", data.announcementBanner.trim())
            .put("disabledProviders", data.disabledProviders.trim())
            .put("enableMatches", data.enableMatches)
            .put("enableLiveChannels", data.enableLiveChannels)
            .put("maintenanceMode", data.maintenanceMode)
            .put("maintenanceMessage", data.maintenanceMessage.trim())
            .put("minNativeVersionCode", data.minNativeVersionCode.coerceAtLeast(0))
            .put("forceUpdateMessage", data.forceUpdateMessage.trim())
            .put("latestChangelog", data.latestChangelog.trim())
        if (newXtreamPass.isNotBlank()) b.put("xtreamPass", newXtreamPass.trim())
        val o = requestJson("$BASE/api/admin/settings", method = "POST", body = b.toString(), bearer = token)
        return o?.optBoolean("ok", false) == true
    }

    suspend fun testStremio(token: String, raw: String): List<StremioTestItem> {
        val b = JSONObject().put("stremioAddons", raw.trim()).toString()
        val o = requestJson("$BASE/api/admin/test-stremio", method = "POST", body = b, bearer = token)
            ?: return emptyList()
        val arr = o.optJSONArray("results") ?: return emptyList()
        val out = ArrayList<StremioTestItem>()
        for (i in 0 until arr.length()) {
            val r = arr.optJSONObject(i) ?: continue
            out.add(
                StremioTestItem(
                    base = r.optString("base", ""),
                    ok = r.optBoolean("ok", false),
                    name = r.optString("name", ""),
                    error = r.optString("error", ""),
                )
            )
        }
        return out
    }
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
