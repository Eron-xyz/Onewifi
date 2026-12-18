package com.onewifi.manager;

import android.app.*;
import android.content.Context;
import android.content.Intent;
import android.net.*;
import android.os.*;
import android.util.AtomicFile;
import android.webkit.*;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import org.json.JSONObject;

import java.io.*;
import java.net.Inet4Address;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;

public final class AgentService extends Service {
    private static final String KEY = "onewifi.controller.v1";
    private static final String ORIGIN = "https://agent.invalid/";
    private static volatile AgentService active;
    private static volatile boolean starting;
    private static volatile String issue = "";
    private final Handler handler = new Handler(Looper.getMainLooper());
    private Network network;
    private volatile String localIp;
    private String huawei, zte, worker;
    private volatile String status = "{}";
    private volatile String grant = "";
    private WebView engine;

    private static AtomicFile file(Context context) {
        return new AtomicFile(new File(context.getNoBackupFilesDir(), KEY));
    }

    private static synchronized JSONObject read(Context context) throws Exception {
        AtomicFile f = file(context);
        if (!f.getBaseFile().exists() && !new File(f.getBaseFile()+".bak").exists()) return null;
        byte[] data = f.readFully();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, OneWifiNativePlugin.stateKey(KEY,false), new GCMParameterSpec(128,data,0,12));
        return new JSONObject(new String(cipher.doFinal(data,12,data.length-12),StandardCharsets.UTF_8));
    }

    private static synchronized void write(Context context, String json) throws Exception {
        AtomicFile f = file(context);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, OneWifiNativePlugin.stateKey(KEY,!f.getBaseFile().exists()));
        if (cipher.getIV().length!=12) throw new IOException();
        byte[] data = cipher.doFinal(json.getBytes(StandardCharsets.UTF_8));
        FileOutputStream out = f.startWrite();
        try {
            out.write(cipher.getIV());
            out.write(data);
            f.finishWrite(out);
        } catch (Exception e) {
            f.failWrite(out);
            throw e;
        }
    }

    static synchronized JSObject command(Context context, JSObject args) throws Exception {
        String action = args.optString("action");
        AgentService service = active;
        Intent intent = new Intent(context,AgentService.class);
        if ("import".equals(action)) {
            JSONObject existing=read(context);
            if (service!=null || starting || (existing!=null && !existing.optBoolean("retired"))) throw new IOException();
            JSONObject config = args.getJSONObject("config");
            if (!config.getJSONObject("approval").getBoolean("enabled")) throw new IOException();
            write(context,config.toString());
        } else if ("retire".equals(action) || "disconnect".equals(action)) {
            if (service!=null || starting) throw new IOException();
            JSONObject config=read(context);
            if ("retire".equals(action)) {
                JSONObject rules=config.getJSONObject("approval").getJSONObject("rules");
                for (java.util.Iterator<String> it=rules.keys();it.hasNext();) {
                    JSONObject rule=rules.getJSONObject(it.next());
                    if ("temporary".equals(rule.optString("mode")) || rule.optJSONArray("todo")!=null &&
                        rule.getJSONArray("todo").length()>0) throw new IOException();
                }
                config.put("retired",true);
            }
            config.remove("worker");
            config.remove("token");
            write(context,config.toString());
        } else if ("start".equals(action) && service==null && !starting) {
            JSONObject config = read(context);
            if (config==null || config.optBoolean("retired")) throw new IOException();
            if (args.has("worker")) {
                config.put("worker",args.getString("worker"));
                config.put("token",args.getString("token"));
                write(context,config.toString());
            }
            issue = "";
            ContextCompat.startForegroundService(context,intent);
            starting = true;
        } else if ("stop".equals(action)) {
            context.stopService(intent);
            starting = false;
        } else if ("grant".equals(action)) {
            if (service==null || !service.grant.isEmpty()) throw new IOException();
            service.grant = args.getString("id");
        }
        JSObject out = new JSObject(service==null ? "{}" : service.status);
        out.put("running",service!=null || starting);
        if (!issue.isEmpty()) out.put("issue",issue);
        if (service==null) {
            JSONObject config = read(context);
            out.put("paired",config!=null && !config.optBoolean("retired"));
            if (config!=null) {
                out.put("worker",config.optString("worker"));
                JSONObject rules=config.getJSONObject("approval").getJSONObject("rules");
                int count=0;
                for (java.util.Iterator<String> it=rules.keys();it.hasNext();) {
                    if ("trusted".equals(rules.getJSONObject(it.next()).optString("mode"))) count++;
                }
                out.put("trusted",count);
            }
        } else out.put("paired",true);
        return out;
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent,int flags,int startId) {
        if (active!=null) return START_NOT_STICKY;
        active=this;
        starting=false;
        NotificationManager manager=getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT>=26) manager.createNotificationChannel(
            new NotificationChannel(KEY,"Device approval",NotificationManager.IMPORTANCE_LOW));
        PendingIntent open=PendingIntent.getActivity(this,0,new Intent(this,MainActivity.class),PendingIntent.FLAG_IMMUTABLE);
        startForeground(4000,new NotificationCompat.Builder(this,KEY).setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("OneWiFi device approval").setContentText("Open OneWiFi to check both routers or stop the agent.")
            .setContentIntent(open).setOngoing(true).build());
        try {
            JSONObject config=read(this);
            JSONObject routers=config.getJSONObject("routers");
            huawei=routers.getJSONObject("huawei").getString("host");
            zte=routers.getJSONObject("zte").getString("host");
            worker=config.optString("worker");
            ConnectivityManager cm=getSystemService(ConnectivityManager.class);
            network=cm.getActiveNetwork();
            if (!home()) throw new IOException();
            engine=new WebView(this);
            engine.getSettings().setAllowFileAccess(false);
            engine.getSettings().setAllowContentAccess(false);
            engine.getSettings().setJavaScriptEnabled(true);
            engine.addJavascriptInterface(new Bridge(),"Controller");
            engine.setWebViewClient(new WebViewClient() {
                @Override public boolean shouldOverrideUrlLoading(WebView view,WebResourceRequest request) { return true; }
                @Override public WebResourceResponse shouldInterceptRequest(WebView view,WebResourceRequest request) {
                    if ((ORIGIN+"controller.js").equals(request.getUrl().toString())) {
                        try { return new WebResourceResponse("application/javascript","UTF-8",getAssets().open("controller.js")); }
                        catch (IOException ignored) {}
                    }
                    return new WebResourceResponse("text/plain","UTF-8",null);
                }
                @Override public void onPageFinished(WebView view,String url) {
                    if (active==AgentService.this) handler.post(tick);
                }
                @Override public boolean onRenderProcessGone(WebView view,RenderProcessGoneDetail detail) {
                    issue="Agent stopped. Restart on home Wi-Fi.";
                    stopSelf();
                    return true;
                }
            });
            engine.loadDataWithBaseURL(ORIGIN,"<script src='/controller.js'></script>","text/html","UTF-8",null);
        } catch (Exception e) {
            issue="Connect to home Wi-Fi and start again.";
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    private boolean home() {
        ConnectivityManager cm=getSystemService(ConnectivityManager.class);
        NetworkCapabilities caps=cm.getNetworkCapabilities(network);
        LinkProperties links=cm.getLinkProperties(network);
        if (caps==null || links==null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return false;
        for (LinkAddress a:links.getLinkAddresses()) if (a.getAddress() instanceof Inet4Address) localIp=a.getAddress().getHostAddress();
        for (RouteInfo r:links.getRoutes()) if (r.isDefaultRoute() && r.getGateway()!=null &&
            huawei.equals(r.getGateway().getHostAddress())) return localIp!=null;
        return false;
    }

    private final Runnable tick=new Runnable() {
        @Override public void run() {
            if (active!=AgentService.this) return;
            if (!home()) {
                issue="Home Wi-Fi disconnected. Reconnect and restart the agent.";
                stopSelf();
                return;
            }
            engine.evaluateJavascript("typeof window.agentTick === 'function' && (window.agentTick(),true)", ready -> {
                if (!"true".equals(ready)) {
                    issue="Agent runtime unavailable. Update Android System WebView.";
                    stopSelf();
                }
            });
            handler.postDelayed(this,2000);
        }
    };

    public final class Bridge {
        @JavascriptInterface public String load() {
            try { return read(AgentService.this).toString(); } catch (Exception e) { return ""; }
        }
        @JavascriptInterface public boolean save(String value) {
            synchronized (AgentService.class) {
                if (active!=AgentService.this) return false;
                try { write(AgentService.this,value); return true; } catch (Exception e) { return false; }
            }
        }
        @JavascriptInterface public String ip() { return localIp; }
        @JavascriptInterface public String grantId() { return grant; }
        @JavascriptInterface public void report(String value,String completed) {
            status=value;
            if (grant.equals(completed)) grant="";
        }
        @JavascriptInterface public String request(String raw) {
            try {
                if (active!=AgentService.this || !home()) return "";
                JSObject req=new JSObject(raw);
                String url=req.getString("url");
                URL parsed=new URL(url);
                boolean router=parsed.getProtocol().equals("http") && parsed.getPort()==-1 && parsed.getUserInfo()==null &&
                    (huawei.equals(parsed.getHost()) || zte.equals(parsed.getHost()));
                if (!router && !(worker.matches("https://[a-z0-9.-]+\\.workers\\.dev") && url.equals(worker+"/sync"))) return "";
                return OneWifiNativePlugin.request(network,url,req.optString("method","GET"),req.getJSObject("headers"),
                    req.optString("body",null),false,6000).toString();
            } catch (Exception e) { return ""; }
        }
    }

    @Override public void onDestroy() {
        active=null;
        starting=false;
        handler.removeCallbacksAndMessages(null);
        if (engine!=null) {
            engine.removeJavascriptInterface("Controller");
            engine.destroy();
        }
        super.onDestroy();
    }
}
