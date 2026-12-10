package app.filmaty.nativeapp

import android.app.Activity
import android.content.pm.ActivityInfo
import android.net.Uri
import android.view.ViewGroup
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import coil.compose.AsyncImage
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.TimeZone

// ---------------------------------------------------------------- Native ExoPlayer (Direct + HLS + Decoupled VTT Subtitles)

private data class VttCue(val startMs: Long, val endMs: Long, val text: String)

private val VTT_TIME_RE = Regex("""(\d{1,2}:)?(\d{1,2}):(\d{2})[.,](\d{1,3})""")

private fun parseVttTimestampMs(raw: String): Long? {
    val m = VTT_TIME_RE.find(raw.trim()) ?: return null
    val h = m.groupValues[1].trimEnd(':').toLongOrNull() ?: 0L
    val min = m.groupValues[2].toLongOrNull() ?: 0L
    val sec = m.groupValues[3].toLongOrNull() ?: 0L
    val msStr = m.groupValues[4].padEnd(3, '0').take(3)
    val ms = msStr.toLongOrNull() ?: 0L
    return ((h * 3600L) + (min * 60L) + sec) * 1000L + ms
}

private fun parseVttCues(vtt: String): List<VttCue> {
    if (vtt.isBlank()) return emptyList()
    val cleaned = vtt.replace("\r\n", "\n").replace('\r', '\n')
    val blocks = cleaned.split(Regex("""\n\s*\n"""))
    val out = ArrayList<VttCue>()
    for (block in blocks) {
        val lines = block.split('\n')
        val arrowIdx = lines.indexOfFirst { it.contains("-->") }
        if (arrowIdx < 0) continue
        val parts = lines[arrowIdx].split("-->")
        if (parts.size < 2) continue
        val startMs = parseVttTimestampMs(parts[0]) ?: continue
        val endMs = parseVttTimestampMs(parts[1]) ?: continue
        if (endMs <= startMs) continue
        val text = lines.drop(arrowIdx + 1).joinToString("\n")
            .replace(Regex("""\{\\[^}]*\}"""), "")
            .replace(Regex("""<[^>]*>"""), "")
            .replace(Regex("[\u202A-\u202E\u2066-\u2069]"), "")
            .trim()
        if (text.isNotEmpty()) {
            out.add(VttCue(startMs, endMs, text))
        }
    }
    return out
}

@OptIn(UnstableApi::class)
@Composable
fun ExoVideoPlayer(
    url: String,
    isHls: Boolean,
    subtitleUrl: String? = null,
    subtitleVttText: String = "",
    subOffsetSec: Float = 0f,
    fallbackUrl: String? = null,
    modifier: Modifier = Modifier,
) {
    val ctx = LocalContext.current
    var activeUrl by remember(url) { mutableStateOf(url) }
    var errorMsg by remember(url) { mutableStateOf<String?>(null) }
    var isBuffering by remember(url) { mutableStateOf(true) }
    var reloadNonce by remember(url) { mutableStateOf(0) }
    var fullscreen by remember(url) { mutableStateOf(false) }

    val cues = remember(subtitleVttText) { parseVttCues(subtitleVttText) }
    var currentCaption by remember(url) { mutableStateOf("") }

    val player = remember(url) {
        val httpFactory = DefaultHttpDataSource.Factory()
            .setConnectTimeoutMs(15_000)
            .setReadTimeoutMs(30_000)
            .setAllowCrossProtocolRedirects(true)
            .setUserAgent("Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36")
        val dsFactory = DefaultDataSource.Factory(ctx, httpFactory)
        ExoPlayer.Builder(ctx)
            .setMediaSourceFactory(DefaultMediaSourceFactory(dsFactory))
            .build()
    }

    LaunchedEffect(activeUrl, isHls, reloadNonce) {
        errorMsg = null
        isBuffering = true
        val builder = MediaItem.Builder().setUri(Uri.parse(activeUrl))
        if (isHls || activeUrl.contains(".m3u8", ignoreCase = true)) {
            builder.setMimeType(MimeTypes.APPLICATION_M3U8)
        }
        // Only attach remote subtitleUrl when decoupled VTT text is absent
        if (subtitleVttText.isBlank() && !subtitleUrl.isNullOrBlank()) {
            val sub = MediaItem.SubtitleConfiguration.Builder(Uri.parse(subtitleUrl))
                .setMimeType(MimeTypes.TEXT_VTT)
                .setLanguage("ar")
                .setSelectionFlags(C.SELECTION_FLAG_DEFAULT)
                .build()
            builder.setSubtitleConfigurations(listOf(sub))
        }
        val pos = player.currentPosition.coerceAtLeast(0L)
        val sameStream = reloadNonce == 0 && player.currentMediaItem?.localConfiguration?.uri?.toString() == activeUrl
        player.setMediaItem(builder.build(), !sameStream)
        if (sameStream && pos > 0L) player.seekTo(pos)
        player.prepare()
        player.playWhenReady = true
    }

    LaunchedEffect(player, cues, subOffsetSec) {
        if (cues.isEmpty()) {
            currentCaption = ""
            return@LaunchedEffect
        }
        while (true) {
            val posMs = (player.currentPosition + (subOffsetSec * 1000f).toLong()).coerceAtLeast(0L)
            val hit = cues.filter { posMs >= it.startMs && posMs < it.endMs }
            currentCaption = if (hit.isEmpty()) "" else hit.joinToString("\n") { it.text }
            delay(150L)
        }
    }

    LaunchedEffect(activeUrl, isBuffering, errorMsg, reloadNonce, fallbackUrl) {
        if (isBuffering && errorMsg == null) {
            delay(25_000L)
            if (isBuffering && errorMsg == null) {
                if (!fallbackUrl.isNullOrBlank() && activeUrl != fallbackUrl) {
                    activeUrl = fallbackUrl
                } else {
                    errorMsg = "انتهت مهلة تحميل الفيديو — جرب سيرفر تاني أو أعد المحاولة"
                    isBuffering = false
                }
            }
        }
    }

    DisposableEffect(player, fallbackUrl) {
        val listener = object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                isBuffering = playbackState == Player.STATE_BUFFERING
            }

            override fun onPlayerError(error: PlaybackException) {
                isBuffering = false
                if (!fallbackUrl.isNullOrBlank() && activeUrl != fallbackUrl) {
                    activeUrl = fallbackUrl
                } else {
                    errorMsg = "تعذر تشغيل البث (${error.errorCodeName})"
                }
            }
        }
        player.addListener(listener)
        onDispose {
            player.removeListener(listener)
            (ctx as? Activity)?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            player.release()
        }
    }

    DisposableEffect(fullscreen) {
        val act = ctx as? Activity
        if (fullscreen) {
            act?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        } else {
            act?.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }
        onDispose { }
    }

    val subFontSp = when (Session.subSize) {
        "sm" -> 13
        "lg" -> 18
        else -> 15
    }

    if (fullscreen) {
        Dialog(
            onDismissRequest = { fullscreen = false },
            properties = DialogProperties(usePlatformDefaultWidth = false),
        ) {
            ExoPlayerViewport(
                player = player,
                currentCaption = currentCaption,
                subFontSp = subFontSp,
                isBuffering = isBuffering,
                hasError = errorMsg != null,
                toggleLabel = "✕ تصغير",
                compactToggle = false,
                onToggleFullscreen = { fullscreen = false },
            )
        }
    }

    Box(modifier.background(Color.Black)) {
        if (!fullscreen) {
            ExoPlayerViewport(
                player = player,
                currentCaption = currentCaption,
                subFontSp = subFontSp,
                isBuffering = isBuffering,
                hasError = errorMsg != null,
                toggleLabel = "⛶ ملء الشاشة",
                compactToggle = true,
                onToggleFullscreen = { fullscreen = true },
            )
        }
        val err = errorMsg
        if (err != null) {
            Column(
                Modifier
                    .align(Alignment.Center)
                    .clip(RoundedCornerShape(12.dp))
                    .background(Color(0xDD15110D))
                    .padding(14.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text(err, style = t(13, color = Color(0xFFFF8A7A)))
                Spacer(Modifier.height(8.dp))
                Text(
                    "↻ إعادة المحاولة",
                    style = t(13, color = Saffron),
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .background(Ink3)
                        .clickable {
                            errorMsg = null
                            isBuffering = true
                            reloadNonce++
                        }
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                )
            }
        }
    }
}

@Composable
private fun ExoPlayerViewport(
    player: Player,
    currentCaption: String,
    subFontSp: Int,
    isBuffering: Boolean,
    hasError: Boolean,
    toggleLabel: String,
    compactToggle: Boolean,
    onToggleFullscreen: () -> Unit,
) {
    Box(Modifier.fillMaxSize().background(Color.Black)) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { c ->
                PlayerView(c).apply {
                    layoutParams = ViewGroup.LayoutParams(-1, -1)
                    useController = true
                    this.player = player
                }
            },
            update = { it.player = player },
        )
        if (currentCaption.isNotEmpty()) {
            Text(
                currentCaption,
                style = t(subFontSp, FontWeight.Bold, Color.White).copy(textAlign = TextAlign.Center),
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(bottom = 52.dp, start = 16.dp, end = 16.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .background(Color(0xCC000000))
                    .padding(horizontal = 10.dp, vertical = 4.dp),
            )
        }
        if (isBuffering && !hasError) {
            Text(
                "⏳ جاري تحميل الفيديو...",
                style = t(13, FontWeight.Bold, Saffron2),
                modifier = Modifier
                    .align(Alignment.Center)
                    .clip(RoundedCornerShape(10.dp))
                    .background(Color(0xCC15110D))
                    .padding(horizontal = 14.dp, vertical = 8.dp),
            )
        }
        Text(
            toggleLabel,
            style = t(if (compactToggle) 12 else 13, FontWeight.ExtraBold, Color.White),
            modifier = Modifier
                .align(Alignment.TopEnd)
                .padding(if (compactToggle) 10.dp else 14.dp)
                .clip(RoundedCornerShape(if (compactToggle) 8.dp else 10.dp))
                .background(Color(0xAA000000))
                .clickable { onToggleFullscreen() }
                .padding(horizontal = if (compactToggle) 10.dp else 12.dp, vertical = if (compactToggle) 5.dp else 6.dp),
        )
    }
}

// ---------------------------------------------------------------- Matches & Live Channels Screen

private fun matchDateOffset(days: Int): String {
    val cal = Calendar.getInstance()
    cal.add(Calendar.DAY_OF_MONTH, days)
    return SimpleDateFormat("yyyy-MM-dd", Locale.US).format(cal.time)
}

private fun formatMatchClock(iso: String): String {
    if (iso.length < 16) return ""
    return try {
        val parser = SimpleDateFormat("yyyy-MM-dd'T'HH:mm", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }
        val dt: Date = parser.parse(iso.take(16)) ?: return ""
        SimpleDateFormat("hh:mm a", Locale("ar")).format(dt)
    } catch (_: Exception) {
        ""
    }
}

private fun isSportsChannel(ch: LiveChannel): Boolean {
    val txt = "${ch.name} ${ch.group}".lowercase(Locale.ROOT)
    if (Regex("movie|film|drama|series|kids|doc|earth|nature|gourmet|box\\s*office").containsMatchIn(txt)) return false
    return Regex("bein|بي\\s*ان|ssc|sport|رياض|alkass|كأس|ad\\s*sport").containsMatchIn(txt)
}

private fun pickChannelForMatch(channels: List<LiveChannel>, match: MatchItem): LiveChannel? {
    if (channels.isEmpty()) return null
    val sports = channels.filter {
        !Regex("movie|film|drama|series|kids|doc|earth|nature|gourmet|box\\s*office", RegexOption.IGNORE_CASE)
            .containsMatchIn("${it.name} ${it.group}")
    }
    val pool = sports.ifEmpty { channels }
    val patterns = if (match.leagueSlug == "ksa.1") {
        listOf(Regex("ssc", RegexOption.IGNORE_CASE), Regex("bein.*sport", RegexOption.IGNORE_CASE), Regex("bein|بي\\s*ان", RegexOption.IGNORE_CASE), Regex("sport|رياض", RegexOption.IGNORE_CASE))
    } else {
        listOf(Regex("bein.*sport.*(?:1|hd)", RegexOption.IGNORE_CASE), Regex("bein.*sport", RegexOption.IGNORE_CASE), Regex("bein|بي\\s*ان", RegexOption.IGNORE_CASE), Regex("ssc|sport|رياض", RegexOption.IGNORE_CASE))
    }
    for (re in patterns) {
        pool.firstOrNull { re.containsMatchIn("${it.name} ${it.group}") }?.let { return it }
    }
    return pool.firstOrNull()
}

private fun groupPriority(group: String): Int {
    val l = group.lowercase(Locale.ROOT)
    val nonSport = Regex("movie|film|drama|series|kids|doc|earth|nature|gourmet|box\\s*office").containsMatchIn(l)
    if (!nonSport && Regex("bein.*sport|بي\\s*ان\\s*سبورت").containsMatchIn(l)) return 0
    if (!nonSport && Regex("ssc|ad\\s*sport|alkass|كأس|sport|رياض").containsMatchIn(l)) return 1
    if (Regex("bein|بي\\s*ان").containsMatchIn(l)) return 2
    return 3
}

@Composable
fun MatchesScreen() {
    val scope = rememberCoroutineScope()
    var subTab by remember { mutableStateOf(0) } // 0 = Matches, 1 = Channels
    var dateOffset by remember { mutableStateOf(0) }
    var liveOnly by remember { mutableStateOf(false) }

    var matches by remember { mutableStateOf<List<MatchItem>>(emptyList()) }
    var loadingMatches by remember { mutableStateOf(true) }

    var channels by remember { mutableStateOf<List<LiveChannel>>(emptyList()) }
    var loadingChannels by remember { mutableStateOf(true) }

    var searchQuery by remember { mutableStateOf("") }
    var selectedGroup by remember { mutableStateOf("") }
    var limit by remember { mutableStateOf(60) }

    var activeChannel by remember { mutableStateOf<LiveChannel?>(null) }
    var activeStreamUrl by remember { mutableStateOf<String?>(null) }
    var loadingStream by remember { mutableStateOf(false) }
    var streamError by remember { mutableStateOf<String?>(null) }

    fun playChannel(ch: LiveChannel) {
        activeChannel = ch
        activeStreamUrl = null
        streamError = null
        loadingStream = true
        scope.launch {
            val u = ch.url.takeIf { it.startsWith("http") } ?: Api.livePlay(ch.id, ch.name)
            loadingStream = false
            if (u != null) activeStreamUrl = u else streamError = "تعذر جلب رابط القناة: ${ch.name}"
        }
    }

    LaunchedEffect(Unit) {
        channels = Api.liveChannels()
        loadingChannels = false
    }

    LaunchedEffect(dateOffset) {
        loadingMatches = true
        matches = Api.matches(matchDateOffset(dateOffset))
        loadingMatches = false
    }

    val sportsQuick = remember(channels) { channels.filter(::isSportsChannel).take(18) }
    val groups = remember(channels) {
        channels.mapNotNull { it.group.takeIf { g -> g.isNotBlank() } }
            .distinct()
            .sortedWith(compareBy<String> { groupPriority(it) }.thenBy { it })
    }
    val filteredChannels = remember(channels, searchQuery, selectedGroup) {
        val q = searchQuery.trim().lowercase(Locale.ROOT)
        channels.filter { c ->
            (selectedGroup.isEmpty() || c.group == selectedGroup) &&
                (q.isEmpty() || c.name.lowercase(Locale.ROOT).contains(q) || c.group.lowercase(Locale.ROOT).contains(q))
        }
    }
    val shownMatches = remember(matches, liveOnly) {
        if (liveOnly) matches.filter { it.state == "in" } else matches
    }

    LazyColumn(
        Modifier.fillMaxSize().statusBarsPadding(),
        contentPadding = PaddingValues(bottom = 120.dp),
    ) {
        item {
            Text(
                "المباريات والبث المباشر",
                style = t(26, color = Saffron, family = Kufi),
                modifier = Modifier.padding(18.dp, 12.dp, 18.dp, 8.dp),
            )
        }

        // Player area when active
        if (activeChannel != null) {
            item {
                Column(Modifier.fillMaxWidth().padding(bottom = 12.dp)) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .background(Ink2)
                            .padding(horizontal = 14.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(activeChannel?.name ?: "بث مباشر", style = t(14, color = Color.White), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                        Text(
                            "إغلاق ✕",
                            style = t(12, color = Color(0xFFFF8A7A)),
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .background(Ink3)
                                .clickable {
                                    activeChannel = null
                                    activeStreamUrl = null
                                    streamError = null
                                }
                                .padding(horizontal = 10.dp, vertical = 5.dp),
                        )
                    }
                    Box(Modifier.fillMaxWidth().aspectRatio(16f / 9f).background(Color.Black), contentAlignment = Alignment.Center) {
                        val sUrl = activeStreamUrl
                        when {
                            loadingStream -> Text("⏳ جاري تشغيل القناة...", style = t(14, color = Sand))
                            streamError != null -> Text(streamError ?: "", style = t(13, color = Color(0xFFFF8A7A)))
                            sUrl != null -> ExoVideoPlayer(
                                url = sUrl,
                                isHls = activeChannel?.kind == "hls" || sUrl.contains(".m3u8") || sUrl.contains("/stream?t="),
                                modifier = Modifier.fillMaxSize(),
                            )
                        }
                    }
                    if (sportsQuick.isNotEmpty()) {
                        LazyRow(
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            items(sportsQuick, key = { it.id }) { ch ->
                                Chip(ch.name, activeChannel?.id == ch.id) { playChannel(ch) }
                            }
                        }
                    }
                }
            }
        }

        // Sub-tabs: Matches vs Live Channels
        item {
            LazyRow(
                contentPadding = PaddingValues(horizontal = 18.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                item { Chip("⚽ المباريات", subTab == 0) { subTab = 0 } }
                item { Chip("📡 القنوات (${channels.size})", subTab == 1) { subTab = 1 } }
            }
            Spacer(Modifier.height(10.dp))
        }

        if (subTab == 0) {
            item {
                LazyRow(
                    contentPadding = PaddingValues(horizontal = 18.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    item { Chip("أمس", dateOffset == -1) { dateOffset = -1 } }
                    item { Chip("اليوم", dateOffset == 0) { dateOffset = 0 } }
                    item { Chip("غداً", dateOffset == 1) { dateOffset = 1 } }
                    item { Chip("🔴 مباشر الآن", liveOnly) { liveOnly = !liveOnly } }
                }
                Spacer(Modifier.height(10.dp))
            }

            if (loadingMatches) {
                item { Text("⏳ جاري تحميل جدول المباريات...", style = t(14, color = Mute), modifier = Modifier.padding(18.dp)) }
            } else if (shownMatches.isEmpty()) {
                item { Text("لا توجد مباريات متاحة الآن لهذا اليوم.", style = t(14, color = Mute), modifier = Modifier.padding(18.dp)) }
            } else {
                items(shownMatches, key = { it.id }) { m ->
                    val statusText = when (m.state) {
                        "in" -> "🔴 مباشر ${m.clock}".trim()
                        "post" -> m.detail.ifEmpty { "انتهت" }
                        else -> formatMatchClock(m.startTime).ifEmpty { m.detail.ifEmpty { "قريباً" } }
                    }
                    Column(
                        Modifier
                            .padding(horizontal = 18.dp, vertical = 6.dp)
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(16.dp))
                            .background(Ink3)
                            .border(BorderStroke(1.dp, if (m.state == "in") Saffron else Line), RoundedCornerShape(16.dp))
                            .clickable {
                                val picked = pickChannelForMatch(channels, m)
                                if (picked != null) playChannel(picked) else streamError = "لا توجد قنوات مضافة"
                            }
                            .padding(14.dp),
                    ) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                            Text(m.league, style = t(12, color = Mute), maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(statusText, style = t(12, color = if (m.state == "in") Color(0xFFFF7A7A) else Saffron2))
                        }
                        Spacer(Modifier.height(10.dp))
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
                                if (m.home.logo.isNotEmpty()) {
                                    AsyncImage(model = m.home.logo, contentDescription = null, modifier = Modifier.size(28.dp))
                                    Spacer(Modifier.width(8.dp))
                                }
                                Text(m.home.name, style = t(14, color = Color.White), maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            Text(
                                if (m.state == "pre") "VS" else "${m.home.score} - ${m.away.score}",
                                style = t(16, FontWeight.ExtraBold, Saffron),
                                modifier = Modifier.padding(horizontal = 10.dp),
                            )
                            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.End) {
                                Text(m.away.name, style = t(14, color = Color.White), maxLines = 1, overflow = TextOverflow.Ellipsis)
                                if (m.away.logo.isNotEmpty()) {
                                    Spacer(Modifier.width(8.dp))
                                    AsyncImage(model = m.away.logo, contentDescription = null, modifier = Modifier.size(28.dp))
                                }
                            }
                        }
                        Spacer(Modifier.height(6.dp))
                        Text("▶ اضغط لفتح قناة البث", style = t(11, FontWeight.Normal, Color(0xFF86EFAC)))
                    }
                }
            }
        } else {
            item {
                Column(Modifier.padding(horizontal = 18.dp)) {
                    FieldBox {
                        BasicTextField(
                            value = searchQuery,
                            onValueChange = { searchQuery = it; limit = 60 },
                            singleLine = true,
                            textStyle = t(16, color = Color.White),
                            cursorBrush = SolidColor(Saffron),
                            modifier = Modifier.fillMaxWidth(),
                            decorationBox = { inner ->
                                Box(Modifier.fillMaxWidth()) {
                                    if (searchQuery.isEmpty()) Text("🔍 ابحث عن قناة (beIN أو SSC...)", style = t(14, FontWeight.Normal, Mute))
                                    inner()
                                }
                            },
                        )
                    }
                    Spacer(Modifier.height(10.dp))
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        item { Chip("الكل (${channels.size})", selectedGroup.isEmpty()) { selectedGroup = ""; limit = 60 } }
                        items(groups.take(40)) { g ->
                            Chip(g, selectedGroup == g) { selectedGroup = g; limit = 60 }
                        }
                    }
                    Spacer(Modifier.height(10.dp))
                }
            }

            if (loadingChannels) {
                item { Text("⏳ جاري تحميل القنوات...", style = t(14, color = Mute), modifier = Modifier.padding(18.dp)) }
            } else if (filteredChannels.isEmpty()) {
                item { Text("لا توجد قنوات مطابقة.", style = t(14, color = Mute), modifier = Modifier.padding(18.dp)) }
            } else {
                val slice = filteredChannels.take(limit)
                items(slice, key = { it.id }) { ch ->
                    val on = activeChannel?.id == ch.id
                    Row(
                        Modifier
                            .padding(horizontal = 18.dp, vertical = 4.dp)
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(if (on) Color(0x29F0A32B) else Ink3)
                            .border(BorderStroke(1.dp, if (on) Saffron else Line), RoundedCornerShape(14.dp))
                            .clickable { playChannel(ch) }
                            .padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (ch.logo.isNotEmpty()) {
                            AsyncImage(model = ch.logo, contentDescription = null, modifier = Modifier.size(32.dp))
                            Spacer(Modifier.width(10.dp))
                        }
                        Column(Modifier.weight(1f)) {
                            Text(ch.name, style = t(14, color = Color.White), maxLines = 1, overflow = TextOverflow.Ellipsis)
                            if (ch.group.isNotEmpty()) Text(ch.group, style = t(11, FontWeight.Normal, Mute), maxLines = 1)
                        }
                        Text("▶", style = t(15, color = Saffron))
                    }
                }
                if (filteredChannels.size > limit) {
                    item {
                        Box(Modifier.padding(18.dp)) {
                            GhostButton("عرض المزيد (${filteredChannels.size - limit} متبقية)", Modifier.fillMaxWidth()) {
                                limit += 60
                            }
                        }
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------- Settings + Admin Control Panel

object AdminSession {
    var token by mutableStateOf<String?>(null)
    var username by mutableStateOf("")
}

@Composable
fun SettingsAndAdminSection() {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()

    var subLang by remember { mutableStateOf(Session.subLang) }
    var subSize by remember { mutableStateOf(Session.subSize) }
    var updateMsg by remember { mutableStateOf("") }
    var foundUpdate by remember { mutableStateOf<UpdateInfo?>(null) }
    var manualDownloading by remember { mutableStateOf(false) }
    var manualProgress by remember { mutableStateOf(0f) }

    var adminUser by remember { mutableStateOf("Megoooo") }
    var adminPass by remember { mutableStateOf("") }
    var loginMsg by remember { mutableStateOf("") }
    var loginBusy by remember { mutableStateOf(false) }

    var cfg by remember { mutableStateOf(AdminSettingsData()) }
    var xtPassInput by remember { mutableStateOf("") }
    var loadingCfg by remember { mutableStateOf(false) }
    var saveMsg by remember { mutableStateOf("") }
    var stremioStatus by remember { mutableStateOf("") }

    LaunchedEffect(AdminSession.token) {
        val tok = AdminSession.token ?: return@LaunchedEffect
        loadingCfg = true
        val loaded = Api.getAdminSettings(tok)
        loadingCfg = false
        if (loaded != null) cfg = loaded else {
            AdminSession.token = null
            loginMsg = "انتهت الجلسة، سجل دخول مرة أخرى"
        }
    }

    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Spacer(Modifier.height(6.dp))
        Text("إعدادات الترجمة والتحديث", style = t(20, color = Saffron, family = Kufi))

        Text("لغة الترجمة الافتراضية", style = t(13, color = Mute))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Chip("العربية", subLang == "ar") { subLang = "ar"; Session.saveSubPrefs("ar", subSize) }
            Chip("English", subLang == "en") { subLang = "en"; Session.saveSubPrefs("en", subSize) }
            Chip("إيقاف", subLang == "off") { subLang = "off"; Session.saveSubPrefs("off", subSize) }
        }

        Text("حجم خط الترجمة", style = t(13, color = Mute))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Chip("صغير", subSize == "sm") { subSize = "sm"; Session.saveSubPrefs(subLang, "sm") }
            Chip("وسط", subSize == "md") { subSize = "md"; Session.saveSubPrefs(subLang, "md") }
            Chip("كبير", subSize == "lg") { subSize = "lg"; Session.saveSubPrefs(subLang, "lg") }
        }

        val currentCode = remember { Updater.localCode(ctx) }
        GhostButton("🔄 فحص تحديثات التطبيق (الحالي n1.$currentCode)", Modifier.fillMaxWidth()) {
            updateMsg = "⏳ جاري الفحص..."
            scope.launch {
                val u = Updater.check(ctx)
                if (u == null) {
                    foundUpdate = null
                    updateMsg = "✅ لديك أحدث نسخة (n1.$currentCode)"
                } else {
                    foundUpdate = u
                    updateMsg = "✨ يتوفر إصدار n1.${u.code}"
                }
            }
        }
        if (updateMsg.isNotEmpty()) Text(updateMsg, style = t(13, color = Saffron2))
        val upd = foundUpdate
        if (upd != null) {
            if (upd.notes.isNotEmpty()) {
                for (ln in upd.notes) Text("• " + ln.removePrefix("-").trim(), style = t(12, FontWeight.Normal))
            }
            PrimaryButton(
                if (manualDownloading) "⏳ جاري التحميل... ${(manualProgress * 100).toInt()}%" else "⬇️ تحميل وتثبيت n1.${upd.code}",
                Modifier.fillMaxWidth(),
            ) {
                if (manualDownloading) return@PrimaryButton
                manualDownloading = true
                manualProgress = 0f
                scope.launch {
                    val file = Updater.downloadApk(ctx) { p -> manualProgress = p }
                    manualDownloading = false
                    if (file != null) Updater.installApk(ctx, file) else updateMsg = "❌ فشل تحميل التحديث"
                }
            }
        }

        Spacer(Modifier.height(8.dp))
        Text("🔐 لوحة تحكم الأدمن (حفظ آمن على السيرفر)", style = t(18, color = Saffron, family = Kufi))

        val tok = AdminSession.token
        if (tok == null) {
            SmallField(adminUser, { adminUser = it }, "اسم الأدمن (Megoooo)")
            SmallField(adminPass, { adminPass = it }, "كلمة المرور", password = true)
            if (loginMsg.isNotEmpty()) Text(loginMsg, style = t(12, color = Color(0xFFFF8A7A)))
            PrimaryButton(if (loginBusy) "جاري الدخول..." else "دخول الأدمن", Modifier.fillMaxWidth()) {
                if (loginBusy) return@PrimaryButton
                loginBusy = true
                loginMsg = ""
                scope.launch {
                    val (tkn, err) = Api.adminLogin(adminUser, adminPass)
                    loginBusy = false
                    if (tkn != null) {
                        AdminSession.token = tkn
                        AdminSession.username = adminUser.trim()
                        adminPass = ""
                    } else {
                        loginMsg = err ?: "فشل الدخول"
                    }
                }
            }
        } else {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text("✅ مسجل كأدمن: ${AdminSession.username}", style = t(13, color = Color(0xFF86EFAC)))
                Text(
                    "خروج",
                    style = t(12, color = Color(0xFFFF8A7A)),
                    modifier = Modifier.clip(RoundedCornerShape(8.dp)).background(Ink3).clickable { AdminSession.token = null }.padding(horizontal = 10.dp, vertical = 5.dp),
                )
            }
            if (loadingCfg) {
                Text("⏳ جاري جلب الإعدادات...", style = t(13, color = Mute))
            } else {
                Text("📡 سيرفر البث المباشر (Xtream — Secret)", style = t(13, color = Color(0xFF86EFAC)))
                SmallField(cfg.xtreamHost, { cfg = cfg.copy(xtreamHost = it) }, "http://server:port")
                SmallField(cfg.xtreamUser, { cfg = cfg.copy(xtreamUser = it) }, "Xtream Username")
                SmallField(xtPassInput, { xtPassInput = it }, if (cfg.hasXtreamPass) "Password (اتركه فارغاً للإبقاء)" else "Xtream Password", password = true)

                Text("🧩 إضافات Stremio (manifest.json — HTTPS فقط)", style = t(13, color = Color(0xFF7DD3FC)))
                Box(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 84.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(Ink3)
                        .border(BorderStroke(1.dp, Line), RoundedCornerShape(14.dp))
                        .padding(12.dp),
                ) {
                    BasicTextField(
                        value = cfg.stremioAddons,
                        onValueChange = { cfg = cfg.copy(stremioAddons = it) },
                        textStyle = t(13, FontWeight.Normal, Color.White),
                        cursorBrush = SolidColor(Saffron),
                        modifier = Modifier.fillMaxWidth(),
                        decorationBox = { inner ->
                            Box(Modifier.fillMaxWidth()) {
                                if (cfg.stremioAddons.isEmpty()) Text("https://addon.example.com/manifest.json", style = t(12, FontWeight.Normal, Mute))
                                inner()
                            }
                        },
                    )
                }
                GhostButton("🧪 فحص إضافات Stremio", Modifier.fillMaxWidth()) {
                    stremioStatus = "⏳ جاري الفحص..."
                    scope.launch {
                        val res = Api.testStremio(tok, cfg.stremioAddons)
                        stremioStatus = if (res.isEmpty()) "⚠️ أدخل رابط https صالح" else res.joinToString(" | ") {
                            if (it.ok) "✅ ${it.name}" else "❌ ${it.base}: ${it.error}"
                        }
                    }
                }
                if (stremioStatus.isNotEmpty()) Text(stremioStatus, style = t(12, color = Sand))

                Text("🌐 إعدادات التطبيق العامة", style = t(13, color = Mute))
                SmallField(cfg.siteTitle, { cfg = cfg.copy(siteTitle = it) }, "اسم الموقع / التطبيق")
                SmallField(cfg.announcementBanner, { cfg = cfg.copy(announcementBanner = it) }, "شريط إعلان/تنبيه (اختياري)")
                SmallField(cfg.disabledProviders, { cfg = cfg.copy(disabledProviders = it) }, "مصادر معطلة (مثال: egydead,fushaar)")

                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Chip("المباريات", cfg.enableMatches) { cfg = cfg.copy(enableMatches = !cfg.enableMatches) }
                    Chip("البث", cfg.enableLiveChannels) { cfg = cfg.copy(enableLiveChannels = !cfg.enableLiveChannels) }
                    Chip("صيانة", cfg.maintenanceMode) { cfg = cfg.copy(maintenanceMode = !cfg.maintenanceMode) }
                }
                if (cfg.maintenanceMode) {
                    SmallField(cfg.maintenanceMessage, { cfg = cfg.copy(maintenanceMessage = it) }, "رسالة الصيانة")
                }

                Text("📲 التحديث الإجباري وسجل التغييرات", style = t(13, color = Saffron))
                SmallField(
                    if (cfg.minNativeVersionCode > 0) cfg.minNativeVersionCode.toString() else "",
                    { v -> cfg = cfg.copy(minNativeVersionCode = v.filter { it.isDigit() }.toIntOrNull() ?: 0) },
                    "أقل رقم نسخة مسموح (0 = اختياري)",
                )
                SmallField(cfg.forceUpdateMessage, { cfg = cfg.copy(forceUpdateMessage = it) }, "رسالة التحديث الإجباري (مثلاً: إصلاح عاجل)")
                Box(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 84.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(Ink3)
                        .border(BorderStroke(1.dp, Line), RoundedCornerShape(14.dp))
                        .padding(12.dp),
                ) {
                    BasicTextField(
                        value = cfg.latestChangelog,
                        onValueChange = { cfg = cfg.copy(latestChangelog = it) },
                        textStyle = t(13, FontWeight.Normal, Color.White),
                        cursorBrush = SolidColor(Saffron),
                        modifier = Modifier.fillMaxWidth(),
                        decorationBox = { inner ->
                            Box(Modifier.fillMaxWidth()) {
                                if (cfg.latestChangelog.isEmpty()) Text("سجل التغييرات للمستخدمين (سطر لكل ميزة)", style = t(12, FontWeight.Normal, Mute))
                                inner()
                            }
                        },
                    )
                }

                if (saveMsg.isNotEmpty()) Text(saveMsg, style = t(13, color = Color(0xFF86EFAC)))
                PrimaryButton("💾 حفظ إعدادات السيرفر", Modifier.fillMaxWidth()) {
                    saveMsg = "⏳ جاري الحفظ..."
                    scope.launch {
                        val ok = Api.saveAdminSettings(tok, cfg, xtPassInput)
                        if (ok) {
                            xtPassInput = ""
                            saveMsg = "✅ تم الحفظ على السيرفر"
                        } else {
                            saveMsg = "❌ فشل الحفظ"
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SmallField(
    value: String,
    onChange: (String) -> Unit,
    placeholder: String,
    password: Boolean = false,
) {
    Box(
        Modifier
            .fillMaxWidth()
            .height(50.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(Ink3)
            .border(BorderStroke(1.dp, Line), RoundedCornerShape(14.dp))
            .padding(horizontal = 14.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        BasicTextField(
            value = value,
            onValueChange = onChange,
            singleLine = true,
            textStyle = t(14, FontWeight.Normal, Color.White),
            cursorBrush = SolidColor(Saffron),
            keyboardOptions = if (password) KeyboardOptions(keyboardType = KeyboardType.Password) else KeyboardOptions.Default,
            visualTransformation = if (password) PasswordVisualTransformation() else androidx.compose.ui.text.input.VisualTransformation.None,
            modifier = Modifier.fillMaxWidth(),
            decorationBox = { inner ->
                Box(Modifier.fillMaxWidth()) {
                    if (value.isEmpty()) Text(placeholder, style = t(13, FontWeight.Normal, Mute))
                    inner()
                }
            },
        )
    }
}
