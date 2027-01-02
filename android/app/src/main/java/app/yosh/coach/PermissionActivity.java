package app.yosh.coach;

import android.app.Activity;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.os.Messenger;
import android.content.pm.PackageManager;

/** Shows Android's own "allow notifications" question when the site asks for it, and tells the browser the answer. */
public class PermissionActivity extends Activity {
    private static final String PERMISSION = "android.permission.POST_NOTIFICATIONS";
    private String channel;
    private Messenger messenger;

    @Override @SuppressWarnings("deprecation") protected void onCreate(Bundle state) {
        super.onCreate(state);
        channel = getIntent().getStringExtra("notificationChannelName");
        messenger = getIntent().getParcelableExtra("messenger");
        if (channel == null || messenger == null) { finish(); return; }
        if (Build.VERSION.SDK_INT >= 33) { requestPermissions(new String[]{PERMISSION}, 0); return; }
        reply(DelegationService.enabled(this, channel));
        finish();
    }

    @Override public void onRequestPermissionsResult(int code, String[] names, int[] results) {
        boolean ok = false;
        for (int i = 0; i < names.length; i++) if (PERMISSION.equals(names[i])) {
            DelegationService.markAsked(this);
            ok = results.length > i && results[i] == PackageManager.PERMISSION_GRANTED;
        }
        reply(ok || DelegationService.enabled(this, channel));
        finish();
    }

    private void reply(boolean ok) {
        Bundle b = new Bundle();
        b.putInt("permissionStatus", ok ? DelegationService.ALLOW : DelegationService.BLOCK);
        Message m = Message.obtain();
        m.setData(b);
        try { messenger.send(m); } catch (Exception e) { /* the browser went away */ }
    }
}
