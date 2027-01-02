package app.yosh.coach;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.widget.RemoteViews;
import java.text.SimpleDateFormat;
import java.util.Calendar;
import java.util.Date;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONObject;

/** Home-screen widget: today's session and the next meal. */
public class TodayWidget extends AppWidgetProvider {
    static final String REFRESH = "app.yosh.coach.REFRESH";
    private static final int MEAL_DP = 150, ROOMY_DP = 190; // heights at which the meal fits, and fits next to a two-line title
    private static final int MEAL_GRACE_MIN = 60; // an unticked meal stays "next" for an hour past its time

    @Override public void onUpdate(Context c, AppWidgetManager m, int[] ids) { drawAll(c); RefreshJob.now(c); }
    @Override public void onAppWidgetOptionsChanged(Context c, AppWidgetManager m, int id, Bundle o) { draw(c, m, id); }
    @Override public void onReceive(Context c, Intent i) {
        if (REFRESH.equals(i.getAction())) { drawAll(c); RefreshJob.now(c); } else super.onReceive(c, i);
    }

    static void drawAll(Context c) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        if (m == null) return;
        for (int id : m.getAppWidgetIds(new ComponentName(c, TodayWidget.class))) draw(c, m, id);
    }
    private static void draw(Context c, AppWidgetManager m, int id) {
        int h = m.getAppWidgetOptions(id).getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 0);
        m.updateAppWidget(id, render(c, Store.key(c) != null, Store.feed(c), new Date(), h == 0 ? 160 : h));
    }

    /** Everything on the widget is decided here, so it can be drawn outside a launcher too. */
    static RemoteViews render(Context c, boolean connected, String feed, Date now, int heightDp) {
        RemoteViews v = new RemoteViews(c.getPackageName(), R.layout.today_widget);
        v.setInt(R.id.title, "setMaxLines", heightDp < 115 ? 1 : 2);
        v.setViewVisibility(R.id.chip, View.GONE);
        v.setViewVisibility(R.id.meal, View.GONE);
        v.setViewVisibility(R.id.refresh, connected ? View.VISIBLE : View.GONE);
        v.setOnClickPendingIntent(R.id.refresh, PendingIntent.getBroadcast(c, 1, new Intent(c, TodayWidget.class).setAction(REFRESH), flags()));
        v.setOnClickPendingIntent(R.id.root, open(c, null));
        v.setTextViewText(R.id.kicker, c.getString(R.string.app_name));
        v.setTextViewText(R.id.title, c.getString(connected ? R.string.loading : R.string.connect_title));
        v.setTextViewText(R.id.sub, connected ? "" : c.getString(R.string.connect_sub));
        if (!connected || feed == null) return v;
        try { fill(c, v, new JSONObject(feed), now, heightDp); }
        catch (Exception e) { v.setTextViewText(R.id.title, c.getString(R.string.stale)); v.setTextViewText(R.id.sub, ""); }
        return v;
    }

    private static void fill(Context c, RemoteViews v, JSONObject feed, Date now, int heightDp) throws Exception {
        JSONObject w = feed.getJSONObject("words");
        String date = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(now);
        JSONObject day = null; JSONArray days = feed.getJSONArray("days");
        for (int i = 0; i < days.length(); i++) if (date.equals(days.getJSONObject(i).getString("date"))) day = days.getJSONObject(i);
        if (day == null) { v.setTextViewText(R.id.title, c.getString(R.string.stale)); return; } // nothing recent enough to show as today

        String today = w.getString("today");
        JSONArray sessions = day.getJSONArray("sessions");
        if (sessions.length() == 0) {
            boolean none = "none".equals(day.getString("state"));
            v.setTextViewText(R.id.kicker, today);
            v.setTextViewText(R.id.title, w.getString(none ? "none" : "rest"));
            v.setTextViewText(R.id.sub, w.getString(none ? "noneSub" : "restSub"));
        } else {
            JSONObject s = sessions.getJSONObject(sessions.length() - 1);
            for (int i = 0; i < sessions.length(); i++) if (sessions.getJSONObject(i).getString("status").isEmpty()) { s = sessions.getJSONObject(i); break; }
            String time = s.getString("time"), status = s.getString("status");
            int min = s.optInt("min");
            v.setTextViewText(R.id.kicker, time.isEmpty() ? today : today + " · " + time);
            v.setTextViewText(R.id.title, s.getString("title"));
            v.setTextViewText(R.id.sub, (min > 0 ? min + " " + w.getString("min") : "") + (sessions.length() > 1 ? (min > 0 ? " · " : "") + (indexOf(sessions, s) + 1) + "/" + sessions.length() : ""));
            if (!status.isEmpty()) {
                boolean skipped = "skipped".equals(status);
                v.setViewVisibility(R.id.chip, View.VISIBLE);
                v.setTextViewText(R.id.chip, (skipped ? "" : "✓ ") + w.getString(skipped ? "skipped" : "partial".equals(status) ? "part" : "done"));
            }
            v.setOnClickPendingIntent(R.id.root, open(c, s.getString("open")));
        }

        JSONArray meals = day.getJSONArray("meals");
        if (heightDp < MEAL_DP || meals.length() == 0) return;
        Calendar cal = Calendar.getInstance(); cal.setTime(now);
        int clock = cal.get(Calendar.HOUR_OF_DAY) * 60 + cal.get(Calendar.MINUTE);
        JSONObject next = null; boolean allEaten = true;
        for (int i = 0; i < meals.length(); i++) {
            JSONObject m = meals.getJSONObject(i);
            if (m.getBoolean("eaten")) continue;
            allEaten = false;
            if (next == null && minutes(m.getString("time"), 24 * 60) + MEAL_GRACE_MIN >= clock) next = m;
        }
        if (next == null && !allEaten) return; // late in the day with unticked meals: say nothing rather than something wrong
        v.setViewVisibility(R.id.meal, View.VISIBLE);
        if (heightDp < ROOMY_DP) v.setInt(R.id.title, "setMaxLines", 1);
        if (next == null) { v.setTextViewText(R.id.meal_kicker, "✓"); v.setTextViewText(R.id.meal_name, w.getString("mealsDone")); return; }
        String t = next.getString("time");
        v.setTextViewText(R.id.meal_kicker, t.isEmpty() ? w.getString("meal") : w.getString("meal") + " · " + t);
        v.setTextViewText(R.id.meal_name, next.getString("name"));
    }

    private static int indexOf(JSONArray a, JSONObject o) { for (int i = 0; i < a.length(); i++) if (a.opt(i) == o) return i; return 0; }
    private static int minutes(String hhmm, int or) {
        try { return Integer.parseInt(hhmm.substring(0, 2)) * 60 + Integer.parseInt(hhmm.substring(3, 5)); } catch (RuntimeException e) { return or; }
    }
    private static int flags() { return PendingIntent.FLAG_UPDATE_CURRENT | (android.os.Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0); }
    private static PendingIntent open(Context c, String path) {
        Intent i = new Intent(c, LauncherActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (path != null && path.startsWith("/?")) i.setAction(Intent.ACTION_VIEW).setData(Uri.parse(BuildConfig.ORIGIN + path));
        return PendingIntent.getActivity(c, 0, i, flags());
    }
}
