package app.yosh.coach;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.graphics.BitmapFactory;
import android.os.Binder;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Parcel;
import android.os.RemoteException;
import java.util.Locale;

/**
 * The browser hands the site's notifications to this service, so they arrive as Yosh's and not the browser's.
 * Speaks ITrustedWebActivityService by hand (the app has no androidx); same behaviour as store version 6.
 */
public class DelegationService extends Service {
    static final int ALLOW = 0, BLOCK = 1, ASK = 2;
    private static final String P = "android.support.customtabs.trusted.";
    private static final String DESCRIPTOR = P + "ITrustedWebActivityService";
    // transaction code = the AIDL method id + 1
    private static final int NOTIFY = 2, CANCEL = 3, ICON_ID = 4, ACTIVE = 5, ENABLED = 6, ICON_BITMAP = 7, EXTRA_COMMAND = 9;
    private static final int INTERFACE_VERSION = 16777214; // what version 6 answered to

    private int verifiedUid = -1;

    private final Binder binder = new Binder() {
        @Override @SuppressWarnings("deprecation")
        protected boolean onTransact(int code, Parcel data, Parcel reply, int flags) throws RemoteException {
            if (code == INTERFACE_TRANSACTION) { reply.writeString(DESCRIPTOR); return true; }
            if (code == INTERFACE_VERSION) { data.enforceInterface(DESCRIPTOR); reply.writeNoException(); reply.writeInt(1); return true; }
            if (code != NOTIFY && code != CANCEL && code != ICON_ID && code != ACTIVE && code != ENABLED && code != ICON_BITMAP && code != EXTRA_COMMAND)
                return super.onTransact(code, data, reply, flags);
            data.enforceInterface(DESCRIPTOR);
            checkCaller();
            switch (code) {
                case NOTIFY: {
                    Bundle a = read(data);
                    write(reply, success(a != null && show(a.getString(P + "PLATFORM_TAG"), a.getInt(P + "PLATFORM_ID"),
                            (Notification) a.getParcelable(P + "NOTIFICATION"), a.getString(P + "CHANNEL_NAME"))));
                    break;
                }
                case CANCEL: {
                    Bundle a = read(data);
                    if (a != null) nm(DelegationService.this).cancel(a.getString(P + "PLATFORM_TAG"), a.getInt(P + "PLATFORM_ID"));
                    reply.writeNoException();
                    break;
                }
                case ICON_ID: reply.writeNoException(); reply.writeInt(R.drawable.ic_stat_yosh); break;
                case ACTIVE: {
                    Bundle b = new Bundle();
                    b.putParcelableArray(P + "ACTIVE_NOTIFICATIONS", nm(DelegationService.this).getActiveNotifications());
                    write(reply, b);
                    break;
                }
                case ENABLED: {
                    Bundle a = read(data);
                    String channel = a == null ? null : a.getString(P + "CHANNEL_NAME");
                    write(reply, success(channel != null && enabled(DelegationService.this, channel)));
                    break;
                }
                case ICON_BITMAP: {
                    Bundle b = new Bundle();
                    b.putParcelable(P + "SMALL_ICON_BITMAP", BitmapFactory.decodeResource(getResources(), R.drawable.ic_stat_yosh));
                    write(reply, b);
                    break;
                }
                default: {
                    String name = data.readString();
                    Bundle a = read(data);
                    write(reply, command(name, a));
                }
            }
            return true;
        }
    };

    @Override public IBinder onBind(Intent intent) { return binder; }

    /** Only the browser that Yosh itself opened may post notifications in its name. */
    private void checkCaller() {
        int uid = Binder.getCallingUid();
        if (uid == verifiedUid) return;
        String browser = prefs(this).getString("provider", null);
        String[] packages = getPackageManager().getPackagesForUid(uid);
        if (browser != null && packages != null) for (String p : packages) if (browser.equals(p)) { verifiedUid = uid; return; }
        throw new SecurityException("Caller is not the verified Trusted Web Activity provider.");
    }

    static android.content.SharedPreferences prefs(Context c) { return c.getSharedPreferences("yosh", MODE_PRIVATE); }
    static void markAsked(Context c) { prefs(c).edit().putBoolean("askedNotifications", true).apply(); }
    private static NotificationManager nm(Context c) { return (NotificationManager) c.getSystemService(NOTIFICATION_SERVICE); }
    private static String channelId(String name) { return name.toLowerCase(Locale.ROOT).replace(' ', '_') + "_channel_id"; }

    static boolean enabled(Context c, String channel) {
        if (!nm(c).areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT < 26) return true;
        NotificationChannel ch = nm(c).getNotificationChannel(channelId(channel));
        return ch == null || ch.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    private boolean show(String tag, int id, Notification n, String channel) {
        if (n == null || channel == null || !nm(this).areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= 26) {
            nm(this).createNotificationChannel(new NotificationChannel(channelId(channel), channel, NotificationManager.IMPORTANCE_DEFAULT));
            if (!enabled(this, channel)) return false;
            n = Notification.Builder.recoverBuilder(this, n).setChannelId(channelId(channel)).build();
        }
        nm(this).notify(tag, id, n);
        return true;
    }

    private Bundle command(String name, Bundle args) {
        Bundle out = new Bundle();
        out.putBoolean("success", false);
        String channel = args == null ? null : args.getString("notificationChannelName");
        if (channel == null || channel.isEmpty()) return out;
        if ("checkNotificationPermission".equals(name)) {
            out.putInt("permissionStatus", enabled(this, channel) ? ALLOW : prefs(this).getBoolean("askedNotifications", false) ? BLOCK : ASK);
            out.putBoolean("success", true);
        } else if ("getNotificationPermissionRequestPendingIntent".equals(name)) {
            Intent i = new Intent(getApplicationContext(), PermissionActivity.class).putExtra("notificationChannelName", channel);
            // mutable: the browser adds the messenger that gets the answer
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            out.putParcelable("notificationPermissionRequestPendingIntent", PendingIntent.getActivity(getApplicationContext(), 0, i, flags));
            out.putBoolean("success", true);
        }
        return out;
    }

    private static Bundle success(boolean ok) { Bundle b = new Bundle(); b.putBoolean(P + "NOTIFICATION_SUCCESS", ok); return b; }
    private static Bundle read(Parcel p) { return p.readInt() != 0 ? Bundle.CREATOR.createFromParcel(p) : null; }
    private static void write(Parcel p, Bundle b) { p.writeNoException(); p.writeInt(1); b.writeToParcel(p, android.os.Parcelable.PARCELABLE_WRITE_RETURN_VALUE); }
}
