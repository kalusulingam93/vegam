package app.vegam;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.FileNotFoundException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;

import app.vegam.core.Engine;

public class MainActivity extends Activity {
    static volatile boolean visible;
    private static final String HOME = "https://appassets.androidplatform.net/";
    private static final int PICK = 1, PICK_DIR = 3, SCAN = 4, WIFI = 5, ASK = 6, MAX_FILES = 20000;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private WebView web;
    private boolean ready, queued;
    private List<Picked> picked = new ArrayList<>();
    private String notice = "", folder = "", reading = "";
    /** Counts choices, so an older folder scan that finishes late is ignored. */
    private volatile int job;
    private volatile int found;
    /** What to go on with once a permission or Wi-Fi is there: host, scan, or join. */
    private String wish = "", wishCode = "";

    private final class Picked implements Engine.Source {
        Uri uri;
        String name;
        long size = -1, modified;

        @Override public String name() { return name; }
        @Override public long size() { return size; }
        @Override public long modified() { return modified; }
        @Override public InputStream open() throws Exception {
            // A file edited since it was chosen would arrive cut short, or as a mix of old and new.
            try (AssetFileDescriptor f = getApplicationContext().getContentResolver().openAssetFileDescriptor(uri, "r")) {
                if (f != null && f.getLength() >= 0 && f.getLength() != size) throw new java.io.IOException("“" + name + "” changed after you chose it. Choose it again.");
            }
            InputStream in = getApplicationContext().getContentResolver().openInputStream(uri);
            if (in == null) throw new FileNotFoundException();
            return in;
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        web = new WebView(this);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setTextZoom(Math.min(130, web.getSettings().getTextZoom()));
        web.setVerticalScrollBarEnabled(false);
        web.setHorizontalScrollBarEnabled(false);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setBackgroundColor(getColor(R.color.page));
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) { return true; }
            // Serves the app's own files under one made-up address. Fonts do not load from plain file addresses.
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                String path = r.getUrl().toString();
                try {
                    if (!path.startsWith(HOME)) throw new java.io.IOException();
                    path = path.substring(HOME.length());
                    String type = path.endsWith(".html") ? "text/html" : path.endsWith(".js") ? "text/javascript" : path.endsWith(".png") ? "image/png" : "font/woff2";
                    return new WebResourceResponse(type, type.startsWith("text") ? "utf-8" : null, 200, "OK", java.util.Collections.singletonMap("Access-Control-Allow-Origin", "*"), getAssets().open(path));
                } catch (java.io.IOException e) {
                    return new WebResourceResponse("text/plain", "utf-8", new java.io.ByteArrayInputStream(new byte[0]));
                }
            }
        });
        web.addJavascriptInterface(new Bridge(), "vegamNative");
        setContentView(web);
        web.loadUrl(HOME + "index.html");
        if (Build.VERSION.SDK_INT >= 33) requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 2);
        if (b == null) shared(getIntent());
    }

    @Override protected void onStart() {
        super.onStart();
        visible = true;
        ShareService.clearNotes(this);
        ShareService.listener = () -> ui.post(this::push);
        startForegroundService(new Intent(this, ShareService.class));
        push();
    }

    @Override protected void onStop() {
        visible = false;
        ShareService.listener = null;
        super.onStop();
    }

    @Override protected void onDestroy() {
        web.destroy();
        super.onDestroy();
    }

    // Leaving with Back keeps the screen alive, because Android ties access to the chosen files to it.
    @SuppressLint("MissingSuperCall")
    @Override public void onBackPressed() {
        web.evaluateJavascript("vegamBack()", r -> { if (!"true".equals(r)) moveTaskToBack(true); });
    }

    @Override protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        shared(i);
    }

    /** Files sent here with the Share button of another app. */
    @SuppressWarnings("deprecation")
    private void shared(Intent i) {
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(i.getAction())) {
            Uri u = i.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(i.getAction())) {
            List<Uri> l = i.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (l != null) uris.addAll(l);
        } else return;
        choose(uris);
    }

    @Override protected void onActivityResult(int req, int res, Intent d) {
        if (req == WIFI) { if (ShareService.net != null && ShareService.net.wifiOn()) grant(true); else { say("Wi-Fi is off. Turn it on to connect."); } return; }
        if (req == SCAN) {
            if (res == RESULT_OK && d != null && ShareService.net != null) ShareService.net.join(d.getStringExtra("ssid"), d.getStringExtra("pass"));
            return;
        }
        if (req == PICK_DIR && res == RESULT_OK && d != null && d.getData() != null) { chooseFolder(d.getData()); return; }
        if (req != PICK || res != RESULT_OK || d == null) return;
        List<Uri> uris = new ArrayList<>();
        ClipData c = d.getClipData();
        if (c != null) for (int i = 0; i < c.getItemCount(); i++) uris.add(c.getItemAt(i).getUri());
        else if (d.getData() != null) uris.add(d.getData());
        choose(uris);
    }

    // ---- Vegam's own hotspot and joining one ----

    private void say(String s) {
        wish = "";
        if (ShareService.net != null) ShareService.net.msg = s;
        push();
    }

    /** Goes on with the wish, asking for whatever is still missing first. */
    private void grant(boolean asked) {
        Net net = ShareService.net;
        if (net == null || wish.isEmpty()) return;
        List<String> need = new ArrayList<>();
        if (wish.equals("host")) {
            if (Build.VERSION.SDK_INT >= 33) need.add("android.permission.NEARBY_WIFI_DEVICES");
            else { need.add("android.permission.ACCESS_FINE_LOCATION"); need.add("android.permission.ACCESS_COARSE_LOCATION"); }
        }
        if (wish.equals("scan")) need.add("android.permission.CAMERA");
        boolean ok = need.isEmpty() || checkSelfPermission(need.get(0)) == PackageManager.PERMISSION_GRANTED;
        if (!ok) {
            if (!asked) requestPermissions(need.toArray(new String[0]), ASK);
            else say(wish.equals("scan") ? "Vegam needs the camera to scan. Allow it, or use “Type the code instead”."
                    : Build.VERSION.SDK_INT >= 33 ? "Android asks for “Nearby devices” before an app may turn on a hotspot. Allow it to go on." : "Android asks for “Location” before an app may turn on a hotspot. Allow the precise one to go on.");
            return;
        }
        if (!net.wifiOn()) {
            try { startActivityForResult(new Intent(Settings.Panel.ACTION_WIFI), WIFI); } catch (ActivityNotFoundException e) { say("Wi-Fi is off. Turn it on to connect."); }
            return;
        }
        String w = wish;
        wish = "";
        if (w.equals("host")) net.startHost();
        else if (w.equals("scan")) startActivityForResult(new Intent(this, ScanActivity.class), SCAN);
        else net.join(Net.nameFor(wishCode), wishCode);
    }

    @Override public void onRequestPermissionsResult(int req, String[] p, int[] r) {
        if (req == ASK) grant(true);
    }

    private void choose(List<Uri> uris) {
        int mine = ++job;
        reading = "";
        new Thread(() -> {
            List<Picked> l = new ArrayList<>();
            int skipped = 0;
            for (Uri u : uris) {
                Picked p = read(u);
                if (p == null) skipped++; else l.add(p);
            }
            int s = skipped;
            ui.post(() -> {
                if (mine != job) return;
                if (!l.isEmpty()) { picked = l; folder = ""; }
                notice = s == 0 && !uris.isEmpty() ? "" : "Some items could not be read. If they are in cloud storage, download them first.";
                push();
            });
        }, "vegam-files").start();
    }

    private void chooseFolder(Uri tree) {
        int mine = ++job;
        found = 0;
        notice = "";
        reading = "Folder";
        push();
        new Thread(() -> {
            List<Picked> l = new ArrayList<>();
            String top = "Folder", problem = "";
            try {
                Uri root = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
                try (Cursor c = getContentResolver().query(root, new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
                    if (c != null && c.moveToFirst() && c.getString(0) != null) top = c.getString(0);
                }
                String shown = top;
                ui.post(() -> { if (mine == job) { reading = shown; push(); } });
                walk(tree, DocumentsContract.getTreeDocumentId(tree), top, l, mine, 0);
                if (l.isEmpty()) problem = "There are no files in that folder.";
            } catch (TooMany e) {
                problem = "That is more than 20,000 files. Choose a smaller folder.";
            } catch (RuntimeException e) {
                problem = "That folder could not be read.";
            }
            String name = top, why = problem;
            ui.post(() -> {
                if (mine != job) return;
                reading = "";
                if (why.isEmpty()) { picked = l; folder = name; }
                notice = why;
                push();
            });
        }, "vegam-folder").start();
    }

    private static final class TooMany extends RuntimeException {
        private static final long serialVersionUID = 1;
    }

    private void walk(Uri tree, String dir, String path, List<Picked> out, int mine, int depth) {
        if (depth > 18) throw new IllegalStateException();
        List<String[]> inside = new ArrayList<>();
        String[] want = {DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED};
        try (Cursor c = getContentResolver().query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, dir), want, null, null, null)) {
            if (c == null) throw new IllegalStateException();
            while (c.moveToNext()) {
                if (mine != job) return;
                String name = c.getString(1) == null ? "file" : c.getString(1).replace('/', '_');
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(2))) { inside.add(new String[]{c.getString(0), path + "/" + name}); continue; }
                Uri u = DocumentsContract.buildDocumentUriUsingTree(tree, c.getString(0));
                Picked p;
                if (c.isNull(3)) p = read(u);
                else { p = new Picked(); p.uri = u; p.size = c.getLong(3); p.modified = c.getLong(4); }
                if (p == null) throw new IllegalStateException();
                p.name = path + "/" + name;
                out.add(p);
                found = out.size();
                if (found > MAX_FILES) throw new TooMany();
                if (found % 200 == 0) ui.post(this::push);
            }
        }
        for (String[] d : inside) walk(tree, d[0], d[1], out, mine, depth + 1);
    }

    private Picked read(Uri u) {
        // Another app must not be able to make Vegam send its own private files.
        if (!"content".equals(u.getScheme()) || getPackageName().equals(u.getAuthority())) return null;
        Picked p = new Picked();
        p.uri = u;
        try (Cursor c = getContentResolver().query(u, null, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int n = c.getColumnIndex(OpenableColumns.DISPLAY_NAME), z = c.getColumnIndex(OpenableColumns.SIZE);
                int m = c.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED);
                if (m < 0) m = c.getColumnIndex(MediaStore.MediaColumns.DATE_MODIFIED);
                if (n >= 0) p.name = c.getString(n);
                if (z >= 0 && !c.isNull(z)) p.size = c.getLong(z);
                if (m >= 0 && !c.isNull(m)) p.modified = c.getLong(m);
            }
        } catch (RuntimeException ignored) { }
        try (AssetFileDescriptor f = getContentResolver().openAssetFileDescriptor(u, "r")) {
            if (f == null) return null;
            if (f.getLength() >= 0) p.size = f.getLength();
        } catch (Exception e) {
            return null;
        }
        if (p.name == null) p.name = u.getLastPathSegment() == null ? "file" : u.getLastPathSegment();
        return p.size < 0 ? null : p;
    }

    private void push() {
        if (!ready || queued) return;
        queued = true;
        ui.postDelayed(() -> {
            queued = false;
            web.evaluateJavascript("onVegamState(" + state() + ")", null);
        }, 60);
    }

    private String state() {
        try {
            Engine e = ShareService.engine;
            JSONObject s = e != null ? e.state() : new JSONObject()
                    .put("self", new JSONObject().put("name", ShareService.deviceName(this)).put("os", "android").put("ips", new JSONArray()))
                    .put("peers", new JSONArray()).put("transfers", new JSONArray()).put("offer", JSONObject.NULL)
                    .put("notice", "Vegam is turned off. Close it and open it again to turn it on.");
            long total = 0;
            for (Picked p : picked) total += p.size;
            String name = picked.isEmpty() ? "" : !folder.isEmpty() ? folder : picked.get(0).name + (picked.size() > 1 ? " and " + (picked.size() - 1) + " more" : "");
            if (!notice.isEmpty()) s.put("notice", notice);
            s.put("version", version());
            if (ShareService.net != null) s.put("net", ShareService.net.json());
            s.put("picked", new JSONObject().put("count", picked.size()).put("size", total).put("name", name).put("reading", reading).put("found", found));
            // These two are valid in JSON but end a line in older JavaScript.
            return s.toString().replace("\u2028", " ").replace("\u2029", " ");
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    private String version() {
        try { return getPackageManager().getPackageInfo(getPackageName(), 0).versionName; }
        catch (PackageManager.NameNotFoundException e) { return ""; }
    }

    private final class Bridge {
        @JavascriptInterface public void call(String cmd, String arg) { ui.post(() -> run(cmd, arg)); }
    }

    private void run(String cmd, String arg) {
        if (cmd.equals("ready")) { ready = true; push(); return; }
        if (cmd.equals("pick")) {
            Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            try { startActivityForResult(i, PICK); } catch (ActivityNotFoundException e) { notice = "This phone has no file picker."; push(); }
            return;
        }
        if (cmd.equals("pickDir")) {
            try { startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), PICK_DIR); }
            catch (ActivityNotFoundException e) { notice = "This phone has no folder picker."; push(); }
            return;
        }
        if (cmd.equals("clearPicked")) { job++; reading = ""; folder = ""; picked = new ArrayList<>(); notice = ""; push(); return; }
        if (cmd.equals("mail")) {
            try { startActivity(new Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:connect.kalas@gmail.com?subject=Vegam"))); }
            catch (ActivityNotFoundException e) { notice = "No mail app found. Write to connect.kalas@gmail.com."; push(); }
            return;
        }
        if (cmd.equals("open")) {
            try { startActivity(new Intent(DownloadManager.ACTION_VIEW_DOWNLOADS)); }
            catch (ActivityNotFoundException e) { notice = "Open the Files app and look in Download, then Vegam."; push(); }
            return;
        }
        Net net = ShareService.net;
        if (net != null) switch (cmd) {
            case "hotspot": case "scan": net.msg = ""; wish = cmd.equals("scan") ? "scan" : "host"; grant(false); return;
            case "join": net.msg = ""; wish = "join"; wishCode = arg; grant(false); return;
            case "leave": net.leave(); return;
            case "tether":
                try { startActivity(new Intent().setClassName("com.android.settings", "com.android.settings.TetherSettings")); }
                catch (RuntimeException x) { startActivity(new Intent(Settings.ACTION_WIRELESS_SETTINGS)); }
                return;
            default:
        }
        Engine e = ShareService.engine;
        if (e == null) return;
        switch (cmd) {
            case "send": if (!picked.isEmpty()) e.sendToPeer(arg, picked); break;
            case "sendAddr": if (!picked.isEmpty()) e.sendToAddress(arg, picked); break;
            case "sendAll": if (!picked.isEmpty()) e.sendToAll(picked); break;
            case "confirm": e.confirm(arg); break;
            case "forget": e.forget(arg); break;
            case "accept": e.answer(arg, true); break;
            case "decline": e.answer(arg, false); break;
            case "cancel": e.cancel(arg); break;
            case "again": e.again(arg); break;
            case "clearFinished": e.clearFinished(); break;
            case "rename":
                String n = arg.length() > 40 ? arg.substring(0, 40) : arg;
                ShareService.prefs(this).edit().putString("name", n).apply();
                e.setName(n);
                break;
            default:
        }
    }
}
