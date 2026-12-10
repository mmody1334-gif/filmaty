package app.filmaty.nativeapp

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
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

// ---------- in-app update prompt + auto-install + forced update + first-open changelog ----------

class UpdateInfo(
    val code: Int,
    val notes: List<String>,
    val forced: Boolean = false,
    val forceMessage: String = "",
)

object Updater {
    fun localCode(ctx: Context): Int = try {
        @Suppress("DEPRECATION")
        ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionCode
    } catch (e: Exception) {
        Int.MAX_VALUE
    }

    fun readBundledChangelog(ctx: Context): List<String> = try {
        ctx.assets.open("changelog.txt").bufferedReader().readLines()
            .map { it.trim() }
            .filter { it.isNotEmpty() }
    } catch (e: Exception) {
        emptyList()
    }

    private fun parseNotes(raw: String): List<String> =
        raw.lines().map { it.trim() }.filter { it.isNotEmpty() }

    private suspend fun fetchGitHubRelease(): Triple<Int, List<String>, Boolean>? = withContext(Dispatchers.IO) {
        var c: HttpURLConnection? = null
        try {
            c = URL(RELEASE_API).openConnection() as HttpURLConnection
            c.connectTimeout = 7000
            c.readTimeout = 7000
            c.setRequestProperty("Accept", "application/vnd.github+json")
            c.setRequestProperty("User-Agent", "FilmatyNative")
            if (c.responseCode != 200) return@withContext null
            val body = JSONObject(c.inputStream.bufferedReader().readText()).optString("body", "")
            val m = Regex("n1\\.(\\d+)").find(body) ?: return@withContext null
            val code = m.groupValues[1].toInt()
            val forcedTag = Regex("\\[(?:FORCE|إجباري)\\]", RegexOption.IGNORE_CASE).containsMatchIn(body)
            val lines = body.lines().drop(1)
                .map { it.replace(Regex("\\[(?:FORCE|إجباري)\\]", RegexOption.IGNORE_CASE), "").trim() }
                .filter { it.isNotEmpty() }
            Triple(code, lines, forcedTag)
        } catch (e: Exception) {
            null
        } finally {
            c?.disconnect()
        }
    }

    /** Checks GitHub latest release + Worker public settings (minNativeVersionCode & changelog). */
    suspend fun check(ctx: Context): UpdateInfo? = coroutineScope {
        val local = localCode(ctx)
        val relTask = async { fetchGitHubRelease() }
        val pubTask = async { Api.publicSettings() }
        val rel = relTask.await()
        val pub = pubTask.await()

        val minRequired = pub?.minNativeVersionCode ?: 0
        val forceMsg = pub?.forceUpdateMessage?.trim() ?: ""
        val serverNotes = parseNotes(pub?.latestChangelog ?: "")
        val remoteCode = maxOf(rel?.first ?: 0, minRequired)
        val forced = (minRequired > 0 && local < minRequired) || (rel?.third == true && (rel.first > local))
        val notes = when {
            serverNotes.isNotEmpty() -> serverNotes
            rel != null && rel.second.isNotEmpty() -> rel.second
            else -> emptyList()
        }

        if (remoteCode > local || forced) {
            UpdateInfo(code = remoteCode, notes = notes, forced = forced, forceMessage = forceMsg)
        } else {
            null
        }
    }

    /** Downloads latest APK directly into app cache with live progress (0f..1f). */
    suspend fun downloadApk(ctx: Context, onProgress: (Float) -> Unit): File? = withContext(Dispatchers.IO) {
        val partFile = File(ctx.cacheDir, "filmaty-update.apk.part")
        val finalFile = File(ctx.cacheDir, "filmaty-update.apk")
        var currentUrl = APK_URL
        var conn: HttpURLConnection? = null
        try {
            withContext(Dispatchers.Main) { onProgress(0f) }
            for (hop in 0..5) {
                conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = false
                    connectTimeout = 15000
                    readTimeout = 45000
                    setRequestProperty("User-Agent", "FilmatyNative")
                }
                val code = conn!!.responseCode
                if (code in listOf(301, 302, 303, 307, 308)) {
                    val loc = conn!!.getHeaderField("Location")
                    conn!!.disconnect()
                    conn = null
                    if (loc.isNullOrBlank()) return@withContext null
                    currentUrl = URL(URL(currentUrl), loc).toString()
                    continue
                }
                if (code !in 200..299) return@withContext null
                val total = conn!!.contentLengthLong
                var downloaded = 0L
                var lastPct = -1
                conn!!.inputStream.use { input ->
                    FileOutputStream(partFile).use { output ->
                        val buf = ByteArray(16384)
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            output.write(buf, 0, n)
                            downloaded += n
                            if (total > 0L) {
                                val pct = ((downloaded * 100L) / total).toInt().coerceIn(0, 100)
                                if (pct != lastPct) {
                                    lastPct = pct
                                    val pFloat = pct / 100f
                                    withContext(Dispatchers.Main) { onProgress(pFloat) }
                                }
                            }
                        }
                    }
                }
                if (downloaded < 100_000L) return@withContext null
                if (finalFile.exists()) finalFile.delete()
                if (!partFile.renameTo(finalFile)) partFile.copyTo(finalFile, overwrite = true)
                withContext(Dispatchers.Main) { onProgress(1f) }
                return@withContext finalFile
            }
            null
        } catch (e: Exception) {
            null
        } finally {
            conn?.disconnect()
            if (partFile.exists()) partFile.delete()
        }
    }

    /** Triggers Android package installer directly via FileProvider (prompting Unknown Sources if needed). */
    fun installApk(ctx: Context, file: File): Boolean {
        if (!file.exists()) return false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !ctx.packageManager.canRequestPackageInstalls()) {
            toast(ctx, "اسمح بتثبيت التطبيقات من هذا المصدر ثم اضغط تثبيت")
            try {
                ctx.startActivity(
                    Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${ctx.packageName}"),
                    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            } catch (_: Exception) {
            }
            return false
        }
        return try {
            val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            ctx.startActivity(intent)
            true
        } catch (e: Exception) {
            toast(ctx, "تعذر فتح المثبت، جرب التحميل من المتصفح")
            try {
                ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(APK_URL)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (_: Exception) {
            }
            false
        }
    }
}

@Composable
fun UpdatePrompt() {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var info by remember { mutableStateOf<UpdateInfo?>(null) }
    var whatsNew by remember { mutableStateOf<List<String>?>(null) }
    var downloading by remember { mutableStateOf(false) }
    var progress by remember { mutableStateOf(0f) }
    var dlError by remember { mutableStateOf("") }
    var downloadedApk by remember { mutableStateOf<File?>(null) }

    val localVer = remember { Updater.localCode(ctx) }

    LaunchedEffect(Unit) {
        val u = Updater.check(ctx)
        if (u != null) {
            info = u
        } else if (localVer > Session.lastSeenVersionCode) {
            val pub = Api.publicSettings()
            val bundled = Updater.readBundledChangelog(ctx)
            val srv = pub?.latestChangelog?.lines()?.map { it.trim() }?.filter { it.isNotEmpty() } ?: emptyList()
            val list = bundled.ifEmpty { srv }
            if (list.isNotEmpty()) whatsNew = list else Session.markVersionSeen(localVer)
        }
    }

    val u = info
    if (u != null) {
        AlertDialog(
            onDismissRequest = { if (!u.forced && !downloading) info = null },
            properties = DialogProperties(
                dismissOnBackPress = !u.forced && !downloading,
                dismissOnClickOutside = !u.forced && !downloading,
            ),
            containerColor = Ink2,
            title = {
                Text(
                    if (u.forced) "⚠️ تحديث إجباري مطلوب" else "✨ تحديث جديد متاح",
                    style = t(18, color = if (u.forced) Color(0xFFFF7A7A) else Saffron),
                )
            },
            text = {
                Column(Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState())) {
                    Text("النسخة الجديدة: n1.${u.code} (نسختك الحالية: n1.$localVer)", style = t(13, color = Mute))
                    if (u.forceMessage.isNotEmpty()) {
                        Spacer(Modifier.height(6.dp))
                        Text(u.forceMessage, style = t(13, color = Saffron2))
                    }
                    if (u.notes.isNotEmpty()) {
                        Spacer(Modifier.height(8.dp))
                        Text("ما الجديد في هذا التحديث:", style = t(14, color = Color.White))
                        Spacer(Modifier.height(4.dp))
                        for (n in u.notes) {
                            Text("• " + n.removePrefix("-").removePrefix("•").trim(), style = t(13, FontWeight.Normal))
                        }
                    }
                    if (downloading) {
                        Spacer(Modifier.height(12.dp))
                        Text("⏳ جاري التحميل... ${(progress * 100).toInt()}%", style = t(13, color = Saffron2))
                        Spacer(Modifier.height(6.dp))
                        Box(Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)).background(Ink3)) {
                            Box(Modifier.fillMaxWidth(progress.coerceIn(0.02f, 1f)).fillMaxHeight().background(Saffron))
                        }
                    }
                    if (dlError.isNotEmpty()) {
                        Spacer(Modifier.height(8.dp))
                        Text(dlError, style = t(12, color = Color(0xFFFF8A7A)))
                    }
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        if (downloading) return@TextButton
                        val readyFile = downloadedApk
                        if (readyFile != null && readyFile.exists()) {
                            Updater.installApk(ctx, readyFile)
                            return@TextButton
                        }
                        dlError = ""
                        downloading = true
                        progress = 0f
                        scope.launch {
                            val file = Updater.downloadApk(ctx) { p -> progress = p }
                            downloading = false
                            if (file != null) {
                                downloadedApk = file
                                Updater.installApk(ctx, file)
                            } else {
                                dlError = "❌ تعذر تحميل التحديث، تأكد من الإنترنت وجرب مرة أخرى"
                            }
                        }
                    },
                ) {
                    val btnText = when {
                        downloading -> "جاري التحميل..."
                        downloadedApk?.exists() == true -> "📦 تثبيت التحديث الآن"
                        u.forced -> "⬇️ تحديث إجباري الآن"
                        else -> "⬇️ تحديث وتثبيت الآن"
                    }
                    Text(btnText, style = t(15, color = Saffron))
                }
            },
            dismissButton = if (u.forced || downloading) null else {
                { TextButton(onClick = { info = null }) { Text("لاحقاً", style = t(15, color = Mute)) } }
            },
        )
        return
    }

    val wn = whatsNew
    if (wn != null) {
        AlertDialog(
            onDismissRequest = {
                Session.markVersionSeen(localVer)
                whatsNew = null
            },
            containerColor = Ink2,
            title = { Text("🎉 تم التحديث إلى n1.$localVer", style = t(18, color = Saffron)) },
            text = {
                Column(Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState())) {
                    Text("ما الجديد في هذه النسخة:", style = t(14, color = Color.White))
                    Spacer(Modifier.height(6.dp))
                    for (n in wn) {
                        Text("• " + n.removePrefix("-").removePrefix("•").trim(), style = t(13, FontWeight.Normal))
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    Session.markVersionSeen(localVer)
                    whatsNew = null
                }) {
                    Text("ابدأ الاستخدام", style = t(15, color = Saffron))
                }
            },
        )
    }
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
