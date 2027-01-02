package app.yosh.coach;

import android.app.Activity;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.widget.Toast;

/** Receives the widget key from the signed-in site, then offers to place the widget if there is none yet. */
public class ConnectActivity extends Activity {
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        Uri u = getIntent() == null ? null : getIntent().getData();
        String key = u == null || !u.isHierarchical() ? null : u.getQueryParameter("k");
        if (key != null && key.matches("[A-Za-z0-9_-]{1,128}\\.[a-f0-9]{32,64}")) {
            Store.connect(this, key);
            TodayWidget.drawAll(this);
            RefreshJob.now(this);
            Toast.makeText(this, R.string.connected, Toast.LENGTH_LONG).show();
            if (Build.VERSION.SDK_INT >= 26) {
                AppWidgetManager m = getSystemService(AppWidgetManager.class);
                ComponentName me = new ComponentName(this, TodayWidget.class);
                if (m != null && m.getAppWidgetIds(me).length == 0 && m.isRequestPinAppWidgetSupported()) m.requestPinAppWidget(me, null, null);
            }
        }
        finish();
    }
}
