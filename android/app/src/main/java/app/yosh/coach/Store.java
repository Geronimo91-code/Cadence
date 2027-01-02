package app.yosh.coach;

import android.content.Context;
import android.content.SharedPreferences;

/** The widget's key and the last feed it received. Private to the app and left out of backups. */
final class Store {
    private Store() { }
    private static SharedPreferences prefs(Context c) { return c.getSharedPreferences("widget", Context.MODE_PRIVATE); }
    static String key(Context c) { return prefs(c).getString("key", null); }
    static String feed(Context c) { return prefs(c).getString("feed", null); }
    static void connect(Context c, String key) { prefs(c).edit().putString("key", key).remove("feed").apply(); }
    static void saveFeed(Context c, String key, String feed) { if (key.equals(key(c))) prefs(c).edit().putString("feed", feed).apply(); }
    static void forget(Context c, String key) { if (key.equals(key(c))) prefs(c).edit().clear().apply(); }
}
