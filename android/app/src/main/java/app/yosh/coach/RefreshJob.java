package app.yosh.coach;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import org.json.JSONObject;

/** Fetches the feed once there is a connection, then redraws the widgets. */
public class RefreshJob extends JobService {
    private static final int ID = 1;
    private static final int MAX_BYTES = 128 * 1024;

    static void now(Context c) {
        if (Store.key(c) == null) return;
        try {
            JobScheduler js = (JobScheduler) c.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            js.schedule(new JobInfo.Builder(ID, new ComponentName(c, RefreshJob.class)).setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).build());
        } catch (RuntimeException e) { /* the next update tries again */ }
    }

    @Override public boolean onStartJob(JobParameters params) {
        new Thread(() -> {
            try { fetch(); } catch (Exception e) { /* keep showing what we have */ }
            TodayWidget.drawAll(this);
            jobFinished(params, false);
        }).start();
        return true;
    }
    @Override public boolean onStopJob(JobParameters params) { return true; }

    private void fetch() throws Exception {
        String key = Store.key(this);
        if (key == null) return;
        HttpURLConnection con = (HttpURLConnection) new URL(BuildConfig.ORIGIN + "/api/calendar?widget=1").openConnection();
        try {
            con.setInstanceFollowRedirects(false); // the key only ever goes to our own site
            con.setConnectTimeout(15000); con.setReadTimeout(20000);
            con.setRequestProperty("Authorization", "Bearer " + key);
            int code = con.getResponseCode();
            if (code == 403) { Store.forget(this, key); return; } // switched off in Yosh
            if (code != 200) return;
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            try (InputStream in = con.getInputStream()) {
                byte[] buf = new byte[8192];
                for (int n; (n = in.read(buf)) > 0; ) { out.write(buf, 0, n); if (out.size() > MAX_BYTES) return; }
            }
            String body = out.toString("UTF-8");
            if (new JSONObject(body).getInt("v") == 1) Store.saveFeed(this, key, body);
        } finally { con.disconnect(); }
    }
}
