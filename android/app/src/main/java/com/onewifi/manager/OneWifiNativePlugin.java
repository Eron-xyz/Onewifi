package com.onewifi.manager;

import android.content.Context;
import android.content.Intent;
import android.os.Build;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.PermissionState;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;

import java.io.File;
import java.io.IOException;
import java.io.FileOutputStream;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.RouteInfo;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.FileReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "OneWifiNative", permissions = {
    @Permission(alias = "alerts", strings = {android.Manifest.permission.POST_NOTIFICATIONS})
})
public class OneWifiNativePlugin extends Plugin {
    private final ExecutorService executor = Executors.newCachedThreadPool();

    private static final String STATE_KEY = "onewifi.state.v1";

    @PluginMethod
    public void approvalAlerts(PluginCall call) {
        String action = call.getString("action", "status");
        if ("start".equals(action)) {
            if (Build.VERSION.SDK_INT >= 33 && getPermissionState("alerts") != PermissionState.GRANTED) {
                requestPermissionForAlias("alerts", call, "startAlerts");
            } else startAlerts(call);
            return;
        }
        boolean stop = "stop".equals(action);
        if (stop) getContext().stopService(new Intent(getContext(), ApprovalAlertService.class));
        JSObject result = new JSObject();
        result.put("running", !stop && ApprovalAlertService.running);
        call.resolve(result);
    }

    @PermissionCallback
    private void startAlerts(PluginCall call) {
        if (!NotificationManagerCompat.from(getContext()).areNotificationsEnabled()) {
            call.reject("Allow OneWiFi notifications in Android settings and try again.");
            return;
        }
        try {
            Intent intent = new Intent(getContext(), ApprovalAlertService.class)
                .putExtra("host", call.getString("host"))
                .putExtra("key", call.getString("key"))
                .putExtra("token", call.getString("token", ""))
                .putExtra("latest", call.getData().optLong("latest"));
            ContextCompat.startForegroundService(getContext(), intent);
            JSObject result = new JSObject();
            result.put("running", true);
            call.resolve(result);
        } catch (RuntimeException e) {
            call.reject("Open OneWiFi and enable alerts again.");
        }
    }

    private SecretKey stateKey(PluginCall call, boolean create) throws Exception {
        return stateKey("desktop".equals(call.getString("scope")) ? "onewifi.desktop.v1" : STATE_KEY, create);
    }

    static synchronized SecretKey stateKey(String alias, boolean create) throws Exception {
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        SecretKey key = (SecretKey) keys.getKey(alias, null);
        if (key != null) return key;
        if (!create) throw new IllegalStateException("Missing OneWiFi key");
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(alias,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build());
        return generator.generateKey();
    }

    private AtomicFile stateFile(PluginCall call) {
        boolean link = "desktop".equals(call.getString("scope"));
        return new AtomicFile(new File(getContext().getNoBackupFilesDir(), link ? "onewifi-desktop.v1" : "onewifi-state.v1"));
    }

    @PluginMethod
    public synchronized void readSecureState(PluginCall call) {
        try {
            AtomicFile file = stateFile(call);
            JSObject result = new JSObject();
            if (file.getBaseFile().exists() || new File(file.getBaseFile() + ".bak").exists()) {
                byte[] bytes = file.readFully();
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, stateKey(call, false), new GCMParameterSpec(128, bytes, 0, 12));
                result.put("value", new String(cipher.doFinal(bytes, 12, bytes.length - 12), StandardCharsets.UTF_8));
            }
            call.resolve(result);
        } catch (Exception e) {
            call.reject("Cannot unlock OneWiFi storage.");
        }
    }

    @PluginMethod
    public synchronized void writeSecureState(PluginCall call) {
        AtomicFile file = stateFile(call);
        FileOutputStream stream = null;
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, stateKey(call, !file.getBaseFile().exists()));
            byte[] encrypted = cipher.doFinal(call.getString("value").getBytes(StandardCharsets.UTF_8));
            if (cipher.getIV().length != 12) throw new IllegalStateException("Invalid IV");
            stream = file.startWrite();
            stream.write(cipher.getIV());
            stream.write(encrypted);
            file.finishWrite(stream);
            call.resolve();
        } catch (Exception e) {
            if (stream != null) file.failWrite(stream);
            call.reject("Cannot save OneWiFi storage.");
        }
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void findDesktop(PluginCall call) {
        executor.execute(() -> {
            try (DatagramSocket socket = new DatagramSocket()) {
                ConnectivityManager cm = getContext().getSystemService(ConnectivityManager.class);
                Network network = cm.getActiveNetwork();
                NetworkCapabilities caps = cm.getNetworkCapabilities(network);
                if (caps == null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                    call.reject("Connect to home Wi-Fi to find your PC.");
                    return;
                }
                network.bindSocket(socket);
                socket.setBroadcast(true);
                String nonce = java.util.UUID.randomUUID().toString().replace("-", "");
                byte[] query = ("ONEWIFI? " + nonce).getBytes(StandardCharsets.UTF_8);
                DatagramPacket probe = new DatagramPacket(query, query.length, InetAddress.getByName("255.255.255.255"), 4000);
                Set<String> hosts = new HashSet<>();
                for (int attempt = 0; attempt < 2 && hosts.isEmpty(); attempt++) {
                    socket.send(probe);
                    long end = android.os.SystemClock.elapsedRealtime() + 850;
                    while (hosts.size() < 4) {
                        int remaining = (int)(end - android.os.SystemClock.elapsedRealtime());
                        if (remaining <= 0) break;
                        socket.setSoTimeout(remaining);
                        DatagramPacket reply = new DatagramPacket(new byte[64], 64);
                        try { socket.receive(reply); }
                        catch (java.net.SocketTimeoutException ignored) { break; }
                        if (reply.getPort() == 4000 && reply.getAddress().isSiteLocalAddress() &&
                            ("ONEWIFI! " + nonce).equals(new String(reply.getData(), 0, reply.getLength(), StandardCharsets.UTF_8))) {
                            hosts.add(reply.getAddress().getHostAddress());
                        }
                    }
                }
                JSObject result = new JSObject();
                result.put("hosts", new JSArray(new ArrayList<>(hosts)));
                call.resolve(result);
            } catch (Exception e) {
                call.reject("Could not find your PC. Check home Wi-Fi or enter the PC address.");
            }
        });
    }

    @PluginMethod
    public void httpRequest(PluginCall call) {
        final String urlStr = call.getString("url", "");
        final String method = call.getString("method", "GET").toUpperCase();
        final JSObject headersObj = call.getObject("headers", new JSObject());
        final String bodyStr = call.getString("body", null);
        final boolean followRedirects = Boolean.TRUE.equals(call.getBoolean("followRedirects", false));
        final int timeoutMs = call.getInt("timeoutMs", 6000);

        if (urlStr == null || urlStr.isEmpty()) {
            call.reject("Missing url");
            return;
        }

        boolean desktop = urlStr.endsWith("/api/phone-request") || urlStr.endsWith("/api/phone-access");
        executor.execute(() -> {
            try {
                Network network = null;
                if (desktop) {
                    ConnectivityManager cm = getContext().getSystemService(ConnectivityManager.class);
                    network = cm.getActiveNetwork();
                    NetworkCapabilities caps = cm.getNetworkCapabilities(network);
                    if (caps == null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                        call.reject("Connect to home Wi-Fi to manage your PC.");
                        return;
                    }
                }
                call.resolve(request(network,urlStr,method,headersObj,bodyStr,followRedirects,timeoutMs));
            } catch (Exception ex) {
                // Fallback for legacy embedded routers (e.g., Tenda 11N GoAhead-Webs) that emit LF-only HTTP headers
                if (!desktop && urlStr.startsWith("http://")) {
                    try {
                        JSObject rawRet = rawSocketHttpRequest(urlStr, method, headersObj, bodyStr, timeoutMs);
                        call.resolve(rawRet);
                        return;
                    } catch (Exception ignored) {
                    }
                }
                call.reject("HTTP failed: " + ex.getMessage());
            }
        });
    }

    static JSObject request(Network network, String urlStr, String method, JSObject headersObj,
                            String bodyStr, boolean followRedirects, int timeoutMs) throws Exception {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) (network == null ? url.openConnection() : network.openConnection(url));
            conn.setRequestMethod(method);
            conn.setInstanceFollowRedirects(followRedirects);
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setUseCaches(false);
            conn.setRequestProperty("Connection", "close");

            if (headersObj != null) {
                Iterator<String> keys = headersObj.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    String val = headersObj.getString(key);
                    if (val != null) {
                        conn.setRequestProperty(key, val);
                    }
                }
            }

            if (bodyStr != null && ("POST".equals(method) || "PUT".equals(method) || "PATCH".equals(method))) {
                conn.setDoOutput(true);
                byte[] outBytes = bodyStr.getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(outBytes.length);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(outBytes);
                    os.flush();
                }
            }

            int status = conn.getResponseCode();
            InputStream is = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String respBody = "";
            if (is != null) {
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int read;
                while ((read = is.read(buf)) != -1) {
                    if (network != null && baos.size()+read>2097152) throw new IOException("Response too large");
                    baos.write(buf, 0, read);
                }
                is.close();
                respBody = baos.toString("UTF-8");
            }

            String location = conn.getHeaderField("Location");
            if (location == null) location = "";
            String serverHdr = conn.getHeaderField("Server");
            if (serverHdr == null) serverHdr = "";

            JSArray setCookies = new JSArray();
            Map<String, List<String>> hdrs = conn.getHeaderFields();
            if (hdrs != null) {
                for (Map.Entry<String, List<String>> entry : hdrs.entrySet()) {
                    if (entry.getKey() != null && entry.getKey().equalsIgnoreCase("Set-Cookie") && entry.getValue() != null) {
                        for (String c : entry.getValue()) {
                            setCookies.put(c);
                        }
                    }
                }
            }

            JSObject ret = new JSObject();
            ret.put("status", status);
            ret.put("ok", status >= 200 && status < 300);
            ret.put("body", respBody);
            ret.put("location", location);
            ret.put("server", serverHdr);
            ret.put("setCookies", setCookies);
            return ret;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    @PluginMethod
    public void agent(PluginCall call) {
        try {
            call.resolve(AgentService.command(getContext(),call.getData()));
        } catch (Exception error) {
            call.reject("Check home Wi-Fi and the agent settings, then retry.");
        }
    }

    private JSObject rawSocketHttpRequest(String urlStr, String method, JSObject headersObj, String bodyStr, int timeoutMs) throws Exception {
        URL url = new URL(urlStr);
        String host = url.getHost();
        int port = url.getPort() > 0 ? url.getPort() : 80;
        String path = url.getFile().isEmpty() ? "/" : url.getFile();
        byte[] outBytes = bodyStr != null ? bodyStr.getBytes(StandardCharsets.UTF_8) : new byte[0];

        StringBuilder req = new StringBuilder();
        req.append(method).append(" ").append(path).append(" HTTP/1.1\r\n");
        req.append("Host: ").append(host).append(port == 80 ? "" : ":" + port).append("\r\n");
        req.append("Connection: close\r\n");
        boolean hasContentType = false;
        if (headersObj != null) {
            Iterator<String> keys = headersObj.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                String v = headersObj.getString(k);
                if (v != null && !k.equalsIgnoreCase("Host") && !k.equalsIgnoreCase("Connection") && !k.equalsIgnoreCase("Content-Length")) {
                    if (k.equalsIgnoreCase("Content-Type")) hasContentType = true;
                    req.append(k).append(": ").append(v).append("\r\n");
                }
            }
        }
        if ("POST".equals(method) || "PUT".equals(method) || "PATCH".equals(method)) {
            if (!hasContentType) req.append("Content-Type: application/x-www-form-urlencoded\r\n");
            req.append("Content-Length: ").append(outBytes.length).append("\r\n");
        }
        req.append("\r\n");

        byte[] rawResp;
        try (Socket sock = new Socket()) {
            sock.connect(new InetSocketAddress(host, port), timeoutMs);
            sock.setSoTimeout(timeoutMs);
            OutputStream os = sock.getOutputStream();
            os.write(req.toString().getBytes(StandardCharsets.ISO_8859_1));
            if (outBytes.length > 0 && ("POST".equals(method) || "PUT".equals(method) || "PATCH".equals(method))) {
                os.write(outBytes);
            }
            os.flush();

            InputStream is = sock.getInputStream();
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = is.read(buf)) != -1) {
                baos.write(buf, 0, n);
            }
            rawResp = baos.toByteArray();
        }

        String rawStr = new String(rawResp, StandardCharsets.ISO_8859_1);
        int sepIdx = rawStr.indexOf("\r\n\r\n");
        int sepLen = 4;
        if (sepIdx < 0) {
            sepIdx = rawStr.indexOf("\n\n");
            sepLen = 2;
        }
        String headPart = sepIdx >= 0 ? rawStr.substring(0, sepIdx) : rawStr;
        String respBody = sepIdx >= 0 ? new String(rawResp, sepIdx + sepLen, rawResp.length - (sepIdx + sepLen), StandardCharsets.UTF_8) : "";

        String[] lines = headPart.split("\\r?\\n");
        int status = 200;
        if (lines.length > 0) {
            Matcher m = Pattern.compile("HTTP/\\S+\\s+(\\d+)").matcher(lines[0]);
            if (m.find()) status = Integer.parseInt(m.group(1));
        }

        String location = "";
        String serverHdr = "";
        JSArray setCookies = new JSArray();
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon <= 0) continue;
            String k = lines[i].substring(0, colon).trim();
            String v = lines[i].substring(colon + 1).trim();
            if (k.equalsIgnoreCase("Location")) location = v;
            else if (k.equalsIgnoreCase("Server")) serverHdr = v;
            else if (k.equalsIgnoreCase("Set-Cookie")) setCookies.put(v);
        }

        JSObject ret = new JSObject();
        ret.put("status", status);
        ret.put("ok", status >= 200 && status < 300);
        ret.put("body", respBody);
        ret.put("location", location);
        ret.put("server", serverHdr);
        ret.put("setCookies", setCookies);
        return ret;
    }

    @PluginMethod
    public void pingHost(PluginCall call) {
        final String host = call.getString("host", "1.1.1.1").trim();
        final int count = Math.max(1, Math.min(6, call.getInt("count", 2)));

        if (!host.matches("^[a-zA-Z0-9.:-]+$")) {
            call.reject("Invalid host");
            return;
        }

        executor.execute(() -> {
            JSObject ret = new JSObject();
            ret.put("host", host);
            try {
                Process proc = new ProcessBuilder("/system/bin/ping", "-c", String.valueOf(count), "-W", "2", host)
                        .redirectErrorStream(true)
                        .start();
                StringBuilder out = new StringBuilder();
                try (BufferedReader br = new BufferedReader(new InputStreamReader(proc.getInputStream()))) {
                    String line;
                    while ((line = br.readLine()) != null) {
                        out.append(line).append('\n');
                    }
                }
                proc.waitFor();
                String text = out.toString();

                Matcher rtt = Pattern.compile("=\\s*([0-9.]+)/([0-9.]+)/([0-9.]+)/([0-9.]+)\\s*ms").matcher(text);
                Matcher loss = Pattern.compile("(\\d+(?:\\.\\d+)?)%\\s*packet\\s*loss").matcher(text);
                double lossPct = loss.find() ? Double.parseDouble(loss.group(1)) : 100.0;

                if (rtt.find()) {
                    double minMs = Math.round(Double.parseDouble(rtt.group(1)) * 10.0) / 10.0;
                    double avgMs = Math.round(Double.parseDouble(rtt.group(2)) * 10.0) / 10.0;
                    double maxMs = Math.round(Double.parseDouble(rtt.group(3)) * 10.0) / 10.0;
                    double jitterMs = Math.round(Double.parseDouble(rtt.group(4)) * 10.0) / 10.0;
                    ret.put("ok", true);
                    ret.put("minMs", minMs);
                    ret.put("avgMs", avgMs);
                    ret.put("maxMs", maxMs);
                    ret.put("jitterMs", jitterMs);
                    ret.put("lossPct", lossPct);
                    call.resolve(ret);
                    return;
                }

                Matcher single = Pattern.compile("time=([0-9.]+)\\s*ms").matcher(text);
                if (single.find()) {
                    double v = Math.round(Double.parseDouble(single.group(1)) * 10.0) / 10.0;
                    ret.put("ok", true);
                    ret.put("minMs", v);
                    ret.put("avgMs", v);
                    ret.put("maxMs", v);
                    ret.put("jitterMs", 0.0);
                    ret.put("lossPct", lossPct < 100 ? lossPct : 0.0);
                    call.resolve(ret);
                    return;
                }
            } catch (Exception ignored) {
            }

            try {
                long t0 = System.nanoTime();
                boolean reachable = InetAddress.getByName(host).isReachable(1500);
                double ms = Math.round(((System.nanoTime() - t0) / 1_000_000.0) * 10.0) / 10.0;
                ret.put("ok", reachable);
                ret.put("minMs", reachable ? ms : JSObject.NULL);
                ret.put("avgMs", reachable ? ms : JSObject.NULL);
                ret.put("maxMs", reachable ? ms : JSObject.NULL);
                ret.put("jitterMs", reachable ? 0.0 : JSObject.NULL);
                ret.put("lossPct", reachable ? 0.0 : 100.0);
                call.resolve(ret);
            } catch (Exception ex) {
                ret.put("ok", false);
                ret.put("minMs", JSObject.NULL);
                ret.put("avgMs", JSObject.NULL);
                ret.put("maxMs", JSObject.NULL);
                ret.put("jitterMs", JSObject.NULL);
                ret.put("lossPct", 100.0);
                call.resolve(ret);
            }
        });
    }

    @PluginMethod
    public void dnsLookup(PluginCall call) {
        final String domain = call.getString("domain", "cloudflare.com").trim();
        if (!domain.matches("^[a-zA-Z0-9.-]+$")) {
            call.reject("Invalid domain");
            return;
        }
        executor.execute(() -> {
            long t0 = System.nanoTime();
            JSObject ret = new JSObject();
            ret.put("domain", domain);
            try {
                InetAddress[] addrs = InetAddress.getAllByName(domain);
                double ms = Math.round(((System.nanoTime() - t0) / 1_000_000.0) * 10.0) / 10.0;
                JSArray records = new JSArray();
                for (InetAddress a : addrs) {
                    if (a instanceof Inet4Address) records.put(a.getHostAddress());
                }
                ret.put("ok", true);
                ret.put("latencyMs", ms);
                ret.put("records", records);
                call.resolve(ret);
            } catch (Exception ex) {
                double ms = Math.round(((System.nanoTime() - t0) / 1_000_000.0) * 10.0) / 10.0;
                ret.put("ok", false);
                ret.put("latencyMs", ms);
                ret.put("records", new JSArray());
                ret.put("error", ex.getMessage());
                call.resolve(ret);
            }
        });
    }

    @PluginMethod
    public void discoverUpnp(PluginCall call) {
        executor.execute(() -> {
            Set<String> locations = new HashSet<>();
            DatagramSocket sock = null;
            try {
                sock = new DatagramSocket();
                sock.setSoTimeout(1200);
                String req = "M-SEARCH * HTTP/1.1\r\n"
                        + "HOST: 239.255.255.250:1900\r\n"
                        + "MAN: \"ssdp:discover\"\r\n"
                        + "MX: 1\r\n"
                        + "ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n";
                byte[] sendData = req.getBytes(StandardCharsets.UTF_8);
                DatagramPacket sendPkt = new DatagramPacket(sendData, sendData.length, InetAddress.getByName("239.255.255.250"), 1900);
                sock.send(sendPkt);

                long deadline = System.currentTimeMillis() + 1300;
                byte[] buf = new byte[2048];
                while (System.currentTimeMillis() < deadline) {
                    try {
                        DatagramPacket recv = new DatagramPacket(buf, buf.length);
                        sock.receive(recv);
                        String txt = new String(recv.getData(), 0, recv.getLength(), StandardCharsets.UTF_8);
                        Matcher m = Pattern.compile("LOCATION:\\s*(\\S+)", Pattern.CASE_INSENSITIVE).matcher(txt);
                        if (m.find()) locations.add(m.group(1).trim());
                    } catch (Exception timeout) {
                        break;
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (sock != null) sock.close();
            }

            JSArray arr = new JSArray();
            for (String loc : locations) arr.put(loc);
            JSObject ret = new JSObject();
            ret.put("locations", arr);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void scanLocalSubnet(PluginCall call) {
        final String subnetPrefix = call.getString("subnetPrefix", "").trim();
        final String gatewayIp = call.getString("gatewayIp", "").trim();
        final String localIp = call.getString("localIp", "").trim();

        executor.execute(() -> {
            Map<String, String> arpMacByIp = new HashMap<>();
            // Try reading /proc/net/arp (works on Android <= 9 & some vendor ROMs)
            try (BufferedReader br = new BufferedReader(new FileReader("/proc/net/arp"))) {
                String line;
                while ((line = br.readLine()) != null) {
                    String[] p = line.trim().split("\\s+");
                    if (p.length >= 4 && p[0].matches("\\d+\\.\\d+\\.\\d+\\.\\d+") && p[3].matches("([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}") && !p[3].equals("00:00:00:00:00:00")) {
                        arpMacByIp.put(p[0], p[3].toUpperCase());
                    }
                }
            } catch (Exception ignored) {
            }

            List<JSObject> found = Collections.synchronizedList(new ArrayList<>());
            String prefix = subnetPrefix;
            if (prefix.isEmpty() && localIp.split("\\.").length == 4) {
                String[] parts = localIp.split("\\.");
                prefix = parts[0] + "." + parts[1] + "." + parts[2];
            } else if (prefix.isEmpty() && gatewayIp.split("\\.").length == 4) {
                String[] parts = gatewayIp.split("\\.");
                prefix = parts[0] + "." + parts[1] + "." + parts[2];
            }

            if (!prefix.isEmpty()) {
                ExecutorService pool = Executors.newFixedThreadPool(48);
                CountDownLatch latch = new CountDownLatch(254);
                final String finalPrefix = prefix;

                for (int i = 1; i <= 254; i++) {
                    final String ip = finalPrefix + "." + i;
                    pool.execute(() -> {
                        try {
                            boolean isSelf = ip.equals(localIp);
                            boolean isGw = ip.equals(gatewayIp);
                            boolean alive = isSelf || isGw || arpMacByIp.containsKey(ip);
                            if (!alive) {
                                InetAddress addr = InetAddress.getByName(ip);
                                alive = addr.isReachable(180);
                            }
                            if (!alive) {
                                // Quick TCP check for phones/PCs that block ICMP (mDNS/iOS lockdownd/HTTP)
                                int[] ports = new int[]{80, 443, 62078};
                                for (int port : ports) {
                                    try (Socket s = new Socket()) {
                                        s.connect(new InetSocketAddress(ip, port), 140);
                                        alive = true;
                                        break;
                                    } catch (Exception ignored) {
                                    }
                                }
                            }
                            if (alive && !isGw) {
                                String hostName = "";
                                try {
                                    String canon = InetAddress.getByName(ip).getCanonicalHostName();
                                    if (canon != null && !canon.equals(ip)) hostName = canon;
                                } catch (Exception ignored) {
                                }
                                JSObject item = new JSObject();
                                item.put("ip", ip);
                                item.put("mac", arpMacByIp.getOrDefault(ip, ""));
                                item.put("hostname", hostName);
                                item.put("isSelf", isSelf);
                                found.add(item);
                            }
                        } catch (Exception ignored) {
                        } finally {
                            latch.countDown();
                        }
                    });
                }
                try {
                    latch.await(4500, TimeUnit.MILLISECONDS);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                } finally {
                    pool.shutdownNow();
                }
            }

            JSArray arr = new JSArray();
            synchronized (found) {
                for (JSObject o : found) arr.put(o);
            }
            JSObject ret = new JSObject();
            ret.put("hosts", arr);
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void getNetworkInfo(PluginCall call) {
        JSObject ret = new JSObject();
        String gatewayIp = "";
        String localIp = "";
        JSArray dnsArr = new JSArray();

        try {
            ConnectivityManager cm = (ConnectivityManager) getContext().getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                Network active = cm.getActiveNetwork();
                LinkProperties lp = active != null ? cm.getLinkProperties(active) : null;
                if (lp != null) {
                    for (LinkAddress la : lp.getLinkAddresses()) {
                        InetAddress addr = la.getAddress();
                        if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                            localIp = addr.getHostAddress();
                            break;
                        }
                    }
                    for (RouteInfo route : lp.getRoutes()) {
                        InetAddress gw = route.getGateway();
                        if (gw instanceof Inet4Address && !gw.isAnyLocalAddress()) {
                            gatewayIp = gw.getHostAddress();
                            if (route.isDefaultRoute()) break;
                        }
                    }
                    for (InetAddress dns : lp.getDnsServers()) {
                        if (dns instanceof Inet4Address) {
                            dnsArr.put(dns.getHostAddress());
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }

        ret.put("gatewayIp", gatewayIp);
        ret.put("localIp", localIp);
        ret.put("dnsServers", dnsArr);
        ret.put("linkSpeedMbps", 0);
        call.resolve(ret);
    }
}
