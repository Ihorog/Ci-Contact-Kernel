package ua.cimeika.cipoint;
import android.app.Activity;
import android.os.Bundle;
import android.content.Intent;
import android.view.*;
import android.widget.*;
import android.graphics.drawable.GradientDrawable;
import org.json.JSONObject;

public final class CiOwnerHome extends Activity {
    final int mint=0xff86e5d2, pale=0xffadc4d5, white=0xfff5fbff, bg=0xff091824;
    LinearLayout page;
    TextView status, last;
    EditText note;
    Button enter, save, check, overlay;
    CiOwnerSession session;
    boolean busy;
    int d(int n){return Math.round(n*getResources().getDisplayMetrics().density);}
    TextView text(String value,int size,int color){
        TextView v=new TextView(this);v.setText(value);v.setTextColor(color);v.setTextSize(size);
        v.setPadding(0,d(8),0,d(8));page.addView(v);return v;
    }
    Button button(String title,boolean primary){
        Button b=new Button(this); b.setText(title);b.setAllCaps(false);
        GradientDrawable g=new GradientDrawable();g.setCornerRadius(d(14));g.setColor(primary?mint:0xff173043);
        b.setBackground(g);b.setTextColor(primary?bg:white);b.setTextSize(16);
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(-1,-2);lp.topMargin=d(12);
        b.setMinHeight(d(52));page.addView(b,lp);return b;
    }
    @Override public void onCreate(Bundle state){
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        getWindow().setStatusBarColor(bg);getWindow().setNavigationBarColor(bg);
        session=new CiOwnerSession(this);
        ScrollView scroll=new ScrollView(this);scroll.setBackgroundColor(bg);
        page=new LinearLayout(this);page.setOrientation(LinearLayout.VERTICAL);
        page.setPadding(d(24),d(28),d(24),d(30));scroll.addView(page);setContentView(scroll);
        ImageView logo=new ImageView(this);logo.setImageResource(R.drawable.ci_logo);
        page.addView(logo,d(64),d(64));
        text("Ci  /  POINT     •     B3",14,mint);
        text("Моя пам’ять",32,white);
        status=text("",17,pale);
        enter=button("Увійти як власник",true);
        enter.setOnClickListener(v->startActivity(new Intent(this,CiSignInActivity.class)));
        note=new EditText(this);note.setHint("Що запам’ятати?");note.setTextColor(white);
        note.setHintTextColor(pale);note.setSaveEnabled(false);note.setMaxLines(5);
        note.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(1000)});
        page.addView(note);
        save=button("Записати й перевірити",true);
        save.setOnClickListener(v->runMemory(true));
        check=button("Перевірити останній запис",false);
        check.setOnClickListener(v->runMemory(false));
        last=text("",15,mint);
        overlay=button("Повернутися до Сі",false);
        overlay.setOnClickListener(v->finish());
        text("Квитанції B3 зберігаються на пристрої. Синхронізацію квитанцій вимкнено.",14,pale);
    }
    @Override protected void onResume(){
        super.onResume();
        boolean signed=!session.owner().isEmpty();
        enter.setVisibility(signed?View.GONE:View.VISIBLE);
        for(View v:new View[]{save,check,note})v.setVisibility(signed?View.VISIBLE:View.GONE);
        status.setText(signed?"Сесія власника на пристрої · записи в Supabase":"Увійдіть, щоб зберігати записи й перевіряти їх на сервері.");
    }
    void runMemory(boolean write){
        String input=note.getText().toString().trim(), owner=session.owner();
        if(busy || owner.isEmpty())return;
        if(write && input.isEmpty()){note.setError("Введіть текст");return;}
        busy=true;save.setEnabled(false);check.setEnabled(false);note.setEnabled(false);
        last.setText("Перевіряю запис…");
        new Thread(()->{
            String id="";
            try(CiOperationRegistry db=new CiOperationRegistry(getApplicationContext())){
                String intent="запам’ятай "+input;
                id=db.latestPoint(owner);
                if(write){
                    if(id.isEmpty() || !intent.equals(db.pointIntent(id,owner)) || !db.unfinishedPoints(owner).contains(id)){
                        id=db.begin("/point/memory",new JSONObject(),owner,intent);
                    }
                    JSONObject core=session.request(owner,"point.contact",id,intent);
                    if(db.bindRuntime(id,core).optString("operation_id").isEmpty())throw new Exception();
                }
                if(id.isEmpty()){done("На пристрої ще немає записів.",false);return;}
                JSONObject read=session.request(owner,"point.read",id,null);
                JSONObject task=read.getJSONObject("task");
                if(!"COMPLETED".equals(task.getString("status")) ||
                   !"verified".equals(task.getJSONObject("verification").getString("status")) ||
                   !"owner_record_readback".equals(task.getJSONObject("verification").getString("method")) ||
                   !task.getString("id").equals(db.bindRuntime(id,read).getString("operation_id")))throw new Exception();
                db.finish(id,true,"owner_cloud",read);
                db.markPointRead(id,owner,task.getString("id"));
                done("✓ Сервер підтвердив запис\n"+db.pointIntent(id,owner).replaceFirst("^запам’ятай ","")+"\n"+id,write);
            }catch(Exception e){
                done("Запис не підтверджено"+(e instanceof CiOwnerSession.HttpError?" · HTTP "+((CiOwnerSession.HttpError)e).status:"")+".\n"+id,false);
            }
        },"ci-memory").start();
    }
    void done(String value,boolean clear){
        runOnUiThread(()->{
            if(isDestroyed())return;
            busy=false;save.setEnabled(true);check.setEnabled(true);note.setEnabled(true);
            if(clear)note.setText("");last.setText(value);
        });
    }
}
