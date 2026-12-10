package app.filmaty.nativeapp

import android.annotation.SuppressLint
import android.app.Activity
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.graphics.graphicsLayer
import kotlinx.coroutines.launch
import kotlin.math.abs
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.runtime.CompositionLocalProvider
import coil.compose.AsyncImage
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import org.json.JSONObject
import java.util.Locale

sealed class Screen {
    object Home : Screen()
    data class Details(val item: Item) : Screen()
    data class Player(val item: Item, val season: Int, val episode: Int) : Screen()
}

class HomeData(
    val hero: List<Item>,
    val rows: List<Pair<String, List<Item>>>,
)

object Cache {
    var home: HomeData? = null
}

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Rtl) {
                FilmatyTheme { FilmatyApp() }
            }
        }
    }
}

@Composable
fun FilmatyApp() {
    val ctx = LocalContext.current
    var ready by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        Session.init(ctx)
        Profile.load()
        ready = true
    }
    if (!ready) {
        Box(Modifier.fillMaxSize().background(Ink))
        return
    }
    UpdatePrompt()
    var showLogin by remember { mutableStateOf(Session.user == null && !Session.guest) }
    if (showLogin) {
        LoginScreen { showLogin = false }
        return
    }
    val scope = rememberCoroutineScope()
    var tab by remember { mutableStateOf(0) }
    var stack by remember { mutableStateOf(listOf<Screen>(Screen.Home)) }
    val listState = rememberLazyListState()
    BackHandler(enabled = stack.size > 1) { stack = stack.dropLast(1) }
    BackHandler(enabled = stack.size == 1 && tab != 0) { tab = 0 }
    val openItem = { item: Item -> stack = stack + Screen.Details(item) }
    Box(Modifier.fillMaxSize().background(Ink)) {
        AnimatedContent(
            targetState = stack.last(),
            transitionSpec = {
                (fadeIn(tween(260)) + slideInHorizontally(tween(260)) { -it / 10 }) togetherWith fadeOut(tween(160))
            },
            label = "nav",
        ) { s ->
            when (s) {
                is Screen.Home -> Box(Modifier.fillMaxSize()) {
                    Crossfade(targetState = tab, animationSpec = tween(250), label = "tab") { tb ->
                        when (tb) {
                            0 -> HomeScreen(listState, openItem)
                            1 -> MatchesScreen()
                            2 -> SearchScreen(openItem)
                            3 -> MyListScreen(openItem)
                            else -> AccountScreen { showLogin = true }
                        }
                    }
                    BottomBar(tab, { tab = it }, Modifier.align(Alignment.BottomCenter))
                }
                is Screen.Details -> DetailsScreen(
                    base = s.item,
                    onBack = { stack = stack.dropLast(1) },
                    onOpen = openItem,
                    onPlay = { sn, ep ->
                        scope.launch { Profile.saveProgress(s.item, sn, ep) }
                        stack = stack + Screen.Player(s.item, sn, ep)
                    },
                )
                is Screen.Player -> PlayerScreen(s.item, s.season, s.episode) { stack = stack.dropLast(1) }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun HomeScreen(listState: LazyListState, onOpen: (Item) -> Unit) {
    val scope = rememberCoroutineScope()
    val ctx = LocalContext.current
    var data by remember { mutableStateOf(Cache.home) }
    var failed by remember { mutableStateOf(false) }

    val filters = remember {
        listOf(
            "🔥 الرئيسية",
            "🎬 أفلام",
            "📺 مسلسلات",
            "🇪🇬 عربي",
            "🔴 Netflix",
            "🦸 مارفل",
            "🍥 أنمي",
            "⭐ الأعلى تقييماً",
            "🆕 أحدث الأفلام",
        )
    }
    var activeFilter by remember { mutableStateOf(0) }
    var filterItems by remember { mutableStateOf<List<Item>>(emptyList()) }
    var filterPage by remember { mutableStateOf(1) }
    var filterBusy by remember { mutableStateOf(false) }
    var pickingRandom by remember { mutableStateOf(false) }

    suspend fun fetchFilterPage(idx: Int, page: Int): List<Item> = when (idx) {
        1 -> Api.browse(type = "movie", sort = "popular", page = page)
        2 -> Api.browse(type = "tv", sort = "popular", page = page)
        3 -> Api.browse(type = "movie", lang = "ar", sort = "popular", page = page)
        4 -> Api.browse(type = "tv", collection = "netflix", sort = "popular", page = page)
        5 -> Api.browse(type = "movie", collection = "marvel", sort = "popular", page = page)
        6 -> Api.browse(type = "tv", genre = "16", lang = "ja", sort = "popular", page = page)
        7 -> Api.browse(type = "movie", sort = "top_rated", page = page)
        else -> Api.browse(type = "movie", sort = "now_playing", page = page)
    }

    LaunchedEffect(Unit) {
        if (data == null) {
            val d = coroutineScope {
                val h = async { Api.row("/trending/all/week", "movie") }
                val t10 = async { Api.top10Egypt() }
                val a = async { Api.row("/trending/movie/week", "movie") }
                val b = async { Api.row("/trending/tv/week", "tv") }
                val c = async { Api.row("/movie/top_rated", "movie") }
                val e = async { Api.row("/tv/top_rated", "tv") }
                val f = async { Api.row("/movie/now_playing", "movie") }
                val g = async { Api.row("/tv/popular", "tv") }
                HomeData(
                    h.await().filter { it.backdrop != null }.take(6),
                    listOf(
                        "🏆 Top 10 في مصر" to t10.await(),
                        "أفلام رائجة" to a.await(),
                        "مسلسلات رائجة" to b.await(),
                        "الأعلى تقييمًا" to c.await(),
                        "في السينما الآن" to f.await(),
                        "مسلسلات مشهورة" to g.await(),
                        "مسلسلات الأعلى تقييمًا" to e.await(),
                    ).filter { it.second.isNotEmpty() },
                )
            }
            if (d.hero.isEmpty() && d.rows.isEmpty()) failed = true else {
                Cache.home = d
                data = d
            }
        }
    }

    LaunchedEffect(activeFilter) {
        if (activeFilter == 0) return@LaunchedEffect
        filterBusy = true
        filterPage = 1
        filterItems = fetchFilterPage(activeFilter, 1)
        filterBusy = false
    }

    val d = data
    if (d == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text(if (failed) "تعذر تحميل المحتوى. تأكد من الاتصال." else "جاري التحميل...", style = t(16, color = Mute))
        }
        return
    }
    val pager = rememberPagerState(pageCount = { d.hero.size.coerceAtLeast(1) })
    LaunchedEffect(d.hero.size, activeFilter) {
        while (activeFilter == 0 && d.hero.size > 1) {
            delay(6500)
            pager.animateScrollToPage((pager.currentPage + 1) % d.hero.size)
        }
    }
    val current = d.hero.getOrNull(pager.currentPage)
    Box(Modifier.fillMaxSize()) {
        Crossfade(targetState = current?.backdrop, label = "bg") { b ->
            AsyncImage(
                model = img(b, "w780"),
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize().alpha(0.38f),
            )
        }
        Scrim(Modifier.fillMaxSize())
        LazyColumn(state = listState, contentPadding = PaddingValues(bottom = 120.dp), modifier = Modifier.fillMaxSize()) {
            item {
                Column(Modifier.statusBarsPadding().padding(horizontal = 18.dp, vertical = 10.dp).fillMaxWidth()) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("فيلماتي", style = t(30, color = Saffron, family = Kufi))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Chip(if (pickingRandom) "⏳" else "🎲 فيلم", false) {
                                if (pickingRandom) return@Chip
                                pickingRandom = true
                                scope.launch {
                                    val list = Api.browse(type = "movie", sort = "top_rated", page = (1..4).random())
                                    pickingRandom = false
                                    if (list.isNotEmpty()) onOpen(list.random()) else toast(ctx, "تعذر اختيار فيلم الآن")
                                }
                            }
                            Chip("🎲 مسلسل", false) {
                                if (pickingRandom) return@Chip
                                pickingRandom = true
                                scope.launch {
                                    val list = Api.browse(type = "tv", sort = "top_rated", page = (1..3).random())
                                    pickingRandom = false
                                    if (list.isNotEmpty()) onOpen(list.random()) else toast(ctx, "تعذر اختيار مسلسل الآن")
                                }
                            }
                        }
                    }
                    Spacer(Modifier.height(10.dp))
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        items(filters.indices.toList()) { idx ->
                            Chip(filters[idx], activeFilter == idx) { activeFilter = idx }
                        }
                    }
                }
            }
            if (activeFilter != 0) {
                if (filterBusy) {
                    item { Text("⏳ جاري تحميل ${filters[activeFilter]}...", style = t(14, color = Mute), modifier = Modifier.padding(18.dp)) }
                } else if (filterItems.isEmpty()) {
                    item { Text("لا توجد نتائج متاحة حالياً.", style = t(14, color = Mute), modifier = Modifier.padding(18.dp)) }
                } else {
                    val chunks = filterItems.chunked(3)
                    items(chunks) { rowItems ->
                        Row(
                            Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            for (it in rowItems) {
                                Box(Modifier.weight(1f), contentAlignment = Alignment.TopCenter) {
                                    PosterCard(it, width = 108.dp) { onOpen(it) }
                                }
                            }
                            repeat(3 - rowItems.size) { Spacer(Modifier.weight(1f)) }
                        }
                    }
                    item {
                        Box(Modifier.padding(horizontal = 18.dp, vertical = 10.dp)) {
                            GhostButton("عرض المزيد", Modifier.fillMaxWidth()) {
                                scope.launch {
                                    val nextPage = filterPage + 1
                                    val more = fetchFilterPage(activeFilter, nextPage)
                                    if (more.isNotEmpty()) {
                                        filterPage = nextPage
                                        val existing = filterItems.map { "${it.type}:${it.id}" }.toHashSet()
                                        filterItems = filterItems + more.filter { existing.add("${it.type}:${it.id}") }
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                if (d.hero.isNotEmpty()) item {
                    Column {
                        HorizontalPager(state = pager, contentPadding = PaddingValues(horizontal = 14.dp), pageSpacing = 12.dp) { i ->
                            val off = abs((pager.currentPage - i) + pager.currentPageOffsetFraction).coerceIn(0f, 1f)
                            Box(
                                Modifier.graphicsLayer {
                                    val sc = 1f - 0.08f * off
                                    scaleX = sc; scaleY = sc
                                    alpha = 1f - 0.45f * off
                                }
                            ) { HeroCard(d.hero[i], onOpen) }
                        }
                        Row(Modifier.fillMaxWidth().padding(top = 12.dp), horizontalArrangement = Arrangement.Center) {
                            for (i in d.hero.indices) Dot(i == pager.currentPage)
                        }
                        Spacer(Modifier.height(10.dp))
                    }
                }
                item(key = "alerts") { AlertsBanner(onOpen) }
                if (Profile.progress.isNotEmpty()) item(key = "continue") { PosterRow("كمّل مشاهدة", Profile.progress, onOpen) }
                if (Profile.myList.isNotEmpty()) item(key = "mylist") { PosterRow("قائمتي", Profile.myList, onOpen) }
                for ((title, list) in d.rows) item(key = title) { PosterRow(title, list, onOpen) }
            }
        }
    }
}

@Composable
fun HeroCard(item: Item, onOpen: (Item) -> Unit) {
    Box(
        Modifier.fillMaxWidth().height(430.dp).clip(RoundedCornerShape(26.dp)).background(Ink3)
            .clickable { onOpen(item) }
    ) {
        AsyncImage(
            model = img(item.poster ?: item.backdrop, "w780"),
            contentDescription = item.title,
            contentScale = ContentScale.Crop,
            modifier = Modifier.fillMaxSize(),
        )
        Scrim(Modifier.fillMaxSize())
        Column(Modifier.align(Alignment.BottomStart).padding(20.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    "مختارات فيلماتي",
                    style = t(12, FontWeight.ExtraBold, Color(0xFF1B1206)),
                    modifier = Modifier.clip(RoundedCornerShape(99.dp)).background(Saffron).padding(horizontal = 10.dp, vertical = 3.dp),
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    (if (item.type == "tv") "مسلسل" else "فيلم") + " · " + item.year + "  ★ " + String.format("%.1f", item.rating),
                    style = t(13, color = Sand),
                )
            }
            Spacer(Modifier.height(8.dp))
            Text(item.title, style = t(34, color = Color.White, family = Kufi), maxLines = 2, overflow = TextOverflow.Ellipsis)
            Spacer(Modifier.height(6.dp))
            Text(item.overview, style = t(14, FontWeight.Normal, Color(0xFFD9CFBD)), maxLines = 3, overflow = TextOverflow.Ellipsis)
            Spacer(Modifier.height(14.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                PrimaryButton("▶ شاهد الآن", Modifier.weight(1f)) { onOpen(item) }
                GhostButton("التفاصيل", Modifier.weight(1f)) { onOpen(item) }
            }
        }
    }
}

@Composable
fun DetailsScreen(
    base: Item,
    onBack: () -> Unit,
    onOpen: (Item) -> Unit,
    onPlay: (Int, Int) -> Unit,
) {
    var detail by remember(base.id) { mutableStateOf<Detail?>(null) }
    var season by remember(base.id) { mutableStateOf(1) }
    var episodes by remember(base.id) { mutableStateOf(1) }
    LaunchedEffect(base.id) { detail = Api.detail(base.type, base.id) }
    LaunchedEffect(base.id, season) {
        if (base.type == "tv") episodes = Api.episodeCount(base.id, season).coerceAtLeast(1)
    }
    val d = detail
    val it0 = d?.item ?: base
    val listScope = rememberCoroutineScope()
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 40.dp)) {
        item {
            Box(Modifier.fillMaxWidth().height(330.dp)) {
                AsyncImage(
                    model = img(it0.backdrop ?: it0.poster, "w1280"),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize(),
                )
                Scrim(Modifier.fillMaxSize())
                Text(
                    "→ رجوع",
                    style = t(15),
                    modifier = Modifier.statusBarsPadding().padding(14.dp).clip(RoundedCornerShape(14.dp))
                        .background(Color(0xAA0C0A08)).clickable { onBack() }.padding(horizontal = 16.dp, vertical = 10.dp),
                )
            }
        }
        item {
            Column(Modifier.padding(horizontal = 18.dp)) {
                Text(it0.title, style = t(32, color = Color.White, family = Kufi))
                Spacer(Modifier.height(6.dp))
                val meta = buildList {
                    add(if (it0.type == "tv") "مسلسل" else "فيلم")
                    if (it0.year.isNotEmpty()) add(it0.year)
                    if (it0.rating > 0) add("★ " + String.format("%.1f", it0.rating))
                    if (d != null && d.runtime > 0) add(d.runtime.toString() + " د")
                    if (d != null && it0.type == "tv") add(d.seasons.toString() + " مواسم")
                }
                Text(meta.joinToString("  ·  "), style = t(14, color = Saffron2))
                if (d != null && d.genres.isNotEmpty()) {
                    Spacer(Modifier.height(4.dp))
                    Text(d.genres.joinToString("، "), style = t(13, FontWeight.Normal, Mute))
                }
                Spacer(Modifier.height(14.dp))
                Text(it0.overview, style = t(15, FontWeight.Normal, Color(0xFFD9CFBD)))
                Spacer(Modifier.height(18.dp))
                PrimaryButton(
                    if (it0.type == "tv") "▶ شاهد الحلقة الأولى" else "▶ شاهد الآن",
                    Modifier.fillMaxWidth(),
                ) { onPlay(season, 1) }
                if (Session.user != null) {
                    Spacer(Modifier.height(10.dp))
                    GhostButton(
                        if (Profile.inList(it0)) "✓ في قائمتي" else "+ قائمتي",
                        Modifier.fillMaxWidth(),
                    ) { listScope.launch { Profile.toggleList(it0) } }
                }
            }
        }
        if (base.type == "tv" && d != null) {
            item {
                SectionTitle("الموسم")
                LazyRow(contentPadding = PaddingValues(horizontal = 18.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    items((1..d.seasons.coerceAtLeast(1)).toList()) { n -> Chip("موسم $n", n == season) { season = n } }
                }
                SectionTitle("الحلقات")
                LazyRow(contentPadding = PaddingValues(horizontal = 18.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    items((1..episodes).toList()) { n -> Chip("حلقة $n", false) { onPlay(season, n) } }
                }
            }
        }
        if (d != null && d.cast.isNotEmpty()) item {
            SectionTitle("طاقم التمثيل")
            LazyRow(contentPadding = PaddingValues(horizontal = 18.dp), horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                items(d.cast) { c ->
                    Column(Modifier.width(84.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        AsyncImage(
                            model = img(c.photo, "w185"),
                            contentDescription = c.name,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier.size(72.dp).clip(CircleShape).background(Ink3),
                        )
                        Spacer(Modifier.height(6.dp))
                        Text(c.name, style = t(12), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(c.role, style = t(11, FontWeight.Normal, Mute), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }
        if (d != null && d.similar.isNotEmpty()) item { PosterRow("أعمال شبه ده", d.similar, onOpen) }
    }
}


@SuppressLint("SetJavaScriptEnabled")
@Composable
fun PlayerScreen(item: Item, season: Int, episode: Int, onBack: () -> Unit) {
    val baseEmbeds = remember(item.id, season, episode) { embedServers(item.type, item.id, season, episode) }
    var resolvedServers by remember(item.id, season, episode) { mutableStateOf<List<PlayableServer>>(emptyList()) }
    var resolvingDirect by remember(item.id, season, episode) { mutableStateOf(true) }
    var pen by remember(item.id, season, episode) { mutableStateOf<Map<String, Int>?>(null) }
    var subTracks by remember(item.id, season, episode) { mutableStateOf<List<SubTrack>>(emptyList()) }
    var activeSub by remember(item.id, season, episode) { mutableStateOf<SubTrack?>(null) }
    var activeVttText by remember(item.id, season, episode) { mutableStateOf("") }
    var subOffset by remember(item.id, season, episode) { mutableStateOf(0f) }
    // The picked server is kept by name: when the direct (⚡/Xtream) servers
    // arrive they are put in front of the list, which used to shift a picked
    // index onto a different server. No pick = first server (⚡ once known).
    var selName by remember(item.id, season, episode) { mutableStateOf<String?>(null) }

    LaunchedEffect(item.id, season, episode) {
        coroutineScope {
            launch { pen = ServerHealth.penalties() }
            launch {
                val tracks = Api.subtitles(item.type, item.id, season, episode)
                subTracks = tracks
                val pref = Session.subLang
                if (pref != "off" && tracks.isNotEmpty()) {
                    activeSub = tracks.firstOrNull { it.langCode.equals(pref, ignoreCase = true) }
                        ?: tracks.firstOrNull { it.langCode == "ar" }
                        ?: tracks.firstOrNull()
                }
            }
            launch {
                val res = Api.resolve(item.type, item.id, season, episode)
                resolvedServers = res
                resolvingDirect = false
            }
        }
    }

    LaunchedEffect(activeSub) {
        val tr = activeSub
        activeVttText = if (tr != null) Api.fetchText(tr.proxyUrl) ?: "" else ""
    }

    val servers = remember(resolvedServers, baseEmbeds, pen) {
        val rankedEmbeds = ServerHealth.rank(baseEmbeds, pen ?: emptyMap()).map {
            PlayableServer(it.name, listOf(ResolvedQuality("HD", it.url)), embed = true, ads = it.ads)
        }
        resolvedServers + rankedEmbeds
    }

    val selServer = selName?.let { n -> servers.indexOfFirst { it.name == n } }?.takeIf { it >= 0 } ?: 0
    val scope = rememberCoroutineScope()
    var selQuality by remember(item.id, season, episode, selServer) { mutableStateOf(0) }
    var embedWebView by remember { mutableStateOf<WebView?>(null) }
    var customView by remember { mutableStateOf<View?>(null) }
    var customCb by remember { mutableStateOf<WebChromeClient.CustomViewCallback?>(null) }
    val ctx = LocalContext.current

    BackHandler(enabled = customView != null) { customCb?.onCustomViewHidden() }

    LaunchedEffect(activeVttText, embedWebView) {
        val wv = embedWebView ?: return@LaunchedEffect
        wv.evaluateJavascript("window.__setSubCues && window.__setSubCues(${JSONObject.quote(activeVttText)})", null)
    }

    LaunchedEffect(subOffset, embedWebView) {
        val wv = embedWebView ?: return@LaunchedEffect
        wv.evaluateJavascript("window.__setSubOffsetVal && window.__setSubOffsetVal($subOffset)", null)
    }

    val currentSrv = servers.getOrNull(selServer)
    val currentQ = currentSrv?.qualities?.getOrNull(selQuality) ?: currentSrv?.qualities?.firstOrNull()

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .statusBarsPadding()
            .navigationBarsPadding()
            .padding(bottom = 28.dp),
    ) {
        Row(Modifier.fillMaxWidth().padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                "→ رجوع",
                style = t(15),
                modifier = Modifier.clip(RoundedCornerShape(14.dp)).background(Ink3).clickable { onBack() }
                    .padding(horizontal = 16.dp, vertical = 10.dp),
            )
            Spacer(Modifier.width(12.dp))
            Text(
                item.title + if (item.type == "tv") " · م$season ح$episode" else "",
                style = t(16),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        Box(Modifier.fillMaxWidth().aspectRatio(16f / 9f).background(Color.Black), contentAlignment = Alignment.Center) {
            if (pen == null || currentSrv == null || currentQ == null) {
                Text("⏳ جاري تجهيز السيرفرات...", style = t(14, color = Mute))
            } else if (!currentSrv.embed) {
                val streamUrl = currentQ.direct ?: currentQ.stream
                val fallbackProxy = if (currentQ.direct != null) currentQ.stream else null
                val isHls = currentQ.hls || streamUrl.contains(".m3u8", ignoreCase = true)
                ExoVideoPlayer(
                    url = streamUrl,
                    isHls = isHls,
                    subtitleUrl = null,
                    subtitleVttText = activeVttText,
                    subOffsetSec = subOffset,
                    fallbackUrl = fallbackProxy,
                    modifier = Modifier.fillMaxSize(),
                )
            } else {
                key(selServer, servers) {
                    val fontRem = when (Session.subSize) {
                        "sm" -> "0.9rem"
                        "lg" -> "1.35rem"
                        else -> "1.1rem"
                    }
                    AndroidView(
                        modifier = Modifier.fillMaxSize(),
                        factory = { c ->
                            WebView(c).apply {
                                setBackgroundColor(android.graphics.Color.BLACK)
                                settings.javaScriptEnabled = true
                                settings.domStorageEnabled = true
                                settings.mediaPlaybackRequiresUserGesture = false
                                settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                                settings.javaScriptCanOpenWindowsAutomatically = false
                                settings.setSupportMultipleWindows(false)
                                // The embed players live in a cross-site iframe, so their
                                // cookies are third-party. Android WebView blocks those by
                                // default (Chrome, where the website plays, does not), which
                                // breaks the players' Cloudflare checks and sessions.
                                CookieManager.getInstance().setAcceptCookie(true)
                                CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
                                // Drop the WebView markers ("; wv", "Version/4.0") so the
                                // embed hosts see the same Chrome they serve on the website.
                                settings.userAgentString = settings.userAgentString
                                    .replace("; wv)", ")")
                                    .replace(Regex(" Version/\\d+(\\.\\d+)*"), "")
                                webViewClient = object : WebViewClient() {
                                    override fun shouldOverrideUrlLoading(view: WebView, req: WebResourceRequest): Boolean =
                                        req.isForMainFrame
                                    override fun shouldInterceptRequest(view: WebView, req: WebResourceRequest): WebResourceResponse? =
                                        if (isAdHost(req.url.host)) WebResourceResponse("text/plain", "utf-8", java.io.ByteArrayInputStream(ByteArray(0))) else null
                                    override fun onPageFinished(view: WebView, url: String?) {
                                        view.evaluateJavascript(
                                            "window.__setSubCues && window.__setSubCues(${JSONObject.quote(activeVttText)});window.__setSubOffsetVal && window.__setSubOffsetVal($subOffset);",
                                            null,
                                        )
                                    }
                                }
                                webChromeClient = object : WebChromeClient() {
                                    override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                                        customView = view
                                        customCb = callback
                                        val act = c as? Activity
                                        (act?.window?.decorView as? ViewGroup)?.addView(view, FrameLayout.LayoutParams(-1, -1))
                                    }
                                    override fun onHideCustomView() {
                                        val act = c as? Activity
                                        customView?.let { (act?.window?.decorView as? ViewGroup)?.removeView(it) }
                                        customView = null
                                        customCb = null
                                    }
                                }
                                val sandbox = if (currentSrv.ads) "" else
                                    "sandbox='allow-scripts allow-same-origin allow-forms allow-presentation'"
                                val html = """
                                    <html><head><meta name='viewport' content='width=device-width,initial-scale=1'>
                                    <style>
                                      body{margin:0;background:#000;overflow:hidden}
                                      iframe{border:0;width:100vw;height:100vh}
                                      #subOv{position:fixed;left:4vw;right:4vw;bottom:64px;text-align:center;pointer-events:none;z-index:2147483647;display:none}
                                      #subTx{display:inline-block;max-width:92%;padding:4px 10px;border-radius:6px;background:rgba(0,0,0,0.8);color:#fff;font:700 $fontRem/1.45 sans-serif;unicode-bidi:plaintext;text-shadow:0 1px 4px #000;white-space:pre-line}
                                    </style></head>
                                    <body>
                                      <iframe id='vf' src='${currentQ.stream}' allowfullscreen allow='autoplay; fullscreen; encrypted-media; picture-in-picture' $sandbox></iframe>
                                      <div id='subOv' dir='rtl'><span id='subTx' dir='auto'></span></div>
                                      <script>
                                        (function(){
                                          var cues=[],t=0,off=0,run=false,sig=false,sigAt=0,last=0,tmr=null;
                                          function ts(s){var p=s.trim().split(':');return p.length===3?(+p[0]*3600+ +p[1]*60+ +p[2]):(p.length===2?(+p[0]*60+ +p[1]):0);}
                                          function parse(v){
                                            var out=[];
                                            String(v||'').replace(/\r/g,'').split(/\n{2,}/).forEach(function(b){
                                              var ls=b.split('\n'),i=-1;
                                              for(var k=0;k<ls.length;k++){if(ls[k].indexOf('-->')>=0){i=k;break;}}
                                              if(i<0)return;
                                              var m=ls[i].match(/(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})/);
                                              if(!m)return;
                                              var txt=ls.slice(i+1).join('\n').replace(/\{\\[^}]*\}/g,'').replace(/<[^>]*>/g,'').replace(/[\u202A-\u202E\u2066-\u2069]/g,'').trim();
                                              if(txt)out.push({a:ts(m[1].replace(',','.')),b:ts(m[2].replace(',','.')) ,txt:txt});
                                            });
                                            return out;
                                          }
                                          function render(){
                                            var ov=document.getElementById('subOv'),tx=document.getElementById('subTx');
                                            var et=Math.max(0,t+off);
                                            var hit=cues.filter(function(c){return et>=c.a&&et<c.b;});
                                            if(hit.length){tx.textContent=hit.map(function(c){return c.txt;}).join('\n');ov.style.display='block';}
                                            else{tx.textContent='';ov.style.display='none';}
                                          }
                                          function tick(){
                                            var n=performance.now();
                                            if(run&&(!sig||n-sigAt<2500))t+=(n-last)/1000;
                                            last=n;render();
                                          }
                                          function setRun(on){
                                            run=!!on;last=performance.now();
                                            if(run&&!tmr)tmr=setInterval(tick,250);
                                            if(!run&&tmr){clearInterval(tmr);tmr=null;}
                                            render();
                                          }
                                          window.__setSubCues=function(v){cues=parse(v);render();};
                                          window.__setSubOffsetVal=function(v){off=Number(v)||0;render();};
                                          window.__toggleSubRun=function(){setRun(!run);};
                                          window.addEventListener('message',function(ev){
                                            var d=ev.data;
                                            if(typeof d==='string'){try{d=JSON.parse(d);}catch(e){return;}}
                                            if(!d||typeof d!=='object')return;
                                            var p=(d.data&&typeof d.data==='object')?d.data:d;
                                            var evn=String(p.event||d.event||'').toLowerCase();
                                            var ct=Number(p.currentTime??p.time??p.seconds??d.currentTime??d.time??d.seconds);
                                            if(!isFinite(ct))return;
                                            var n=performance.now();
                                            if(evn==='pause'||evn==='ended'){sig=true;sigAt=0;t=ct;setRun(false);return;}
                                            if(!evn||['timeupdate','play','playing','seeked','seeking','time','progress'].indexOf(evn)>=0){
                                              sig=true;sigAt=n;t=ct;last=n;if(!run)setRun(true);else render();
                                            }
                                          });
                                          window.addEventListener('blur',function(){
                                            setTimeout(function(){if(document.activeElement&&document.activeElement.id==='vf'&&!sig&&!run&&cues.length)setRun(true);},60);
                                          });
                                        })();
                                      </script>
                                    </body></html>
                                """.trimIndent()
                                loadDataWithBaseURL(BASE, html, "text/html", "utf-8", null)
                                embedWebView = this
                            }
                        },
                        onRelease = {
                            if (embedWebView === it) embedWebView = null
                            it.destroy()
                        },
                    )
                }
            }
        }

        Spacer(Modifier.height(14.dp))
        Row(Modifier.fillMaxWidth().padding(horizontal = 18.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            Text("السيرفر", style = t(16))
            if (resolvingDirect) Text("⏳ جاري البحث عن سيرفرات مباشرة / Xtream...", style = t(12, color = Saffron2))
        }
        Spacer(Modifier.height(8.dp))
        LazyRow(contentPadding = PaddingValues(horizontal = 18.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            items(servers.indices.toList()) { i ->
                val label = if (!servers[i].embed) "⚡ ${servers[i].name}" else servers[i].name
                Chip(label, i == selServer) { selName = servers[i].name; selQuality = 0 }
            }
        }

        if (currentSrv != null && currentSrv.qualities.size > 1) {
            Spacer(Modifier.height(12.dp))
            Text("الجودة", style = t(15), modifier = Modifier.padding(horizontal = 18.dp))
            Spacer(Modifier.height(8.dp))
            LazyRow(contentPadding = PaddingValues(horizontal = 18.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                items(currentSrv.qualities.indices.toList()) { qi ->
                    Chip(currentSrv.qualities[qi].quality, qi == selQuality) { selQuality = qi }
                }
            }
        }

        if (subTracks.isNotEmpty()) {
            Spacer(Modifier.height(14.dp))
            Text("الترجمة (CC)", style = t(15), modifier = Modifier.padding(horizontal = 18.dp))
            Spacer(Modifier.height(8.dp))
            LazyRow(contentPadding = PaddingValues(horizontal = 18.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                item { Chip("بدون ترجمة", activeSub == null) { activeSub = null } }
                items(subTracks, key = { it.id }) { tr ->
                    Chip(tr.label, activeSub?.id == tr.id) { activeSub = tr }
                }
            }
            if (activeSub != null) {
                Spacer(Modifier.height(8.dp))
                LazyRow(contentPadding = PaddingValues(horizontal = 18.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (currentSrv?.embed == true) {
                        item {
                            Chip("⏯ تشغيل/إيقاف", false) {
                                embedWebView?.evaluateJavascript("window.__toggleSubRun && window.__toggleSubRun()", null)
                            }
                        }
                    }
                    item { Chip("-5ث", false) { subOffset -= 5f } }
                    item { Chip("-1ث", false) { subOffset -= 1f } }
                    item { Chip("${if (subOffset > 0) "+" else ""}${String.format(Locale.US, "%.1f", subOffset)}ث", subOffset != 0f) { subOffset = 0f } }
                    item { Chip("+1ث", false) { subOffset += 1f } }
                    item { Chip("+5ث", false) { subOffset += 5f } }
                }
            }
        }

        Spacer(Modifier.height(14.dp))
        Text(
            "لو السيرفر مش شغال أو محجوب في بلدك (مثل الإمارات) اختر سيرفر ⚡ المباشر أو ⚡ سيرفر خاص (Xtream) بالأعلى.",
            style = t(13, FontWeight.Normal, Mute),
            modifier = Modifier.padding(horizontal = 18.dp),
        )
        Spacer(Modifier.height(12.dp))
        Box(
            Modifier.padding(horizontal = 18.dp).clip(RoundedCornerShape(14.dp)).background(Ink3)
                .clickable {
                    val name = currentSrv?.name ?: return@clickable
                    scope.launch {
                        val ok = ServerHealth.report(name)
                        toast(ctx, if (ok) "شكراً، اتسجل البلاغ عن $name." else "تعذر إرسال البلاغ، جرب تاني.")
                    }
                }
                .padding(horizontal = 16.dp, vertical = 10.dp),
        ) { Text("🚩 السيرفر ده مش شغال", style = t(14)) }
    }
}
