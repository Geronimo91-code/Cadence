package app.yosh.coach;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/** Debug builds only: draws the widget in every state, for screenshots. */
public class PreviewActivity extends Activity {
    private static final String WORDS = "{'today':'Bugün','rest':'Dinlenme günü','restSub':'İyi toparlan','done':'Yapıldı','meal':'Sıradaki öğün','mealsDone':'Bütün öğünler tamam','none':'Henüz plan yok','noneSub':'Yosh’u açmak için dokun','min':'dk','part':'Kısmen yapıldı','skipped':'Atlandı'}";
    private LinearLayout col; private float dp;

    private String feed(String state, String sessions, String meals) {
        return ("{'v':1,'words':" + WORDS + ",'days':[{'date':'2027-01-02','state':'" + state + "','sessions':[" + sessions + "],'meals':[" + meals + "]}]}").replace('\'', '"');
    }
    private void add(int w, int h, boolean connected, String feed, String at) throws Exception {
        Date now = new SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US).parse(at);
        View v = TodayWidget.render(this, connected, feed, now, h >= 130).apply(this, col);
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams((int) (w * dp), (int) (h * dp));
        p.topMargin = (int) (10 * dp); p.leftMargin = (int) (12 * dp);
        FrameLayout f = new FrameLayout(this); f.addView(v, new FrameLayout.LayoutParams(-1, -1)); col.addView(f, p);
    }
    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        dp = getResources().getDisplayMetrics().density;
        col = new LinearLayout(this); col.setOrientation(LinearLayout.VERTICAL); col.setBackgroundColor(Color.rgb(90, 120, 140));
        ScrollView sc = new ScrollView(this); sc.addView(col); setContentView(sc);
        String gym = "{'title':'Gym B · Bacak arkası + sırt + omuz rehab','time':'15:00','min':55,'status':'%s','open':'/?session=2026-W53-5-0'}";
        String two = "{'title':'Mobilite','time':'09:00','min':20,'status':'done','open':'/?session=2026-W53-5-1'}," + String.format(gym, "");
        String meals = "{'time':'08:45','name':'Omlet','eaten':true},{'time':'12:45','name':'Ton balıklı makarna: 1 kutu ton + makarna 90 g (kuru) + domates','eaten':false},{'time':'19:30','name':'Tavuk göğsü 150 g + pirinç + sebze','eaten':false}";
        try {
            add(330, 165, true, feed("training", String.format(gym, ""), meals), "2027-01-02 11:00");
            add(330, 165, true, feed("training", two, meals), "2027-01-02 16:00");
            add(330, 100, true, feed("training", String.format(gym, "partial"), meals), "2027-01-02 18:00");
            add(330, 120, true, feed("rest", "", "{'time':'08:45','name':'Omlet','eaten':true}"), "2027-01-02 11:00");
            add(190, 165, true, feed("training", String.format(gym, "done"), meals), "2027-01-02 18:00");
            add(330, 120, false, null, "2027-01-02 11:00");
            add(330, 100, true, feed("rest", "", ""), "2027-01-05 11:00");
        } catch (Exception e) { throw new RuntimeException(e); }
    }
}
