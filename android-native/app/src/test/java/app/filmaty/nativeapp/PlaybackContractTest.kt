package app.filmaty.nativeapp

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class PlaybackContractTest {
    private val base = "https://example.invalid"
    private val film = MediaKey("movie", 23, null, null)
    private val episode = MediaKey("tv", 23, 3, 7)
    private val stream = "$base/stream?t=aa.bb"
    private fun server(url: String, name: String = "fixture"): JSONObject =
        JSONObject().put("name", name).put("qualities", JSONArray().put(JSONObject().put("quality","720p").put("stream", url)))
    private fun reply(key: MediaKey = film, vararg options: JSONObject): JSONObject =
        JSONObject().put("resolveVersion", 2).put("ok", true).put("media",
            JSONObject().put("type", key.type).put("id", key.id)
                .put("s", key.season ?: JSONObject.NULL).put("e", key.episode ?: JSONObject.NULL))
            .put("servers", JSONArray(options.toList()))

    @Test fun requestIdentity() {
        assertEquals("type=movie&id=23", film.query())
        assertEquals("type=tv&id=23&s=3&e=7", episode.query())
    }
    @Test fun parsesAuthoritativeOrderedSignedStreamsOnly() {
        val second = "$base/stream?t=cc.dd"
        val r = reply(film,server(stream),server(stream),server(second,"second"))
        assertEquals(listOf(stream,second),(decodeResolution(film,200,r,base) as Resolution.Ready).sources.map { it.stream })
    }
    @Test fun legacyOrWrongMediaFailsClosed() {
        val old = reply(film, server(stream)).apply { remove("resolveVersion") }
        assertSame(Resolution.Offline,decodeResolution(film,200,old,base))
        for (other in listOf(MediaKey("tv",24,3,7),MediaKey("tv",23,2,7),MediaKey("tv",23,3,6),film))
            assertSame(Resolution.Offline,decodeResolution(episode,200,reply(other,server(stream)),base))
        assertSame(Resolution.Offline,decodeResolution(film,200,reply(film,server(stream)).apply { getJSONObject("media").remove("s") },base))
    }
    @Test fun explicitEmptyNeverCreatesServers() {
        val r = reply(film).put("stream",stream)
        assertSame(Resolution.Missing,decodeResolution(film,200,r,base))
        assertSame(Resolution.Missing,decodeResolution(film,404,r.put("ok",false).put("error","not_found"),base))
        assertSame(Resolution.Offline,decodeResolution(film,503,r.put("error","upstream_unavailable"),base))
        assertSame(Resolution.Busy,decodeResolution(film,429,null,base))
        assertSame(Resolution.Offline,decodeResolution(film,200,null,base))
    }
    @Test fun oldEmbedsRawUrlsAndDownloadLinksNeverOpen() {
        val r = reply(episode,server(stream).put("embed",true),server(stream).put("ads",true),
            server("https://media.example.invalid/a.mp4"),server("$base/stream?t=a&dl=1"),
            server("http://example.invalid/stream?t=a"),server("$base/stream?t="),server("$base/stream?t=a#href"),
            server("$base/offer?t=aaa"))
        assertSame(Resolution.Missing,decodeResolution(episode,200,r,base))
    }
    @Test fun savesOnlyRealProgressAndThrottles() {
        val w = WatchSampler()
        assertNull(w.tick(0, false))
        assertNull(w.tick(0, true))
        assertNull(w.tick(0, true))
        assertNull(w.tick(60000, true)) // seek jump, no time invented
        assertFalse(w.advanced)
        assertEquals(61, w.tick(61000, true))
        assertTrue(w.advanced)
        assertNull(w.tick(62000, true))
        assertNull(w.tick(62000, false))
        assertNull(w.tick(80000, true)) // first sample after pause
        assertEquals(81, w.tick(81000, true))
    }
}
