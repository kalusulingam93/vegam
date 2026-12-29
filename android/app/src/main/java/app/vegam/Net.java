package app.vegam;

import android.annotation.SuppressLint;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.wifi.SoftApConfiguration;
import android.net.wifi.WifiConfiguration;
import android.net.wifi.WifiManager;
import android.net.wifi.WifiNetworkSpecifier;
import android.net.wifi.p2p.WifiP2pConfig;
import android.net.wifi.p2p.WifiP2pManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;

import app.vegam.core.Engine;

/**
 * Vegam's own hotspot, and joining the one of another phone, without the phone's settings.
 * Everything here runs on the main thread. The hotspot is a Wi-Fi Direct group, because its name and
 * password can be chosen and it can use 5 GHz. Any device can join it like ordinary Wi-Fi.
 */
@SuppressLint("MissingPermission")
final class Net {
    private static final String LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    private static final int[] BANDS = {WifiP2pConfig.GROUP_OWNER_BAND_5GHZ, WifiP2pConfig.GROUP_OWNER_BAND_2GHZ, WifiP2pConfig.GROUP_OWNER_BAND_AUTO};
    private static final long ALONE_MS = 10 * 60 * 1000L;

    private final Context c;
    private final Runnable changed;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final WifiManager wm;
    private final WifiP2pManager pm;
    private final ConnectivityManager cm;
    private final BroadcastReceiver ap;

    String host = "off", join = "off", msg = "";
    private String code = "", ssid = "", pass = "";
    private boolean tether;
    /** Goes up with every new wish, so late answers to an older one are ignored. */
    private int turn;
    private int band, tries;
    private long used;
    private WifiP2pManager.Channel channel;
    private WifiManager.LocalOnlyHotspotReservation local;
    private ConnectivityManager.NetworkCallback joined, held;

    Net(Context context, Runnable onChange) {
        c = context;
        changed = onChange;
        wm = (WifiManager) c.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        pm = (WifiP2pManager) c.getSystemService(Context.WIFI_P2P_SERVICE);
        cm = (ConnectivityManager) c.getSystemService(Context.CONNECTIVITY_SERVICE);
        ap = new BroadcastReceiver() {
            @Override public void onReceive(Context x, Intent i) {
                tether = i.getIntExtra("wifi_state", 0) == 13; // the phone's own hotspot is on
                changed.run();
            }
        };
        IntentFilter f = new IntentFilter("android.net.wifi.WIFI_AP_STATE_CHANGED");
        if (Build.VERSION.SDK_INT >= 33) c.registerReceiver(ap, f, Context.RECEIVER_EXPORTED); else c.registerReceiver(ap, f);
    }

    JSONObject json() throws JSONException {
        return new JSONObject().put("host", host).put("join", join).put("code", host.equals("on") ? code : "").put("ssid", ssid).put("pass", host.equals("on") ? pass : "")
                .put("msg", msg).put("wifi", wm.isWifiEnabled()).put("tether", tether && !host.equals("on"));
    }

    boolean wifiOn() { return wm.isWifiEnabled(); }

    /** The network name that belongs to a code. The same rule is in desktop/wifi.js. */
    static String nameFor(String code) {
        try {
            byte[] h = MessageDigest.getInstance("SHA-256").digest(("vegam:" + code).getBytes(StandardCharsets.US_ASCII));
            return "DIRECT-" + LETTERS.charAt((h[0] & 255) % 31) + LETTERS.charAt((h[1] & 255) % 31) + "-Vegam";
        } catch (java.security.GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }

    private String myCode() {
        String k = ShareService.prefs(c).getString("hotspot", "");
        if (k.length() != 8) {
            StringBuilder b = new StringBuilder();
            SecureRandom r = new SecureRandom();
            for (int i = 0; i < 8; i++) b.append(LETTERS.charAt(r.nextInt(31)));
            k = b.toString();
            ShareService.prefs(c).edit().putString("hotspot", k).apply();
        }
        return k;
    }

    // ---- this phone gives the hotspot ----

    void startHost() {
        if (!host.equals("off")) return;
        leave();
        turn++;
        host = "starting"; msg = ""; band = 0;
        changed.run();
        group(turn);
    }

    private void group(int mine) {
        if (mine != turn) return;
        if (pm == null || band >= BANDS.length) { simple(mine); return; }
        if (band == 0 && !wm.is5GHzBandSupported()) band++;
        if (channel == null) channel = pm.initialize(c, Looper.getMainLooper(), () -> channel = null);
        if (channel == null) { simple(mine); return; }
        code = myCode();
        pm.removeGroup(channel, new WifiP2pManager.ActionListener() {
            @Override public void onSuccess() { ui.postDelayed(() -> create(mine), 600); }
            @Override public void onFailure(int why) { create(mine); }
        });
    }

    private void create(int mine) {
        if (mine != turn || channel == null) return;
        try {
            WifiP2pConfig g = new WifiP2pConfig.Builder().setNetworkName(nameFor(code)).setPassphrase(code).setGroupOperatingBand(BANDS[band]).build();
            pm.createGroup(channel, g, new WifiP2pManager.ActionListener() {
                @Override public void onSuccess() { ready(mine, 0); }
                @Override public void onFailure(int why) { band++; group(mine); }
            });
        } catch (RuntimeException e) {
            band = BANDS.length;
            group(mine);
        }
    }

    private void ready(int mine, int n) {
        if (mine != turn || channel == null) return;
        pm.requestGroupInfo(channel, g -> {
            if (mine != turn) return;
            if (g != null && g.isGroupOwner() && g.getPassphrase() != null) {
                ssid = g.getNetworkName(); pass = g.getPassphrase();
                host = "on"; used = System.currentTimeMillis();
                engineMoved();
                changed.run();
                ui.postDelayed(() -> watch(mine), 4000);
            } else if (n < 16) ui.postDelayed(() -> ready(mine, n + 1), 500);
            else { band++; group(mine); }
        });
    }

    /** Puts the hotspot back if Android dropped it, and turns it off when nobody has used it for a while. */
    private void watch(int mine) {
        if (mine != turn) return;
        Engine e = ShareService.engine;
        boolean busy = e != null && (e.active() || !e.alone());
        if (busy) used = System.currentTimeMillis();
        else if (System.currentTimeMillis() - used > ALONE_MS) { leave(); msg = "The hotspot was turned off because nobody was using it."; changed.run(); return; }
        if (local != null) { ui.postDelayed(() -> watch(mine), 4000); return; }
        if (channel == null) { band = 0; group(mine); return; }
        pm.requestGroupInfo(channel, g -> {
            if (mine != turn) return;
            if (g == null) { band = 0; group(mine); } else ui.postDelayed(() -> watch(mine), 4000);
        });
    }

    /** Some phones refuse a Wi-Fi Direct group. Android's simple hotspot works there, with a name that Android picks. */
    @SuppressWarnings("deprecation")
    private void simple(int mine) {
        try {
            wm.startLocalOnlyHotspot(new WifiManager.LocalOnlyHotspotCallback() {
                @Override public void onStarted(WifiManager.LocalOnlyHotspotReservation r) {
                    if (mine != turn) { r.close(); return; }
                    local = r;
                    if (Build.VERSION.SDK_INT >= 30) {
                        SoftApConfiguration s = r.getSoftApConfiguration();
                        ssid = s.getSsid(); pass = s.getPassphrase();
                    } else {
                        WifiConfiguration w = r.getWifiConfiguration();
                        ssid = w == null ? "" : w.SSID; pass = w == null ? "" : w.preSharedKey;
                    }
                    if (ssid == null || pass == null) { failed(mine); return; }
                    code = "";
                    host = "on"; used = System.currentTimeMillis();
                    engineMoved();
                    changed.run();
                    ui.postDelayed(() -> watch(mine), 4000);
                }
                @Override public void onStopped() { if (mine == turn) { local = null; host = "off"; msg = "The hotspot was turned off by the phone."; changed.run(); } }
                @Override public void onFailed(int why) { failed(mine); }
            }, ui);
        } catch (RuntimeException e) {
            failed(mine);
        }
    }

    private void failed(int mine) {
        if (mine != turn) return;
        leave();
        msg = Build.VERSION.SDK_INT < 33 ? "The hotspot did not start. Turn on Wi-Fi and Location on this phone, then try again." : "The hotspot did not start. Turn on Wi-Fi on this phone, then try again.";
        changed.run();
    }

    // ---- this phone joins ----

    void join(String name, String password) {
        leave();
        turn++;
        ssid = name; pass = password; tries = 0;
        join = "joining";
        changed.run();
        ask(turn);
    }

    private void ask(int mine) {
        if (mine != turn) return;
        drop();
        ConnectivityManager.NetworkCallback cb = new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network n) {
                if (mine != turn || joined != this) return;
                // Everything Vegam sends now uses this network, even though it has no internet. Android keeps it for as long as the request stands.
                cm.bindProcessToNetwork(n);
                join = "on"; tries = 0; msg = "";
                engineMoved();
                changed.run();
            }
            @Override public void onLost(Network n) { if (mine == turn && joined == this) again(mine); }
            @Override public void onUnavailable() { if (mine == turn && joined == this) { if (tries > 0) again(mine); else gaveUp(); } }
        };
        try {
            WifiNetworkSpecifier w = new WifiNetworkSpecifier.Builder().setSsid(ssid).setWpa2Passphrase(pass).build();
            NetworkRequest q = new NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                    .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).setNetworkSpecifier(w).build();
            joined = cb;
            cm.requestNetwork(q, cb, ui, 45000);
        } catch (RuntimeException e) {
            joined = null;
            gaveUp();
        }
    }

    /** The connection dropped by itself: join the same hotspot again. The transfer waits and goes on. */
    private void again(int mine) {
        drop();
        if (++tries > 6) { gaveUp(); return; }
        join = "joining";
        changed.run();
        ui.postDelayed(() -> ask(mine), 1500);
    }

    private void gaveUp() {
        leave();
        msg = "Could not connect. Check that the hotspot is on in Vegam on the other phone, then try again.";
        changed.run();
    }

    private void drop() {
        cm.bindProcessToNetwork(null);
        if (joined != null) try { cm.unregisterNetworkCallback(joined); } catch (RuntimeException ignored) { }
        joined = null;
    }

    // ---- both ----

    void leave() {
        boolean was = !host.equals("off") || !join.equals("off");
        turn++;
        if (joined != null) drop();
        if (local != null) { local.close(); local = null; }
        else if (!host.equals("off") && channel != null) pm.removeGroup(channel, null);
        host = "off"; join = "off"; msg = ""; ssid = ""; pass = ""; code = "";
        if (was) { engineMoved(); changed.run(); }
    }

    /** While files move over ordinary Wi-Fi without internet, asks Android not to give that Wi-Fi up. */
    void hold(boolean on) {
        if (on == (held != null)) return;
        if (!on) { try { cm.unregisterNetworkCallback(held); } catch (RuntimeException ignored) { } held = null; return; }
        held = new ConnectivityManager.NetworkCallback();
        try {
            cm.requestNetwork(new NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build(), held);
        } catch (RuntimeException e) { held = null; }
    }

    private static void engineMoved() {
        Engine e = ShareService.engine;
        if (e != null) e.moved();
    }

    void close() {
        leave();
        hold(false);
        try { c.unregisterReceiver(ap); } catch (RuntimeException ignored) { }
        if (channel != null && Build.VERSION.SDK_INT >= 27) channel.close();
    }
}
