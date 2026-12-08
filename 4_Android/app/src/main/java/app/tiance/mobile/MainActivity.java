package app.tiance.mobile;

import android.Manifest;
import android.app.ActivityManager;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Canvas;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Bundle;
import android.text.InputType;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.*;
import androidx.activity.ComponentActivity;
import androidx.activity.result.ActivityResultLauncher;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.journeyapps.barcodescanner.ScanContract;
import com.journeyapps.barcodescanner.ScanOptions;
import com.google.zxing.client.android.Intents;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;

public class MainActivity extends ComponentActivity {
    private static final int PICK = 11, MEDIA = 12;
    private static final String SCAN = "app.tiance.mobile.SCAN", CONNECTIONS = "app.tiance.mobile.CONNECTIONS";
    private SystemBarFrame frame;
    private WebView web;
    private final ActivityResultLauncher<ScanOptions> scanner = registerForActivityResult(new ScanContract(), result -> {
        if (web != null) return;
        if (result.getContents() != null) {
            WorkspaceLink link = WorkspaceLink.parse(result.getContents());
            if (link == null) toast("此二维码没有包含完整的天策专属链接");
            else connect(link, "");
        } else if (result.getOriginalIntent() != null &&
                result.getOriginalIntent().getBooleanExtra(Intents.Scan.MISSING_CAMERA_PERMISSION, false)) {
            toast("扫码需要相机权限，也可以使用专属链接连接");
        }
    });
    private LinkStore links;
    private WorkspaceAssets assets;
    private PermissionRequest pendingMedia;
    private ValueCallback<Uri[]> picker;
    private String host;
    private boolean foreground;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        links = new LinkStore(this);
        frame = new SystemBarFrame(getWindow());
        setContentView(frame);
        try { assets = new WorkspaceAssets(getAssets()); } catch (IOException ignored) { /* Use relay assets. */ }
        if (saved == null && handleShortcut(getIntent())) return;
        String previous = saved == null ? links.lastHost() : saved.getString("host");
        if (previous != null && links.hosts().contains(previous)) open(previous, "https://" + previous + "/app/");
        else chooser();
    }
    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent); setIntent(intent); handleShortcut(intent);
    }
    private boolean handleShortcut(Intent intent) {
        if (!CONNECTIONS.equals(intent.getAction()) && !SCAN.equals(intent.getAction())) return false;
        chooser();
        if (SCAN.equals(intent.getAction())) frame.post(this::scan);
        return true;
    }
    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putString("host", host);
    }
    private int dp(int value) { return Math.round(getResources().getDisplayMetrics().density * value); }
    private Button action(String name, View.OnClickListener listener) {
        Button button = new Button(this, null, android.R.attr.borderlessButtonStyle);
        button.setText(name); button.setAllCaps(false); button.setOnClickListener(listener);
        return button;
    }
    private void chooser() {
        closeWeb();
        links.remember(null);
        ScrollView scroll = (ScrollView)getLayoutInflater().inflate(R.layout.connections, frame, false);
        View form = scroll.findViewById(R.id.connection_form);
        scroll.addOnLayoutChangeListener((view,l,t,r,b,ol,ot,or,ob) -> {
            int width = Math.min(r-l, dp(480));
            if (width > 0 && form.getLayoutParams().width != width) {
                ViewGroup.LayoutParams params = form.getLayoutParams(); params.width = width; form.setLayoutParams(params);
            }
        });
        scroll.findViewById(R.id.scan).setOnClickListener(v -> scan());
        scroll.findViewById(R.id.paste).setOnClickListener(v -> manualConnection());
        LinearLayout saved = scroll.findViewById(R.id.saved_devices);
        for (String device : new java.util.TreeSet<>(links.hosts())) {
            saved.setVisibility(View.VISIBLE);
            String label = "待连接设备";
            try { label = links.read(device).displayName(); }
            catch (Exception ignored) { /* The user can replace or remove a stale key. */ }
            LinearLayout row = new LinearLayout(this);
            Button target = action(label, v -> openSavedLink(device));
            target.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
            target.setSingleLine(); target.setEllipsize(TextUtils.TruncateAt.END);
            row.addView(target, new LinearLayout.LayoutParams(0, dp(48), 1));
            Button menu = action("⋯", v -> savedOptions(device));
            menu.setContentDescription(label + "的连接选项"); row.addView(menu, dp(48), dp(48)); saved.addView(row);
        }
        if (!links.hosts().isEmpty()) saved.addView(action("清除本机天策数据", v ->
            new AlertDialog.Builder(this).setMessage("删除本应用保存的所有链接、登录状态及会话缓存？")
                .setNegativeButton("取消", null).setPositiveButton("清除", (dialog, which) ->
                    ((ActivityManager)getSystemService(ACTIVITY_SERVICE)).clearApplicationUserData()).show()));
        frame.show(scroll);
    }
    private void manualConnection() {
        LinearLayout fields = new LinearLayout(this);
        fields.setOrientation(LinearLayout.VERTICAL); fields.setPadding(dp(24), dp(12), dp(24), 0);
        EditText address = new EditText(this);
        address.setSingleLine(); address.setHint("粘贴完整 TianceWeb 链接");
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        address.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        address.setSaveEnabled(false); fields.addView(address);
        EditText name = new EditText(this); name.setSingleLine(); name.setHint("设备备注（可选）"); fields.addView(name);
        AlertDialog dialog = new AlertDialog.Builder(this).setTitle("使用专属链接").setView(fields)
            .setNegativeButton("取消", null).setPositiveButton("连接", null).create();
        dialog.setOnShowListener(d -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            WorkspaceLink link = WorkspaceLink.parse(address.getText().toString());
            if (link == null) { address.setError("请粘贴桌面天策复制的完整 HTTPS 专属链接"); return; }
            dialog.dismiss(); connect(link, name.getText().toString().trim());
        }));
        dialog.show();
    }
    private void scan() {
        if (!getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
            toast("此设备没有摄像头，请使用专属链接"); return;
        }
        scanner.launch(new ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setBeepEnabled(false).setBarcodeImageEnabled(false).setOrientationLocked(false)
            .addExtra(Intents.Scan.SHOW_MISSING_CAMERA_PERMISSION_DIALOG, false)
            .setPrompt("将天策专属二维码放入取景框"));
    }
    private void connect(WorkspaceLink link, String name) {
        try {
            LinkStore.Entry previous = links.hosts().contains(link.host) ? links.read(link.host) : null;
            if (name.isEmpty() && previous != null) name = previous.note;
            links.save(link.host, new LinkStore.Entry(name, link.url, previous == null ? "" : previous.clientName));
            open(link.host, link.url);
        } catch (Exception error) { toast("无法安全保存链接，请检查设备存储后重试"); }
    }
    private void savedOptions(String device) {
        new AlertDialog.Builder(this).setItems(new String[]{"使用完整链接重新登录", "移除保存的链接"}, (dialog, which) -> {
            if (which == 1) { links.forget(device); chooser(); return; }
            openSavedLink(device);
        }).show();
    }
    private void openSavedLink(String device) {
        try {
            WorkspaceLink link = WorkspaceLink.parse(links.read(device).url);
            if (link == null || !link.host.equals(device)) throw new IllegalStateException();
            open(device, link.url);
        } catch (Exception error) { toast("请重新扫码或粘贴专属链接"); }
    }
    private boolean trusted(Uri uri, String device) {
        return device != null && "https".equals(uri.getScheme()) && device.equals(uri.getHost()) &&
            uri.getUserInfo() == null && (uri.getPort() == -1 || uri.getPort() == 443);
    }
    private void open(String device, String url) {
        closeWeb();
        host = device;
        links.remember(device);
        WebView page = new WebView(this) {
            @Override protected void onDraw(Canvas canvas) {
                super.onDraw(canvas); frame.requestSample();
            }
        };
        web = page;
        page.setBackgroundColor(0xff202020);
        WebSettings settings = page.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false); settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString() + " TianceAndroid/1");
        CookieManager.getInstance().setAcceptThirdPartyCookies(page, false);
        View connections = getLayoutInflater().inflate(R.layout.connection_navigation, frame, false);
        connections.findViewById(R.id.back_to_connections).setOnClickListener(v -> chooser());
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(page, "TianceAndroidNavigation", Collections.singleton("https://" + device),
                (view, message, origin, mainFrame, reply) -> {
                    if (web != view || !mainFrame || !trusted(origin, device) ||
                            message.getType() != androidx.webkit.WebMessageCompat.TYPE_STRING) return;
                    String action = message.getData();
                    if ("workspace".equals(action) || "entry".equals(action)) {
                        connections.setVisibility("workspace".equals(action) ? View.GONE : View.VISIBLE);
                        frame.requestSample();
                    } else if ("devices".equals(action)) {
                        view.post(() -> { if (web == view) chooser(); });
                    } else if (action != null && action.startsWith("name:")) {
                        try { links.updateClientName(device, action.substring(5)); }
                        catch (Exception ignored) { /* A missing entry can be paired again from the connection list. */ }
                    }
                });
        }
        page.setWebViewClient(new WebViewClient() {
            @Override public void onPageStarted(WebView view, String url, Bitmap favicon) {
                if (web == view) connections.setVisibility(View.VISIBLE);
            }
            @Override public void onPageFinished(WebView view, String url) {
                view.postVisualStateCallback(0, new WebView.VisualStateCallback() {
                    @Override public void onComplete(long id) { if (web == view) frame.requestSample(); }
                });
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                if (req.isForMainFrame() && trusted(req.getUrl(), device) &&
                        "/_tiance/access-ended".equals(req.getUrl().getPath()) && req.getUrl().getQuery() == null) {
                    view.post(() -> { if (web == view) chooser(); });
                    return true;
                }
                if (trusted(req.getUrl(), device)) return false;
                if (req.isForMainFrame() && req.hasGesture() && "https".equals(req.getUrl().getScheme())) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, req.getUrl()).addCategory(Intent.CATEGORY_BROWSABLE)); }
                    catch (android.content.ActivityNotFoundException ignored) { toast("没有可打开此链接的浏览器"); }
                }
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                if (assets != null && "GET".equals(req.getMethod()) && trusted(req.getUrl(), device))
                    return assets.open(req.getUrl());
                return null;
            }
        });
        page.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(PermissionRequest req) {
                if (web != page || !foreground || pendingMedia != null || !trusted(req.getOrigin(), device)) {
                    req.deny(); return;
                }
                ArrayList<String> missing = new ArrayList<>();
                for (String resource : req.getResources()) {
                    String permission = permissionFor(resource);
                    if (permission == null) { req.deny(); return; }
                    if (checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) missing.add(permission);
                }
                if (missing.isEmpty()) req.grant(req.getResources());
                else { pendingMedia = req; requestPermissions(missing.toArray(new String[0]), MEDIA); }
            }
            @Override public void onPermissionRequestCanceled(PermissionRequest req) {
                if (pendingMedia == req) pendingMedia = null;
            }
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (web != page || !trusted(Uri.parse(view.getUrl() == null ? "" : view.getUrl()), device)) return false;
                if (picker != null) picker.onReceiveValue(null);
                picker = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*");
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try { startActivityForResult(intent, PICK); }
                catch (android.content.ActivityNotFoundException ignored) { picker.onReceiveValue(null); picker = null; }
                return true;
            }
        });
        frame.showWorkspace(page, connections);
        page.loadUrl(url);
    }
    private String permissionFor(String resource) {
        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) return Manifest.permission.CAMERA;
        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) return Manifest.permission.RECORD_AUDIO;
        return null;
    }
    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code != MEDIA || pendingMedia == null) return;
        PermissionRequest req = pendingMedia; pendingMedia = null;
        if (!trusted(req.getOrigin(), host) || web == null || results.length == 0) { req.deny(); return; }
        for (String resource : req.getResources())
            if (checkSelfPermission(permissionFor(resource)) != PackageManager.PERMISSION_GRANTED) { req.deny(); return; }
        req.grant(req.getResources());
    }
    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code != PICK || picker == null) return;
        ArrayList<Uri> selected = new ArrayList<>();
        if (result == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                for (int n = 0; n < data.getClipData().getItemCount(); n++)
                    addDocument(selected, data.getClipData().getItemAt(n).getUri());
            } else addDocument(selected, data.getData());
        }
        picker.onReceiveValue(selected.isEmpty() ? null : selected.toArray(new Uri[0])); picker = null;
    }
    private void addDocument(ArrayList<Uri> list, Uri uri) {
        if (uri != null && "content".equals(uri.getScheme()) && !list.contains(uri)) list.add(uri);
    }
    private void toast(String text) { Toast.makeText(this, text, Toast.LENGTH_SHORT).show(); }
    private void closeWeb() {
        if (picker != null) { picker.onReceiveValue(null); picker = null; }
        if (pendingMedia != null) { pendingMedia.deny(); pendingMedia = null; }
        if (web != null) {
            ViewGroup parent = (ViewGroup)web.getParent();
            if (parent != null) parent.removeView(web);
            web.stopLoading(); web.setWebChromeClient(null); web.destroy(); web = null;
        }
        host = null;
    }
    @Override public void onBackPressed() {
        if (web == null) super.onBackPressed();
        else if (web.canGoBack()) web.goBack();
        else chooser();
    }
    @Override protected void onResume() { super.onResume(); foreground = true; if (web != null) web.onResume(); }
    @Override protected void onPause() {
        foreground = false; if (web != null) web.onPause(); CookieManager.getInstance().flush(); super.onPause();
    }
    @Override protected void onDestroy() { closeWeb(); super.onDestroy(); }
}
