package app.yosh.coach;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Binder;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Parcel;
import java.util.List;

/** Opens Yosh full screen in the phone's browser as a Trusted Web Activity. */
public class LauncherActivity extends Activity implements ServiceConnection {
    private static final String CT_SERVICE = "android.support.customtabs.action.CustomTabsService";
    private static final String CT_DESCRIPTOR = "android.support.customtabs.ICustomTabsService";
    private static final int YELLOW = 0xFFFFC531;
    private static final int INK = 0xFF17181A;
    private static final int WARMUP = 2, NEW_SESSION = 3; // ICustomTabsService transaction codes
    private static final String[] PREFERRED = {"com.android.chrome", "com.chrome.beta", "com.chrome.dev",
            "com.sec.android.app.sbrowser", "com.microsoft.emmx", "com.brave.browser", "org.mozilla.firefox"};

    private final Binder callback = new Binder();
    private final Handler handler = new Handler(Looper.getMainLooper());
    private String browser;
    private boolean bound, launched;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        RefreshJob.now(this);
        browser = pickBrowser();
        if (browser == null) { openPlain(); return; }
        try { bound = bindService(new Intent(CT_SERVICE).setPackage(browser), this, Context.BIND_AUTO_CREATE); }
        catch (RuntimeException e) { bound = false; }
        if (!bound) { launch(false); return; }
        handler.postDelayed(() -> launch(false), 3000); // the browser never answered
    }

    @Override public void onServiceConnected(ComponentName name, IBinder service) {
        boolean ok = false;
        try { call(service, WARMUP, true); ok = call(service, NEW_SESSION, false); } catch (Exception e) { /* plain custom tab */ }
        launch(ok);
    }
    @Override public void onServiceDisconnected(ComponentName name) { }

    private boolean call(IBinder service, int code, boolean warmup) throws android.os.RemoteException {
        Parcel data = Parcel.obtain(), reply = Parcel.obtain();
        try {
            data.writeInterfaceToken(CT_DESCRIPTOR);
            if (warmup) data.writeLong(0); else data.writeStrongBinder(callback);
            service.transact(code, data, reply, 0);
            reply.readException();
            return reply.readInt() != 0;
        } finally { data.recycle(); reply.recycle(); }
    }

    private void launch(boolean session) {
        if (launched) return;
        launched = true;
        handler.removeCallbacksAndMessages(null);
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, target()).setPackage(browser);
            Bundle b = new Bundle();
            b.putBinder("android.support.customtabs.extra.SESSION", session ? callback : null);
            i.putExtras(b);
            i.putExtra("android.support.customtabs.extra.LAUNCH_AS_TRUSTED_WEB_ACTIVITY", true);
            i.putExtra("android.support.customtabs.extra.TOOLBAR_COLOR", YELLOW);
            i.putExtra("androidx.browser.customtabs.extra.NAVIGATION_BAR_COLOR", INK);
            i.putExtra("androidx.browser.customtabs.extra.SHARE_STATE", 2);
            i.putExtra("android.support.customtabs.extra.TITLE_VISIBILITY", 0);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
            finish();
        } catch (RuntimeException e) { openPlain(); }
    }

    private void openPlain() {
        launched = true;
        try { startActivity(new Intent(Intent.ACTION_VIEW, target()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); } catch (RuntimeException e) { /* no browser at all */ }
        finish();
    }

    /** A link into the site is opened as it is; anything else opens the start page and says which app version asked. */
    private Uri target() {
        Uri u = getIntent() == null ? null : getIntent().getData();
        if (u != null && BuildConfig.ORIGIN.equals(u.getScheme() + "://" + u.getHost())) return u;
        return Uri.parse(BuildConfig.ORIGIN + "/?source=android&app=" + BuildConfig.VERSION_CODE);
    }

    private String pickBrowser() {
        PackageManager pm = getPackageManager();
        Intent web = new Intent(Intent.ACTION_VIEW, Uri.parse(BuildConfig.ORIGIN));
        List<ResolveInfo> all = pm.queryIntentActivities(web, 0);
        List<ResolveInfo> services = pm.queryIntentServices(new Intent(CT_SERVICE), 0);
        ResolveInfo def = pm.resolveActivity(web, PackageManager.MATCH_DEFAULT_ONLY);
        if (def != null && def.activityInfo != null && hasService(services, def.activityInfo.packageName)) return def.activityInfo.packageName;
        for (String p : PREFERRED) if (hasService(services, p)) return p;
        for (ResolveInfo r : all) if (r.activityInfo != null && hasService(services, r.activityInfo.packageName)) return r.activityInfo.packageName;
        return null;
    }
    private static boolean hasService(List<ResolveInfo> list, String pkg) {
        if (list == null || pkg == null) return false;
        for (ResolveInfo r : list) if (r.serviceInfo != null && pkg.equals(r.serviceInfo.packageName)) return true;
        return false;
    }

    @Override protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        if (bound) { try { unbindService(this); } catch (RuntimeException e) { /* already gone */ } bound = false; }
        super.onDestroy();
    }
}
