package app.tiance.mobile;

import android.content.res.AssetManager;
import android.net.Uri;
import android.webkit.MimeTypeMap;
import android.webkit.WebResourceResponse;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.IOException;
import java.util.Collections;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class WorkspaceAssets {
    private static final Pattern VERSIONED = Pattern.compile("/app/_builds/[0-9a-f]{64}/(.+)");
    // Same immutable filename contract as the desktop static server and relay.
    private static final Pattern IMMUTABLE = Pattern.compile(
        "assets/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8,}\\.(?:m?js|css|woff2?|[ot]tf|png|jpe?g|webp|gif|svg|ico|wasm)");
    private static final Pattern PUBLIC_NAME = Pattern.compile("[A-Za-z0-9_@.+-]+(?:/[A-Za-z0-9_@.+-]+)*");
    private final AssetManager assets;
    private final String prefix;
    WorkspaceAssets(AssetManager assets) throws IOException {
        this.assets = assets;
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(assets.open("workspace-build.txt"), "US-ASCII"))) {
            prefix = "/app/_builds/" + reader.readLine() + "/";
        }
    }
    WebResourceResponse open(Uri uri) {
        String path = uri.getEncodedPath();
        if (path == null || !path.startsWith("/app/") || path.contains("..")) return null;
        String name;
        if (path.startsWith(prefix)) {
            name = path.substring(prefix.length());
            if (!PUBLIC_NAME.matcher(name).matches()) return null;
        } else {
            Matcher versioned = VERSIONED.matcher(path);
            name = versioned.matches() ? versioned.group(1) : path.substring("/app/".length());
            if (!IMMUTABLE.matcher(name).matches()) return null;
        }
        String ext = MimeTypeMap.getFileExtensionFromUrl(name);
        String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        if ("js".equals(ext) || "mjs".equals(ext)) mime = "text/javascript";
        if ("wasm".equals(ext)) mime = "application/wasm";
        if ("css".equals(ext)) mime = "text/css";
        try {
            return new WebResourceResponse(mime == null ? "application/octet-stream" : mime, null, 200, "OK",
                Collections.singletonMap("Cache-Control", "public, max-age=31536000, immutable"), assets.open("workspace/" + name));
        } catch (IOException missing) { return null; }
    }
}
