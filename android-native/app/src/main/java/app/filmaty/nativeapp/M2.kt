package app.filmaty.nativeapp

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

// ---------------------------------------------------------------- session + profile

object Session {
    private var sp: SharedPreferences? = null
    var user by mutableStateOf<String?>(null)
    var pin by mutableStateOf("")
    var guest by mutableStateOf(false)
    var subLang by mutableStateOf("ar")
    var subSize by mutableStateOf("md")
    var lastSeenVersionCode by mutableStateOf(0)

    fun init(ctx: Context) {
        val p = ctx.getSharedPreferences("filmaty", Context.MODE_PRIVATE)
        sp = p
        user = p.getString("user", null)
        pin = p.getString("pin", "") ?: ""
        guest = p.getBoolean("guest", false)
        subLang = p.getString("subLang", "ar") ?: "ar"
        subSize = p.getString("subSize", "md") ?: "md"
        lastSeenVersionCode = p.getInt("lastSeenVer", 0)
    }

    fun markVersionSeen(code: Int) {
        lastSeenVersionCode = code
        sp?.edit()?.putInt("lastSeenVer", code)?.apply()
    }

    fun saveSubPrefs(lang: String, size: String) {
        subLang = lang
        subSize = size
        sp?.edit()?.putString("subLang", lang)?.putString("subSize", size)?.apply()
    }

    fun save(u: String, p: String) {
        sp?.edit()?.putString("user", u)?.putString("pin", p)?.putBoolean("guest", false)?.apply()
        user = u; pin = p; guest = false
    }

    fun skip() {
        sp?.edit()?.putBoolean("guest", true)?.apply()
        guest = true
    }

    fun logout() {
        sp?.edit()?.remove("user")?.remove("pin")?.remove("guest")?.apply()
        user = null; pin = ""; guest = false
        Profile.progress = emptyList()
        Profile.watched = emptySet()
        Profile.myList = emptyList()
    }
}

class LoginResult(val ok: Boolean, val message: String)

object Profile {
    var progress by mutableStateOf(listOf<Item>())
    var myList by mutableStateOf(listOf<Item>())
    var watched by mutableStateOf(setOf<String>())

    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8")

    private suspend fun http(url: String, body: String? = null, pinHeader: String? = null): JSONObject? = withContext(Dispatchers.IO) {
        try {
            val c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = 15000
            c.readTimeout = 25000
            if (!pinHeader.isNullOrEmpty()) c.setRequestProperty("X-Filmaty-Pin", pinHeader)
            if (body != null) {
                c.requestMethod = "POST"
                c.doOutput = true
                c.setRequestProperty("Content-Type", "text/plain")
                c.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            val stream = if (c.responseCode in 200..299) c.inputStream else c.errorStream
            JSONObject(stream.bufferedReader().readText())
        } catch (e: Exception) {
            null
        }
    }

    private fun toItem(o: JSONObject): Item? {
        val type = o.optString("type")
        val id = o.optInt("id")
        if ((type != "movie" && type != "tv") || id <= 0) return null
        val posterRaw = o.optString("poster", "")
        val m = Regex("/t/p/[^/]+(/.*)$").find(posterRaw)
        val path = m?.groupValues?.get(1)
        return Item(id, type, o.optString("title"), "", path, null, "", 0.0)
    }

    private fun mapItems(obj: JSONObject?, sortKey: String): List<Item> {
        if (obj == null) return emptyList()
        val rows = ArrayList<JSONObject>()
        val keys = obj.keys()
        while (keys.hasNext()) obj.optJSONObject(keys.next())?.let { rows.add(it) }
        rows.sortByDescending { it.optLong(sortKey) }
        val seen = HashSet<String>()
        val out = ArrayList<Item>()
        for (r in rows) {
            val it = toItem(r) ?: continue
            if (seen.add(it.type + it.id)) out.add(it)
        }
        return out
    }

    /** Tries to log in (or create the PIN for an unprotected profile). */
    suspend fun login(userRaw: String, pin: String): LoginResult {
        val u = userRaw.trim().lowercase().replace(Regex("\\s+"), "_")
        if (!Regex("^[a-z0-9_.\\-\\u0600-\\u06ff]{2,32}$").matches(u)) return LoginResult(false, "اكتب اسم مستخدم صحيح (حرفين على الأقل).")
        if (!Regex("^\\d{4}$").matches(pin)) return LoginResult(false, "الـ PIN لازم يكون 4 أرقام.")
        val r = http("$BASE/api/profile?u=${enc(u)}", pinHeader = pin) ?: return LoginResult(false, "تعذر الاتصال. تأكد من الإنترنت.")
        if (!r.optBoolean("ok")) return LoginResult(false, "حصل خطأ، جرب تاني.")
        if (r.optBoolean("locked")) {
            return LoginResult(false, if (r.optString("error") == "too_many") "محاولات غلط كتير، جرب بعد ربع ساعة." else "الـ PIN غلط.")
        }
        if (!r.optBoolean("hasPin")) {
            val b = JSONObject().put("username", u).put("setPin", pin)
            val pr = http("$BASE/api/profile", b.toString())
            if (pr == null || !pr.optBoolean("ok")) return LoginResult(false, "تعذر حفظ الـ PIN، جرب تاني.")
        }
        Session.save(u, pin)
        load()
        return LoginResult(true, "")
    }

    suspend fun load() {
        val u = Session.user ?: return
        val r = http("$BASE/api/profile?u=${enc(u)}", pinHeader = Session.pin) ?: return
        if (r.optBoolean("locked")) return
        val p = r.optJSONObject("profile") ?: return
        progress = mapItems(p.optJSONObject("progress"), "updated")
        watched = p.optJSONObject("progress")?.keys()?.asSequence()?.toSet() ?: emptySet()
        myList = mapItems(p.optJSONObject("myList"), "added")
    }

    private fun posterUrl(i: Item): String = if (i.poster != null) IMG + "w500" + i.poster else ""

    suspend fun saveProgress(item: Item, s: Int, e: Int) {
        val u = Session.user ?: return
        val now = System.currentTimeMillis()
        val key = "${item.type}:${item.id}:${if (item.type == "tv") s else 0}:${if (item.type == "tv") e else 0}"
        val entry = JSONObject()
            .put("type", item.type).put("id", item.id)
            .put("s", if (item.type == "tv") s else 0).put("e", if (item.type == "tv") e else 0)
            .put("t", 60).put("d", 0).put("updated", now)
            .put("title", item.title).put("poster", posterUrl(item)).put("kind", item.type)
        val b = JSONObject().put("username", u).put("pin", Session.pin)
            .put("progress", JSONObject().put(key, entry)).put("updatedAt", now)
        http("$BASE/api/profile", b.toString())
        progress = listOf(item) + progress.filter { !(it.type == item.type && it.id == item.id) }
        watched = watched + key
    }

    fun inList(item: Item) = myList.any { it.type == item.type && it.id == item.id }

    suspend fun toggleList(item: Item) {
        val u = Session.user ?: return
        val now = System.currentTimeMillis()
        val key = "${item.type}:${item.id}"
        val b = JSONObject().put("username", u).put("pin", Session.pin).put("updatedAt", now)
        if (inList(item)) {
            b.put("removedMyList", JSONObject().put(key, now))
            myList = myList.filter { !(it.type == item.type && it.id == item.id) }
        } else {
            val e = JSONObject().put("type", item.type).put("id", item.id).put("title", item.title)
                .put("poster", posterUrl(item)).put("kind", item.type).put("added", now)
            b.put("myList", JSONObject().put(key, e))
            myList = listOf(item) + myList
        }
        http("$BASE/api/profile", b.toString())
    }

    suspend fun search(q: String): List<Item> = withContext(Dispatchers.IO) {
        try {
            val c = URL("$BASE/api/search?q=${enc(q)}").openConnection() as HttpURLConnection
            c.connectTimeout = 15000
            c.readTimeout = 25000
            val o = JSONObject(c.inputStream.bufferedReader().readText())
            Api.parseItems(o.optJSONArray("results") ?: JSONArray(), "movie").filter { it.id > 0 }
        } catch (e: Exception) {
            emptyList()
        }
    }
}

// ---------------------------------------------------------------- animation helpers

@Composable
fun Modifier.pressable(onClick: () -> Unit): Modifier {
    var pressed by remember { mutableStateOf(false) }
    val sc by animateFloatAsState(if (pressed) 0.93f else 1f, spring(Spring.DampingRatioMediumBouncy, Spring.StiffnessMedium), label = "press")
    return this
        .graphicsLayer { scaleX = sc; scaleY = sc }
        .pointerInput(Unit) {
            detectTapGestures(onPress = { pressed = true; tryAwaitRelease(); pressed = false }, onTap = { onClick() })
        }
}

@Composable
fun Modifier.reveal(index: Int): Modifier {
    var on by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { delay((index.coerceAtMost(8) * 60).toLong()); on = true }
    val a by animateFloatAsState(if (on) 1f else 0f, tween(450), label = "rv")
    return this.graphicsLayer { alpha = a; translationX = (1f - a) * -60f; scaleX = 0.92f + 0.08f * a; scaleY = 0.92f + 0.08f * a }
}

// ---------------------------------------------------------------- screens

@Composable
fun LoginScreen(onDone: () -> Unit) {
    var user by remember { mutableStateOf("") }
    var pin by remember { mutableStateOf("") }
    var msg by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var go by remember { mutableStateOf(false) }
    LaunchedEffect(go) {
        if (go) {
            busy = true
            val r = Profile.login(user, pin)
            busy = false
            go = false
            if (r.ok) onDone() else msg = r.message
        }
    }
    Column(
        Modifier.fillMaxSize().background(Ink).statusBarsPadding().navigationBarsPadding().padding(24.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Text("فيلماتي", style = t(44, color = Saffron, family = Kufi), modifier = Modifier.fillMaxWidth().reveal(0), textAlign = TextAlign.Center)
        Spacer(Modifier.height(6.dp))
        Text(
            "اكتب اسمك وPIN من 4 أرقام مرة واحدة بس، وتقدمك وقائمتك بيفضلوا معاك.",
            style = t(14, FontWeight.Normal, Mute), textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth().reveal(1),
        )
        Spacer(Modifier.height(26.dp))
        FieldBox(Modifier.reveal(2)) {
            BasicTextField(
                value = user, onValueChange = { user = it.take(32); msg = "" }, singleLine = true,
                textStyle = t(18, color = Color.White), cursorBrush = SolidColor(Saffron),
                modifier = Modifier.fillMaxWidth(),
                decorationBox = { inner -> Box(Modifier.fillMaxWidth()) { if (user.isEmpty()) Text("اسم المستخدم (مثال: megoo)", style = t(16, FontWeight.Normal, Mute)); inner() } },
            )
        }
        Spacer(Modifier.height(12.dp))
        FieldBox(Modifier.reveal(3)) {
            BasicTextField(
                value = pin, onValueChange = { v -> pin = v.filter { it.isDigit() }.take(4); msg = "" }, singleLine = true,
                textStyle = t(22, color = Color.White).copy(textAlign = TextAlign.Center, letterSpacing = 10.sp),
                cursorBrush = SolidColor(Saffron),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
                visualTransformation = PasswordVisualTransformation(),
                modifier = Modifier.fillMaxWidth(),
                decorationBox = { inner -> Box(Modifier.fillMaxWidth()) { if (pin.isEmpty()) Text("PIN (4 أرقام)", style = t(16, FontWeight.Normal, Mute), modifier = Modifier.fillMaxWidth(), textAlign = TextAlign.Center); inner() } },
            )
        }
        if (msg.isNotEmpty()) {
            Spacer(Modifier.height(10.dp))
            Text(msg, style = t(13, color = Color(0xFFFF8A7A)), modifier = Modifier.fillMaxWidth(), textAlign = TextAlign.Center)
        }
        Spacer(Modifier.height(18.dp))
        PrimaryButton(if (busy) "جاري الدخول..." else "دخول وحفظ التقدم", Modifier.fillMaxWidth().reveal(4)) { if (!busy) go = true }
        Spacer(Modifier.height(10.dp))
        GhostButton("تصفح كزائر", Modifier.fillMaxWidth().reveal(5)) { Session.skip(); onDone() }
    }
}

@Composable
fun FieldBox(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Box(
        modifier.fillMaxWidth().height(58.dp).clip(RoundedCornerShape(16.dp)).background(Ink3)
            .border(BorderStroke(1.dp, Line), RoundedCornerShape(16.dp)).padding(horizontal = 16.dp),
        contentAlignment = Alignment.CenterStart,
    ) { content() }
}

@Composable
fun SearchScreen(onOpen: (Item) -> Unit) {
    var q by remember { mutableStateOf("") }
    var results by remember { mutableStateOf(listOf<Item>()) }
    var busy by remember { mutableStateOf(false) }
    LaunchedEffect(q) {
        if (q.trim().length < 2) { results = emptyList(); busy = false; return@LaunchedEffect }
        busy = true
        delay(450)
        results = Profile.search(q.trim())
        busy = false
    }
    Column(Modifier.fillMaxSize().statusBarsPadding()) {
        Text("بحث", style = t(30, color = Saffron, family = Kufi), modifier = Modifier.padding(18.dp, 12.dp, 18.dp, 8.dp))
        FieldBox(Modifier.padding(horizontal = 18.dp)) {
            BasicTextField(
                value = q, onValueChange = { q = it }, singleLine = true,
                textStyle = t(18, color = Color.White), cursorBrush = SolidColor(Saffron),
                modifier = Modifier.fillMaxWidth(),
                decorationBox = { inner -> Box(Modifier.fillMaxWidth()) { if (q.isEmpty()) Text("ابحث عن فيلم أو مسلسل", style = t(16, FontWeight.Normal, Mute)); inner() } },
            )
        }
        Spacer(Modifier.height(10.dp))
        if (busy) Text("جاري البحث...", style = t(14, FontWeight.Normal, Mute), modifier = Modifier.padding(18.dp))
        else if (q.trim().length >= 2 && results.isEmpty()) Text("مفيش نتائج.", style = t(14, FontWeight.Normal, Mute), modifier = Modifier.padding(18.dp))
        PosterGrid(results, onOpen)
    }
}

@Composable
fun PosterGrid(list: List<Item>, onOpen: (Item) -> Unit) {
    LazyVerticalGrid(
        columns = GridCells.Adaptive(112.dp),
        contentPadding = PaddingValues(start = 18.dp, end = 18.dp, bottom = 110.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
        modifier = Modifier.fillMaxSize(),
    ) {
        items(list, key = { it.type + it.id }) { PosterCard(it, width = 112.dp) { onOpen(it) } }
    }
}

@Composable
fun MyListScreen(onOpen: (Item) -> Unit) {
    Column(Modifier.fillMaxSize().statusBarsPadding()) {
        Text("قائمتي", style = t(30, color = Saffron, family = Kufi), modifier = Modifier.padding(18.dp, 12.dp, 18.dp, 8.dp))
        if (Session.user == null) {
            Text("سجّل دخولك من تبويب حسابي عشان قائمتك تتحفظ.", style = t(14, FontWeight.Normal, Mute), modifier = Modifier.padding(18.dp))
        } else if (Profile.myList.isEmpty()) {
            Text("القائمة فاضية. افتح أي فيلم أو مسلسل واضغط \"+ قائمتي\".", style = t(14, FontWeight.Normal, Mute), modifier = Modifier.padding(18.dp))
        }
        PosterGrid(Profile.myList, onOpen)
    }
}

@Composable
fun AccountScreen(onLogin: () -> Unit) {
    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .statusBarsPadding()
            .padding(start = 18.dp, end = 18.dp, top = 18.dp, bottom = 120.dp),
    ) {
        Text("حسابي والإعدادات", style = t(28, color = Saffron, family = Kufi))
        Spacer(Modifier.height(14.dp))
        val u = Session.user
        if (u == null) {
            Text("إنت بتتصفح كزائر. سجّل دخولك عشان تتحفظ المشاهدة والقائمة.", style = t(14, FontWeight.Normal, Mute))
            Spacer(Modifier.height(12.dp))
            PrimaryButton("دخول", Modifier.fillMaxWidth()) { onLogin() }
        } else {
            Text(u, style = t(24, color = Color.White))
            Spacer(Modifier.height(4.dp))
            Text("تقدمك وقائمتك متزامنين مع الموقع والتطبيقات.", style = t(13, FontWeight.Normal, Mute))
            Spacer(Modifier.height(12.dp))
            GhostButton("تسجيل خروج", Modifier.fillMaxWidth()) { Session.logout(); onLogin() }
        }
        Spacer(Modifier.height(16.dp))
        SettingsAndAdminSection()
    }
}

@Composable
fun BottomBar(tab: Int, onTab: (Int) -> Unit, modifier: Modifier = Modifier) {
    val labels = listOf("الرئيسية", "المباريات", "بحث", "قائمتي", "حسابي")
    val icons = listOf("⌂", "⚽", "⌕", "★", "⚙")
    Row(
        modifier.navigationBarsPadding().padding(14.dp).fillMaxWidth().clip(RoundedCornerShape(26.dp))
            .background(Color(0xF015110D)).border(BorderStroke(1.dp, Line), RoundedCornerShape(26.dp)).padding(6.dp),
        horizontalArrangement = Arrangement.SpaceAround,
    ) {
        for (i in labels.indices) {
            val on = tab == i
            val bg by animateColorAsState(if (on) Saffron else Color.Transparent, tween(250), label = "bg")
            val fg by animateColorAsState(if (on) Color(0xFF1B1206) else Mute, tween(250), label = "fg")
            val sc by animateFloatAsState(if (on) 1.06f else 1f, spring(Spring.DampingRatioMediumBouncy), label = "sc")
            Column(
                Modifier.weight(1f).graphicsLayer { scaleX = sc; scaleY = sc }.clip(RoundedCornerShape(20.dp)).background(bg)
                    .clickable { onTab(i) }.padding(vertical = 8.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text(icons[i], style = t(18, color = fg))
                Text(labels[i], style = t(10, FontWeight.ExtraBold, fg))
            }
        }
    }
}
