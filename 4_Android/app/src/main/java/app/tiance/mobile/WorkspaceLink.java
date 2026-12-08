package app.tiance.mobile;

import java.net.URI;
import java.util.Locale;

final class WorkspaceLink {
    final String host;
    final String url;

    private WorkspaceLink(String host, String secret) {
        this.host = host;
        this.url = "https://" + host + "/#" + secret;
    }

    static WorkspaceLink parse(String value) {
        try {
            URI uri = URI.create(value.trim());
            String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
            String path = uri.getRawPath();
            String secret = uri.getRawFragment();
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getRawUserInfo() != null ||
                    uri.getPort() != -1 || uri.getRawQuery() != null ||
                    !host.matches("w-[0-9a-f]{32}\\.tiance\\.app") ||
                    (!path.isEmpty() && !path.equals("/")) || secret == null || !secret.matches("[0-9a-f]{64}"))
                return null;
            return new WorkspaceLink(host, secret);
        } catch (IllegalArgumentException error) { return null; }
    }
}
