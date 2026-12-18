package com.onewifi.manager;

import android.app.*;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.IBinder;
import android.util.Base64;

import androidx.core.app.NotificationCompat;
import com.getcapacitor.JSObject;
import org.json.JSONObject;

import java.io.IOException;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import static java.nio.charset.StandardCharsets.UTF_8;

public final class ApprovalAlertService extends Service {
    private static final String STATUS = "onewifi.approval.monitor";
    private static final String REQUESTS = "onewifi.approval.requests";
    private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor();
    private NotificationManager manager;
    private PendingIntent open;
    private String address, token, status;
    private SecretKeySpec key;
    private long latest;
    private volatile boolean stopped;
    static volatile boolean running;

    @Override public IBinder onBind(Intent intent) { return null; }

    private Notification notification(String channel, String message) {
        return new NotificationCompat.Builder(this, channel)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("OneWiFi device approval")
            .setContentText(message).setContentIntent(open)
            .setOngoing(channel.equals(STATUS)).setAutoCancel(channel.equals(REQUESTS))
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).build();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (running) return START_NOT_STICKY;
        manager = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(new NotificationChannel(STATUS, "Monitoring", NotificationManager.IMPORTANCE_LOW));
            manager.createNotificationChannel(new NotificationChannel(REQUESTS, "New device requests", NotificationManager.IMPORTANCE_DEFAULT));
        }
        open = PendingIntent.getActivity(this, 1, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        status = "Connecting to the PC…";
        startForeground(4010, notification(STATUS, status));
        String hex = intent.getStringExtra("key");
        String host = intent.getStringExtra("host");
        if (hex == null || !hex.matches("[0-9a-f]{64}") || host == null || !host.matches("[0-9.]+")) {
            stopSelf();
            return START_NOT_STICKY;
        }
        byte[] bytes = new byte[32];
        for (int i=0; i<bytes.length; i++) bytes[i] = (byte)Integer.parseInt(hex.substring(2*i, 2*i+2),16);
        key = new SecretKeySpec(bytes,"AES");
        address = "http://" + host + ":4000/api/phone-request";
        token = intent.getStringExtra("token");
        latest = intent.getLongExtra("latest",0);
        running = true;
        worker.execute(this::poll);
        return START_NOT_STICKY;
    }

    private JSONObject request(Network network, JSONObject body) throws Exception {
        JSObject headers = new JSObject();
        headers.put("Content-Type","application/json");
        JSObject response = OneWifiNativePlugin.request(network,address,body == null ? "GET" : "POST",
            headers,body == null ? null : body.toString(),false,5000);
        if (response.optInt("status")==403) throw new SecurityException();
        if (!response.optBoolean("ok")) throw new IOException();
        return new JSONObject(response.getString("body"));
    }

    // Match the phone link's one-use challenge and bind the response to the request IV.
    private JSONObject readAlerts(Network network) throws Exception {
        String challenge = request(network,null).getString("challenge");
        if (!challenge.matches("[0-9a-f]{32}")) throw new IOException();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE,key);
        String iv = Base64.encodeToString(cipher.getIV(),Base64.NO_WRAP);
        cipher.updateAAD(("request/"+challenge).getBytes(UTF_8));
        String input = new JSONObject().put("path","/approval/alerts").put("method","GET").put("token",token).toString();
        String data = Base64.encodeToString(cipher.doFinal(input.getBytes(UTF_8)),Base64.NO_WRAP);
        JSONObject packet = new JSONObject().put("iv",iv).put("data",data);
        JSONObject reply = request(network,new JSONObject().put("challenge",challenge).put("packet",packet));
        cipher.init(Cipher.DECRYPT_MODE,key,new GCMParameterSpec(128,Base64.decode(reply.getString("iv"),Base64.DEFAULT)));
        cipher.updateAAD(("reply/"+challenge+"/"+iv).getBytes(UTF_8));
        JSONObject result = new JSONObject(new String(cipher.doFinal(Base64.decode(reply.getString("data"),Base64.DEFAULT)),UTF_8));
        if (result.getInt("status")!=200) throw new SecurityException();
        return result.getJSONObject("body");
    }

    private void poll() {
        String next;
        int seconds = 5;
        try {
            ConnectivityManager cm = getSystemService(ConnectivityManager.class);
            Network network = cm.getActiveNetwork();
            NetworkCapabilities caps = cm.getNetworkCapabilities(network);
            if (caps == null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) throw new IOException();
            JSONObject info = readAlerts(network);
            if (stopped) return;
            long id = info.getLong("latest");
            if (id > latest) {
                manager.notify(4011,notification(REQUESTS,"A new device is waiting. Open Approval to review access."));
                latest = id;
            } else if (id == 0) manager.cancel(4011);
            next = "Listening for new devices on home Wi-Fi.";
        } catch (SecurityException e) {
            if (!stopped) manager.notify(4011,notification(REQUESTS,"Open OneWiFi to reconnect and enable alerts again."));
            stopSelf();
            return;
        } catch (Exception e) {
            seconds = 15;
            next = "Waiting for home Wi-Fi and the PC.";
        }
        if (stopped) return;
        if (!next.equals(status)) {
            status = next;
            manager.notify(4010,notification(STATUS,status));
        }
        if (!worker.isShutdown()) worker.schedule(this::poll,seconds,TimeUnit.SECONDS);
    }

    @Override public void onDestroy() {
        stopped = true;
        running = false;
        worker.shutdownNow();
        super.onDestroy();
    }
}
