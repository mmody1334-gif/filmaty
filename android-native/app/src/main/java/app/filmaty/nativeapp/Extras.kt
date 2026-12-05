package app.filmaty.nativeapp

import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone

const val APK_URL = "https://github.com/mmody1334-gif/filmaty/releases/download/native-latest/filmaty-native.apk"
const val RELEASE_API = "https://api.github.com/repos/mmody1334-gif/filmaty/releases/tags/native-latest"

fun toast(ctx: Context, msg: String) {
    Toast.makeText(ctx, msg, Toast.LENGTH_LONG).show()
}

// ---------- in-app update prompt ----------

class UpdateInfo(val code: Int, val notes: List<String>)

object Updater {
    fun localCode(ctx: Context): Int = try {
        @Suppress("DEPRECATION")
        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionCode
    } catch (e: Exception) {
        Int.MAX_VALUE
    }

    // The release notes of native-latest: first line "... n1.N", then the changelog lines.
    suspend fun check(): UpdateInfo? = withContext(Dispatchers.IO) {
        try {
            val c = URL(RELEASE_API).openConnection() as HttpURLConnection
            c.connectTimeout = 6000
            c.readTimeout = 6000
            c.setRequestProperty("Accept", "application/vnd.github+json")
            c.setRequestProperty("User-Agent", "FilmatyNative")
            if (c.responseCode != 200) return@withContext null
            val body = JSONObject(c.inputStream.bufferedReader().readText()).optString("body", "")
            val m = Regex("n1\\.(\\d+)").find(body) ?: return@withContext null
            val notes = body.lines().drop(1).map { it.trim() }.filter { it.isNotEmpty() }
            UpdateInfo(m.groupValues[1].toInt(), notes)
        } catch (e: Exception) {
            null
        }
    }

    fun download(ctx: Context) {
        try {
            val r = DownloadManager.Request(Uri.parse(APK_URL))
                .setTitle("فيلماتي Native")
                .setMimeType("application/vnd.android.package-archive")
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "filmaty-native.apk")
            (ctx.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(r)
            toast(ctx, "بدأ التحميل. لما يخلص افتح الإشعار وثبّت النسخة الجديدة فوق القديمة.")
        } catch (e: Exception) {
            try {
                ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(APK_URL)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (e2: Exception) {
                toast(ctx, "تعذر بدء التحميل.")
            }
        }
    }
}

@Composable
fun UpdatePrompt() {
    val ctx = LocalContext.current
    var info by remember { mutableStateOf<UpdateInfo?>(null) }
    LaunchedEffect(Unit) {
        val u = Updater.check()
        if (u != null && u.code > Updater.localCode(ctx)) info = u
    }
    val u = info ?: return
    AlertDialog(
        onDismissRequest = { info = null },
        containerColor = Ink2,
        title = { Text("تحديث جديد متاح", style = t(18, color = Saffron)) },
        text = {
            Column {
                Text("النسخة n1.${u.code}", style = t(14, color = Mute))
                Spacer(Modifier.height(8.dp))
                if (u.notes.isNotEmpty()) Text("اللي اتغير:", style = t(15))
                for (n in u.notes) Text("• " + n.removePrefix("-").trim(), style = t(14, FontWeight.Normal))
            }
        },
        confirmButton = {
            TextButton(onClick = { Updater.download(ctx); info = null }) { Text("تحديث الآن", style = t(15, color = Saffron)) }
        },
        dismissButton = {
            TextButton(onClick = { info = null }) { Text("لاحقاً", style = t(15, color = Mute)) }
        },
    )
}

// ---------- dead-server reports ----------

object ServerHealth {
    const val THRESHOLD = 3

    // Native servers are reported as "n:<name>" so they never mix with the site's own server names.
    private fun key(name: String) = "n:$name"

    suspend fun penalties(): Map<String, Int> = withContext(Dispatchers.IO) {
        try {
            val c = URL("$BASE/api/server-penalties").openConnection() as HttpURLConnection
            c.connectTimeout = 4000
            c.readTimeout = 4000
            if (c.responseCode != 200) return@withContext emptyMap<String, Int>()
            val p = JSONObject(c.inputStream.bufferedReader().readText()).optJSONObject("penalties")
                ?: return@withContext emptyMap<String, Int>()
            val out = HashMap<String, Int>()
            val ks = p.keys()
            while (ks.hasNext()) {
                val k = ks.next()
                out[k] = p.optInt(k, 0)
            }
            out
        } catch (e: Exception) {
            emptyMap<String, Int>()
        }
    }

    // Servers with enough recent reports go behind the working ones (order otherwise kept).
    fun rank(list: List<EmbedServer>, pen: Map<String, Int>): List<EmbedServer> {
        val good = list.filter { (pen[key(it.name)] ?: 0) < THRESHOLD }
        val bad = list.filter { (pen[key(it.name)] ?: 0) >= THRESHOLD }
        return good + bad
    }

    suspend fun report(name: String): Boolean = withContext(Dispatchers.IO) {
        try {
            val c = URL("$BASE/api/server-report").openConnection() as HttpURLConnection
            c.connectTimeout = 8000
            c.readTimeout = 8000
            c.requestMethod = "POST"
            c.doOutput = true
            c.setRequestProperty("Content-Type", "application/json")
            c.outputStream.use { it.write(JSONObject().put("name", key(name)).toString().toByteArray(Charsets.UTF_8)) }
            c.responseCode in 200..299
        } catch (e: Exception) {
            false
        }
    }
}

// ---------- new-episode alerts for series in "قائمتي" ----------

class EpAlert(val item: Item, val s: Int, val e: Int, val fresh: Boolean)

object EpisodeAlerts {
    private fun dayMs(d: String): Long = try {
        val f = SimpleDateFormat("yyyy-MM-dd", Locale.US)
        f.timeZone = TimeZone.getTimeZone("UTC")
        f.parse(d)?.time ?: 0L
    } catch (e: Exception) {
        0L
    }

    private suspend fun check(it: Item): EpAlert? {
        val o = Api.tmdb("/tv/${it.id}") ?: return null
        val now = System.currentTimeMillis()
        val last = o.optJSONObject("last_episode_to_air")
        if (last != null) {
            val ms = dayMs(last.optString("air_date", ""))
            val s = last.optInt("season_number", 1)
            val e = last.optInt("episode_number", 1)
            if (ms > 0 && now - ms >= -86_400_000L && now - ms <= 14 * 86_400_000L &&
                !Profile.watched.contains("tv:${it.id}:$s:$e")
            ) return EpAlert(it, s, e, true)
        }
        val next = o.optJSONObject("next_episode_to_air")
        if (next != null) {
            val ms = dayMs(next.optString("air_date", ""))
            if (ms > 0 && ms - now >= 0 && ms - now <= 3 * 86_400_000L) {
                return EpAlert(it, next.optInt("season_number", 1), next.optInt("episode_number", 1), false)
            }
        }
        return null
    }

    suspend fun load(): List<EpAlert> = coroutineScope {
        Profile.myList.filter { it.type == "tv" }.take(15).map { s -> async { check(s) } }.awaitAll().filterNotNull()
    }
}

@Composable
fun AlertsBanner(onOpen: (Item) -> Unit) {
    var alerts by remember { mutableStateOf(listOf<EpAlert>()) }
    LaunchedEffect(Profile.myList.size, Profile.watched.size) { alerts = EpisodeAlerts.load() }
    if (alerts.isEmpty()) return
    Column(Modifier.padding(bottom = 10.dp)) {
        Text("🔔 حلقات جديدة من قائمتك", style = t(17), modifier = Modifier.padding(horizontal = 18.dp, vertical = 6.dp))
        LazyRow(contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 18.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            items(alerts) { a ->
                Column(
                    Modifier.clip(RoundedCornerShape(16.dp)).background(Ink3).clickable { onOpen(a.item) }
                        .padding(horizontal = 16.dp, vertical = 10.dp)
                ) {
                    Text(a.item.title, style = t(14), maxLines = 1)
                    Text(
                        "م${a.s} ح${a.e} · " + if (a.fresh) "حلقة جديدة" else "تُعرض قريباً",
                        style = t(12, FontWeight.Normal, if (a.fresh) Saffron else Mute),
                    )
                }
            }
        }
    }
}
