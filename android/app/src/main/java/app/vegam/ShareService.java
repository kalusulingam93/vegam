package app.vegam;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.database.Cursor;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Environment;
import android.os.IBinder;
import android.os.ParcelFileDescriptor;
import android.os.PowerManager;
import android.os.StatFs;
import android.provider.MediaStore;
import android.webkit.MimeTypeMap;

import java.io.IOException;
import java.io.OutputStream;
import java.util.Locale;
import java.util.UUID;

import app.vegam.core.Engine;

/** Keeps the engine alive while the app is in the background. */
public class ShareService extends Service implements Engine.Host {
    static final String STOP = "app.vegam.STOP";
    private static final int NOTE_READY = 1, NOTE_OFFER = 2, NOTE_DONE = 3;

    static volatile Engine engine;
    static volatile Runnable listener;
    /** Used on the main thread only. */
    static Net net;

    private WifiManager.MulticastLock multicast;
    private WifiManager.WifiLock wifi;
    private PowerManager.WakeLock wake;
    private boolean working;

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("device", MODE_PRIVATE); }

    static String deviceName(Context c) {
        String m = Build.MODEL == null ? "Phone" : Build.MODEL;
        return prefs(c).getString("name", m.length() > 40 ? m.substring(0, 40) : m);
    }

    static void clearNotes(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        nm.cancel(NOTE_OFFER);
        nm.cancel(NOTE_DONE);
    }

    @Override public IBinder onBind(Intent i) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel("ready", "Ready to receive", NotificationManager.IMPORTANCE_LOW));
        nm.createNotificationChannel(new NotificationChannel("offer", "Incoming files", NotificationManager.IMPORTANCE_HIGH));
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, ShareService.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE);
        Notification n = new Notification.Builder(this, "ready")
                .setSmallIcon(R.drawable.ic_note)
                .setColor(getColor(R.color.brand))
                .setContentTitle("Vegam is on")
                .setContentText("Nearby devices can send you files.")
                .setContentIntent(openApp())
                .addAction(new Notification.Action.Builder(null, "Turn off", stop).build())
                .setOngoing(true)
                .build();
        startForeground(NOTE_READY, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);

        WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
        multicast = wm.createMulticastLock("vegam");
        multicast.setReferenceCounted(false);
        multicast.acquire();
        wifi = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "vegam");
        wifi.setReferenceCounted(false);
        wake = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "vegam:transfer");
        wake.setReferenceCounted(false);

        net = new Net(this, () -> { Runnable r = listener; if (r != null) r.run(); });
        SharedPreferences p = prefs(this);
        String id = p.getString("id", null);
        if (id == null) {
            id = UUID.randomUUID().toString();
            p.edit().putString("id", id).apply();
        }
        Engine e = new Engine(id, deviceName(this), "android", this);
        engine = e;
        new Thread(() -> {
            try { e.start(); } catch (IOException x) { stopSelf(); }
        }, "vegam-start").start();
    }

    private PendingIntent openApp() {
        return PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE);
    }

    @Override public int onStartCommand(Intent i, int flags, int startId) {
        if (i != null && STOP.equals(i.getAction())) stopSelf();
        return START_NOT_STICKY;
    }

    @Override public void onTaskRemoved(Intent i) {
        Engine e = engine;
        if (e == null || !e.active()) stopSelf();
    }

    @Override public void onDestroy() {
        Engine e = engine;
        engine = null;
        if (e != null) e.stop();
        net.close();
        net = null;
        multicast.release();
        if (wifi.isHeld()) wifi.release();
        if (wake.isHeld()) wake.release();
        getSystemService(NotificationManager.class).cancel(NOTE_OFFER);
        Runnable r = listener;
        if (r != null) r.run();
        super.onDestroy();
    }

    // ---- Engine.Host ----

    @Override public synchronized void onState() {
        Engine e = engine;
        if (e == null) return;
        boolean now = e.active();
        if (now != working) {
            working = now;
            new android.os.Handler(getMainLooper()).post(() -> {
                Net x = net;
                if (x != null) x.hold(now && x.host.equals("off") && x.join.equals("off"));
            });
            if (now) {
                wifi.acquire();
                wake.acquire(6 * 60 * 60 * 1000L);
            } else {
                if (wifi.isHeld()) wifi.release();
                if (wake.isHeld()) wake.release();
                getSystemService(NotificationManager.class).cancel(NOTE_OFFER);
            }
        }
        Runnable r = listener;
        if (r != null) r.run();
    }

    @Override public void onOffer(String peer, int files) {
        if (MainActivity.visible) return;
        Notification n = new Notification.Builder(this, "offer")
                .setSmallIcon(R.drawable.ic_note)
                .setColor(getColor(R.color.brand))
                .setContentTitle(peer + " wants to send files")
                .setContentText("Tap to accept or decline.")
                .setContentIntent(openApp())
                .setAutoCancel(true)
                .setTimeoutAfter(130000)
                .build();
        getSystemService(NotificationManager.class).notify(NOTE_OFFER, n);
    }

    @Override public void onReceived(String peer, int files, boolean ok) {
        if (MainActivity.visible) return;
        Notification n = new Notification.Builder(this, "offer")
                .setSmallIcon(R.drawable.ic_note)
                .setColor(getColor(R.color.brand))
                .setContentTitle(ok ? "Files received" : "Files not received")
                .setContentText(ok ? (files == 1 ? "1 file" : files + " files") + " from " + peer + ". Saved in Download, Vegam." : "From " + peer + ". Open Vegam to see why.")
                .setContentIntent(openApp())
                .setAutoCancel(true)
                .build();
        getSystemService(NotificationManager.class).notify(NOTE_DONE, n);
    }

    @Override public long freeSpace() {
        try { return new StatFs(Environment.getExternalStorageDirectory().getPath()).getAvailableBytes(); }
        catch (RuntimeException e) { return Long.MAX_VALUE; }
    }

    @Override public String loadPairs() { return prefs(this).getString("trusted", "{}"); }
    @Override public void savePairs(String json) { prefs(this).edit().putString("trusted", json).apply(); }

    @Override public Engine.Sink create(String[] parts, long size) throws Exception {
        StringBuilder dir = new StringBuilder(Environment.DIRECTORY_DOWNLOADS + "/Vegam");
        for (int i = 0; i < parts.length - 1; i++) dir.append('/').append(parts[i]);
        String name = parts[parts.length - 1];
        int dot = name.lastIndexOf('.');
        String mime = dot < 0 ? null : MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substring(dot + 1).toLowerCase(Locale.ROOT));
        ContentValues v = new ContentValues();
        v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        v.put(MediaStore.MediaColumns.MIME_TYPE, mime == null ? "application/octet-stream" : mime);
        v.put(MediaStore.MediaColumns.RELATIVE_PATH, dir.toString());
        v.put(MediaStore.MediaColumns.IS_PENDING, 1);
        // MediaStore picks a new name by itself when one is already taken.
        Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
        if (uri == null) throw new IOException("Could not save “" + name + "”");
        return sink(uri, "w");
    }

    @Override public Engine.Sink reopen(String token) throws Exception { return sink(Uri.parse(token), "wa"); }

    private Engine.Sink sink(Uri uri, String mode) throws Exception {
        ContentResolver cr = getContentResolver();
        OutputStream out = cr.openOutputStream(uri, mode);
        if (out == null) throw new IOException("Could not save the file");
        return new Engine.Sink() {
            @Override public OutputStream out() { return out; }
            @Override public String token() { return uri.toString(); }
            @Override public void commit() {
                ContentValues d = new ContentValues();
                d.put(MediaStore.MediaColumns.IS_PENDING, 0);
                cr.update(uri, d, null, null);
            }
        };
    }

    @Override public long partSize(String token) {
        try (ParcelFileDescriptor f = getContentResolver().openFileDescriptor(Uri.parse(token), "r")) {
            return f == null ? -1 : f.getStatSize();
        } catch (Exception e) {
            return -1;
        }
    }

    @Override public void discard(String token) {
        try { getContentResolver().delete(Uri.parse(token), null, null); } catch (RuntimeException ignored) { }
    }

    @Override public String freeFolder(String name) {
        String got = name;
        for (int i = 1; folderExists(got); i++) got = name + " (" + i + ")";
        return got;
    }

    @Override public String loadJournal() { return prefs(this).getString("unfinished", "{}"); }
    @Override public void saveJournal(String json) { prefs(this).edit().putString("unfinished", json).apply(); }

    private boolean folderExists(String name) {
        // Everything inside the folder sorts between "name/" and "name0", since 0 comes right after /.
        String base = Environment.DIRECTORY_DOWNLOADS + "/Vegam/" + name;
        String col = MediaStore.MediaColumns.RELATIVE_PATH;
        try (Cursor c = getContentResolver().query(MediaStore.Downloads.EXTERNAL_CONTENT_URI, new String[]{MediaStore.MediaColumns._ID},
                col + " >= ? AND " + col + " < ?", new String[]{base + "/", base + "0"}, null)) {
            return c != null && c.getCount() > 0;
        }
    }
}
