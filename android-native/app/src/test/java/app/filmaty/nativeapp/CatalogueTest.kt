package app.filmaty.nativeapp

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class CatalogueTest {
    @Test fun distinguishServiceFailureFromAnEmptySearch() {
        assertNull(Api.parseSearch(503, JSONObject().put("ok", false)))
        assertNull(Api.parseSearch(429, null))
        assertNull(Api.parseSearch(200, JSONObject().put("ok", true)))
        val empty = Api.parseSearch(200, JSONObject().put("ok", true).put("results", JSONArray()))
        assertTrue(empty!!.items.isEmpty())
        assertTrue(empty.unlinkedTitles.isEmpty())
    }

    @Test fun unlinkedProviderMetadataIsVisibleButCannotBePlayed() {
        val o = JSONObject().put("ok",true).put("results", JSONArray()
            .put(JSONObject().put("id", 19).put("media_type", "tv").put("name", "fixture show"))
            .put(JSONObject().put("id", JSONObject.NULL).put("catalog_only",true).put("title","unlinked fixture"))
            .put(JSONObject().put("id", JSONObject.NULL).put("title","old unverified placeholder")))
        val info = Api.parseSearch(200,o)!!
        assertEquals(listOf(19),info.items.map { it.id })
        assertEquals(listOf("unlinked fixture"),info.unlinkedTitles)
    }
}
