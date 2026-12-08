package app.tiance.mobile;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Rect;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.PixelCopy;
import android.view.View;
import android.view.Window;
import android.webkit.WebView;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import androidx.core.graphics.ColorUtils;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

/** Fill the safe areas from the two painted edges, including custom workspace themes. */
final class SystemBarFrame extends FrameLayout {
    static final int SURFACE = 0xff191918;
    private final Window window;
    private final WindowInsetsControllerCompat icons;
    private final Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG);
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Rect destination = new Rect();
    private final int[] position = new int[2];
    private final int sampleInset;
    private final Edge top = new Edge(), bottom = new Edge();
    private WebView page;
    private boolean scheduled;
    private long lastSample;
    private int generation, bottomBar;

    SystemBarFrame(Window window) {
        super(window.getContext());
        this.window = window;
        sampleInset = Math.max(1, Math.round(2 * getResources().getDisplayMetrics().density));
        WindowCompat.setDecorFitsSystemWindows(window, false);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 28) window.setNavigationBarDividerColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 29) {
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }
        icons = WindowCompat.getInsetsController(window, window.getDecorView());
        setBackgroundColor(SURFACE);
        setWillNotDraw(false);
        ViewCompat.setOnApplyWindowInsetsListener(this, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            int keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom;
            bottomBar = bars.bottom;
            setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, keyboard));
            requestSample();
            return WindowInsetsCompat.CONSUMED;
        });
    }

    void show(View content) {
        show(content, null);
    }

    void showWorkspace(WebView web, View navigation) {
        LinearLayout layout = new LinearLayout(getContext());
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.addView(navigation, LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        layout.addView(web, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1));
        show(layout, web);
    }

    private void show(View content, WebView web) {
        generation++;
        removeCallbacks(sample);
        scheduled = false;
        lastSample = 0;
        page = web;
        top.valid = bottom.valid = false;
        icons.setAppearanceLightStatusBars(false);
        icons.setAppearanceLightNavigationBars(false);
        removeAllViews();
        addView(content);
        invalidate();
        ViewCompat.requestApplyInsets(this);
    }

    void requestSample() {
        if (page == null || scheduled || !isShown()) return;
        scheduled = true;
        postDelayed(sample, Math.max(0, 320 - (SystemClock.uptimeMillis() - lastSample)));
    }

    private final Runnable sample = this::sampleEdges;
    private void sampleEdges() {
        scheduled = false;
        if (page == null || !page.isShown() || page.getHeight() <= 2 * sampleInset || page.getWidth() < 1) return;
        lastSample = SystemClock.uptimeMillis();
        if (getPaddingTop() > 0) {
            getLocationInWindow(position);
            capture(top, position[1] + getPaddingTop() + sampleInset);
        }
        page.getLocationInWindow(position);
        if (bottomBar > 0 && bottomBar == getPaddingBottom())
            capture(bottom, position[1] + page.getHeight() - 1 - sampleInset);
    }

    private void capture(Edge edge, int y) {
        if (edge.busy || y < 0 || y >= window.getDecorView().getHeight()) return;
        int current = generation;
        Rect source = new Rect(position[0], y, position[0] + page.getWidth(), y + 1);
        edge.busy = true;
        try {
            PixelCopy.request(window, source, edge.back, result -> {
                edge.busy = false;
                if (current != generation) { requestSample(); return; }
                if (result != PixelCopy.SUCCESS || (edge.valid && edge.front.sameAs(edge.back))) return;
                Bitmap swap = edge.front; edge.front = edge.back; edge.back = swap; edge.valid = true;
                double luminance = 0;
                for (int x = 0; x < edge.front.getWidth(); x++)
                    luminance += ColorUtils.calculateLuminance(edge.front.getPixel(x, 0));
                boolean lightSurface = luminance / edge.front.getWidth() > 0.18;
                if (edge == top) icons.setAppearanceLightStatusBars(lightSurface);
                else icons.setAppearanceLightNavigationBars(lightSurface);
                invalidate();
            }, main);
        } catch (IllegalArgumentException unavailableSurface) { edge.busy = false; }
    }

    @Override protected void onDraw(Canvas canvas) {
        super.onDraw(canvas);
        if (top.valid) {
            destination.set(0, 0, getWidth(), getPaddingTop());
            canvas.drawBitmap(top.front, null, destination, paint);
        }
        if (bottom.valid && bottomBar == getPaddingBottom()) {
            destination.set(0, getHeight() - bottomBar, getWidth(), getHeight());
            canvas.drawBitmap(bottom.front, null, destination, paint);
        }
    }
    @Override protected void onDetachedFromWindow() {
        generation++; page = null; removeCallbacks(sample); scheduled = false;
        super.onDetachedFromWindow();
    }
    private static final class Edge {
        Bitmap front = Bitmap.createBitmap(32, 1, Bitmap.Config.ARGB_8888);
        Bitmap back = Bitmap.createBitmap(32, 1, Bitmap.Config.ARGB_8888);
        boolean busy, valid;
    }
}
