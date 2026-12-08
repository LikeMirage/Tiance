package app.tiance.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Set;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class LinkStore {
    private final SharedPreferences saved;
    private final SharedPreferences navigation;
    private static final String ALIAS = "tiance-web-invitations-v1";
    LinkStore(Context context) {
        saved = context.getSharedPreferences("workspaces", Context.MODE_PRIVATE);
        navigation = context.getSharedPreferences("navigation", Context.MODE_PRIVATE);
    }
    Set<String> hosts() { return saved.getAll().keySet(); }
    String lastHost() { return navigation.getString("lastHost", null); }
    void remember(String host) { navigation.edit().putString("lastHost", host).apply(); }
    void forget(String host) {
        saved.edit().remove(host).apply();
        if (host.equals(lastHost())) navigation.edit().remove("lastHost").apply();
    }

    private SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(ALIAS)) return (SecretKey) store.getKey(ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }

    static final class Entry {
        final String note, url, clientName;
        Entry(String note, String url, String clientName) {
            this.note = note; this.url = url; this.clientName = clientName;
        }
        String displayName() {
            if (clientName.isEmpty()) return note.isEmpty() ? "待连接设备" : note;
            return note.isEmpty() || note.equals(clientName) ? clientName : clientName + " · " + note;
        }
        static Entry decode(String plaintext) {
            // Older encrypted entries contain just the note and the invitation URL.
            String[] fields = plaintext.split("\n", 3);
            if (fields.length < 2) throw new IllegalStateException("Invalid saved connection");
            return new Entry(fields[0], fields[1], fields.length == 3 ? fields[2] : "");
        }
    }

    void updateClientName(String host, String name) throws Exception {
        name = name.trim();
        if (name.isEmpty() || name.codePointCount(0, name.length()) > 128 || !saved.contains(host)) return;
        Entry entry = read(host);
        if (!name.equals(entry.clientName)) save(host, new Entry(entry.note, entry.url, name));
    }

    void save(String host, Entry entry) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        cipher.updateAAD(host.getBytes(StandardCharsets.UTF_8));
        byte[] data = cipher.doFinal((entry.note + "\n" + entry.url + "\n" + entry.clientName).getBytes(StandardCharsets.UTF_8));
        saved.edit().putString(host, Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + "." +
            Base64.encodeToString(data, Base64.NO_WRAP)).apply();
    }

    Entry read(String host) throws Exception {
        String[] parts = saved.getString(host, "").split("\\.", 2);
        if (parts.length != 2) throw new IllegalStateException();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
        cipher.updateAAD(host.getBytes(StandardCharsets.UTF_8));
        return Entry.decode(new String(cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), StandardCharsets.UTF_8));
    }
}
