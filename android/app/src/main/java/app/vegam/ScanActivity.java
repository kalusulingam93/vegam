package app.vegam;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.hardware.Camera;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.view.Gravity;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.MultiFormatReader;
import com.google.zxing.NotFoundException;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.common.HybridBinarizer;

import java.util.Collections;
import java.util.EnumMap;
import java.util.List;
import java.util.Map;

/** Reads the hotspot code on the other phone with the camera. */
@SuppressWarnings("deprecation")
public class ScanActivity extends Activity implements SurfaceHolder.Callback, Camera.PreviewCallback {
    private static final int GROUND = 0xff33362f, IVORY = 0xfff3eddc;

    private final MultiFormatReader reader = new MultiFormatReader();
    private Camera camera;
    private SurfaceView view;
    private FrameLayout box;
    private TextView help;
    private HandlerThread thread;
    private Handler work;
    private boolean surface, done;
    private int w, h;

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        Map<DecodeHintType, Object> hints = new EnumMap<>(DecodeHintType.class);
        hints.put(DecodeHintType.POSSIBLE_FORMATS, Collections.singletonList(BarcodeFormat.QR_CODE));
        reader.setHints(hints);

        int pad = dp(24);
        LinearLayout all = new LinearLayout(this);
        all.setOrientation(LinearLayout.VERTICAL);
        all.setBackgroundColor(GROUND);
        all.setPadding(pad, dp(28), pad, dp(20));
        all.setFitsSystemWindows(true);
        TextView title = text("Scan the other phone", 27);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        all.addView(title);
        box = new FrameLayout(this);
        box.setBackgroundColor(0xff1c1e18);
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, 0, 1);
        p.setMargins(0, dp(18), 0, dp(18));
        all.addView(box, p);
        view = new SurfaceView(this);
        box.addView(view, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
        box.addView(new Corners());
        help = text("On the other phone, press Receive, then Turn on hotspot. Point this phone at the code there.", 17);
        all.addView(help);
        Button back = new Button(this);
        back.setText("Back");
        back.setAllCaps(false);
        back.setOnClickListener(v -> finish());
        LinearLayout.LayoutParams q = new LinearLayout.LayoutParams(-1, dp(56));
        q.topMargin = dp(14);
        all.addView(back, q);
        setContentView(all);
        view.getHolder().addCallback(this);
    }

    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }

    private TextView text(String s, int sp) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(IVORY);
        return t;
    }

    /** The four corners that show where the code goes. */
    private final class Corners extends View {
        private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);

        Corners() {
            super(ScanActivity.this);
            p.setColor(IVORY); p.setStyle(Paint.Style.STROKE); p.setStrokeWidth(dp(5)); p.setStrokeCap(Paint.Cap.ROUND);
        }

        @Override protected void onDraw(Canvas c) {
            float s = Math.min(getWidth(), getHeight()) * .35f, l = s * .5f, x = getWidth() / 2f, y = getHeight() / 2f;
            for (int i = -1; i <= 1; i += 2) for (int j = -1; j <= 1; j += 2) {
                c.drawLine(x + i * s, y + j * s, x + i * (s - l), y + j * s, p);
                c.drawLine(x + i * s, y + j * s, x + i * s, y + j * (s - l), p);
            }
        }
    }

    @Override protected void onResume() {
        super.onResume();
        thread = new HandlerThread("vegam-scan");
        thread.start();
        work = new Handler(thread.getLooper());
        if (surface) open();
    }

    @Override protected void onPause() {
        shut();
        thread.quitSafely();
        super.onPause();
    }

    @Override public void surfaceCreated(SurfaceHolder s) { surface = true; if (camera == null && work != null) open(); }
    @Override public void surfaceChanged(SurfaceHolder s, int f, int width, int height) { }
    @Override public void surfaceDestroyed(SurfaceHolder s) { surface = false; shut(); }

    private void open() {
        if (camera != null) return;
        try {
            Camera.CameraInfo info = new Camera.CameraInfo();
            int id = 0;
            for (int i = 0; i < Camera.getNumberOfCameras(); i++) {
                Camera.getCameraInfo(i, info);
                if (info.facing == Camera.CameraInfo.CAMERA_FACING_BACK) { id = i; break; }
            }
            camera = Camera.open(id);
            Camera.getCameraInfo(id, info);
            camera.setDisplayOrientation(info.facing == Camera.CameraInfo.CAMERA_FACING_BACK ? info.orientation : (360 - info.orientation) % 360);
            Camera.Parameters a = camera.getParameters();
            Camera.Size best = null;
            for (Camera.Size z : a.getSupportedPreviewSizes()) if (best == null || Math.abs(z.width * z.height - 921600) < Math.abs(best.width * best.height - 921600)) best = z;
            if (best != null) a.setPreviewSize(best.width, best.height);
            List<String> focus = a.getSupportedFocusModes();
            if (focus != null && focus.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE)) a.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
            camera.setParameters(a);
            w = a.getPreviewSize().width; h = a.getPreviewSize().height;
            // Fill the box without stretching. The camera picture is lying on its side.
            float scale = Math.max(box.getWidth() / (float) h, box.getHeight() / (float) w);
            view.setLayoutParams(new FrameLayout.LayoutParams(Math.round(h * scale), Math.round(w * scale), Gravity.CENTER));
            camera.setPreviewDisplay(view.getHolder());
            camera.startPreview();
            camera.setOneShotPreviewCallback(this);
        } catch (Exception e) {
            shut();
            help.setText("The camera did not start. Go back and use “Type the code instead”.");
        }
    }

    private void shut() {
        if (camera == null) return;
        camera.setOneShotPreviewCallback(null);
        camera.stopPreview();
        camera.release();
        camera = null;
    }

    @Override public void onPreviewFrame(byte[] d, Camera c) {
        int fw = w, fh = h;
        work.post(() -> {
            String got = null;
            if (d != null && d.length >= fw * fh) try {
                got = reader.decodeWithState(new BinaryBitmap(new HybridBinarizer(new PlanarYUVLuminanceSource(d, fw, fh, 0, 0, fw, fh, false)))).getText();
            } catch (NotFoundException ignored) { } finally { reader.reset(); }
            String text = got;
            runOnUiThread(() -> {
                if (done || camera == null) return;
                if (text != null && take(text)) return;
                camera.setOneShotPreviewCallback(this);
            });
        });
    }

    private boolean take(String s) {
        String name = app.vegam.core.Engine.wifiField(s, 'S'), pass = app.vegam.core.Engine.wifiField(s, 'P');
        if (name == null || pass == null || name.isEmpty() || pass.length() < 8 || pass.length() > 63) {
            help.setText("That is not a Vegam code. On the other phone, open Vegam, press Receive, then Turn on hotspot.");
            return false;
        }
        done = true;
        setResult(RESULT_OK, new Intent().putExtra("ssid", name).putExtra("pass", pass));
        finish();
        return true;
    }
}
