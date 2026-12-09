package app.filmaty.nativeapp

import android.net.Uri
import android.view.Gravity
import android.widget.FrameLayout
import android.widget.MediaController
import android.widget.VideoView
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun PlayerScreen(item: Item, season: Int, episode: Int, onProgress: (Int, Int) -> Unit, onBack: () -> Unit) {
    val identity = remember(item.type, item.id, season, episode) {
        MediaKey(item.type, item.id, season.takeIf { item.type == "tv" }, episode.takeIf { item.type == "tv" })
    }
    var attempt by remember(identity) { mutableIntStateOf(0) }
    var result by remember(identity, attempt) { mutableStateOf<Resolution?>(null) }
    var index by remember(identity, attempt) { mutableIntStateOf(0) }
    var pos by remember(identity) {
        mutableIntStateOf(if (item.type != "tv" || (item.resumeSeason == season && item.resumeEpisode == episode)) item.resumeSeconds else 0)
    }
    var expanded by remember(identity) { mutableStateOf(false) }
    val latestOnProgress by rememberUpdatedState(onProgress)
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    LaunchedEffect(identity, attempt) { result = Api.resolve(identity) }
    val choices = (result as? Resolution.Ready)?.sources.orEmpty()
    val source = choices.getOrNull(index)
    BackHandler(enabled = expanded) { expanded = false }
    Column(Modifier.fillMaxSize().background(Ink).statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
            Chip("→ رجوع", false) { if (expanded) expanded = false else onBack() }
            Spacer(Modifier.width(8.dp))
            Text(item.title + (if (item.type == "tv") " · م$season ح$episode" else ""), style = t(16), maxLines = 1,
                modifier = Modifier.weight(1f))
            if (source != null) Chip(if (expanded) "تصغير" else "تكبير", false) { expanded = !expanded }
        }
        Box((if (expanded) Modifier.fillMaxSize() else Modifier.fillMaxWidth().aspectRatio(16f/9f))
            .background(Color.Black), contentAlignment = Alignment.Center) {
            if (source != null) key(identity, attempt, index) {
                val ownerIndex = index
                DirectVideo(source.stream, pos,
                    onSample = { time, duration ->
                        if (index == ownerIndex) {
                            pos = time
                            latestOnProgress(time, duration)
                        }
                    },
                    onFailed = { if (index == ownerIndex) index++ })
            } else {
                val message = when (result) {
                    null -> "جاري التحقق من مصادر التشغيل…"
                    Resolution.Missing -> "لا يوجد مصدر مباشر مؤكد لهذا العنوان حاليًا."
                    Resolution.Busy -> "طلبات كثيرة. استنى شوية وحاول تاني."
                    Resolution.Offline -> "خدمة التشغيل غير متاحة مؤقتًا."
                    is Resolution.Ready -> "تعذّر تشغيل كل المصادر المتاحة لهذا العنوان."
                }
                Column(Modifier.padding(12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(message, style = t(15))
                    if (result != null) GhostButton("حاول تاني") { attempt++ }
                }
            }
        }
        if (source != null && !expanded) {
            SectionTitle("المصادر المباشرة")
            LazyRow(contentPadding = PaddingValues(horizontal = 14.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                items(choices.indices.toList()) { i -> Chip("${choices[i].name} · ${choices[i].quality}", i == index) { index = i } }
            }
            GhostButton("بلاغ عن مصدر لا يعمل", Modifier.padding(12.dp)) {
                val name = source.name
                scope.launch { toast(context, if (ServerHealth.report(name)) "اتسجل البلاغ عن $name." else "تعذّر إرسال البلاغ.") }
            }
        }
    }
}

/** Android's native video surface, not an HTML page. Merely opening the player
 * does not create profile progress. Sample a moving, playing timeline. */
@Composable
private fun DirectVideo(url: String, resume: Int, onSample: (Int, Int) -> Unit, onFailed: () -> Unit) {
    var current by remember { mutableStateOf<VideoView?>(null) }
    var played by remember { mutableStateOf(false) }
    var prepared by remember { mutableStateOf(false) }
    var active by remember { mutableStateOf(true) }
    val owner = LocalLifecycleOwner.current
    val latestSample by rememberUpdatedState(onSample)
    val latestFailure by rememberUpdatedState(onFailed)
    val startAt = remember { resume }
    val lifecycle = owner.lifecycle
    DisposableEffect(owner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) {
                active = false
                current?.pause()
            } else if (event == Lifecycle.Event.ON_START) active = true
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(current, active) {
        val view = current ?: return@LaunchedEffect
        if (!active) return@LaunchedEffect
        val sampler = WatchSampler()
        while (true) {
            delay(1000)
            sampler.tick(view.currentPosition, view.isPlaying)?.let { sec ->
                latestSample(sec, view.duration.coerceAtLeast(0) / 1000)
            }
            if (sampler.advanced) played = true
        }
    }
    LaunchedEffect(current, active) {
        if (current != null && active) {
            delay(25000)
            if (!prepared || (!played && current?.isPlaying == true)) latestFailure()
        }
    }
    AndroidView(modifier = Modifier.fillMaxSize(), factory = { ctx ->
        FrameLayout(ctx).apply {
            val container = this
            val v = VideoView(ctx)
            current = v
            addView(v, FrameLayout.LayoutParams(-1, -1, Gravity.CENTER))
            val controller = MediaController(ctx)
            v.setMediaController(controller)
            controller.setAnchorView(container)
            v.setOnPreparedListener {
                if (current === v) {
                    prepared = true
                    val d = v.duration / 1000
                    if (startAt > 0 && (d <= 0 || startAt < d - 5))
                        v.seekTo((startAt.toLong() * 1000).coerceAtMost(Int.MAX_VALUE.toLong()).toInt())
                    if (active) v.start()
                    controller.show()
                }
            }
            v.setOnErrorListener { _, _, _ ->
                if (current === v) latestFailure()
                true
            }
            v.setVideoURI(Uri.parse(url))
        }
    }, onRelease = { root ->
        val v = root.getChildAt(0) as? VideoView
        if (v != null) {
            if (played && current === v && v.currentPosition > 0)
                latestSample(v.currentPosition / 1000, v.duration.coerceAtLeast(0) / 1000)
            current = null
            v.setOnErrorListener(null)
            v.setOnPreparedListener(null)
            v.stopPlayback()
        }
        root.removeAllViews()
    })
}
