package app.noor.quran;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;

/**
 * In-app update: download the release APK into the app cache, check it, then hand it to the system installer.
 *   download({ url, size?, sha256? }) -> { path, versionCode }   (emits "progress" { received, total })
 *   install() -> { started: true } | { needsPermission: true }   (opens the "install unknown apps" setting first time)
 *   info() -> { versionCode, versionName, canInstall }
 * Only https URLs on GitHub hosts are accepted. The APK must be this app (same package) with a higher versionCode;
 * Android itself refuses an APK signed with a different key.
 */
@CapacitorPlugin(name = "NoorUpdate")
public class NoorUpdatePlugin extends Plugin {

    private static final long MAX_BYTES = 200L * 1024 * 1024;
    private volatile boolean busy = false;

    private File apkFile() {
        File dir = new File(getContext().getCacheDir(), "updates");
        if (!dir.exists()) dir.mkdirs();
        return new File(dir, "noor-update.apk");
    }

    private long currentCode() throws Exception {
        PackageInfo pi = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
        return Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
    }

    private boolean canInstall() {
        return Build.VERSION.SDK_INT < 26 || getContext().getPackageManager().canRequestPackageInstalls();
    }

    private static boolean allowedHost(URL u) {
        String h = u.getHost().toLowerCase();
        return "https".equals(u.getProtocol()) && (h.equals("github.com") || h.endsWith(".github.com") || h.endsWith(".githubusercontent.com"));
    }

    @PluginMethod
    public void info(PluginCall call) {
        try {
            PackageInfo pi = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            JSObject o = new JSObject();
            o.put("versionCode", currentCode());
            o.put("versionName", pi.versionName);
            o.put("canInstall", canInstall());
            call.resolve(o);
        } catch (Exception e) {
            call.reject("info failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void download(PluginCall call) {
        final String url = call.getString("url", "");
        final long size = call.getLong("size", 0L);
        final String sha = call.getString("sha256", "");
        if (busy) { call.reject("busy"); return; }
        busy = true;
        new Thread(() -> {
            File out = apkFile();
            try {
                URL u = new URL(url);
                HttpURLConnection c = null;
                // follow redirects by hand (github.com -> objects/release-assets.githubusercontent.com), each hop checked
                for (int hop = 0; ; hop++) {
                    if (!allowedHost(u)) throw new Exception("host not allowed: " + u.getHost());
                    c = (HttpURLConnection) u.openConnection();
                    c.setInstanceFollowRedirects(false);
                    c.setConnectTimeout(20000);
                    c.setReadTimeout(30000);
                    c.setRequestProperty("Accept", "application/octet-stream");
                    int code = c.getResponseCode();
                    if (code >= 300 && code < 400) {
                        String loc = c.getHeaderField("Location");
                        c.disconnect();
                        if (loc == null || hop > 5) throw new Exception("bad redirect");
                        u = new URL(u, loc);
                        continue;
                    }
                    if (code != 200) throw new Exception("HTTP " + code);
                    break;
                }
                long total = c.getContentLengthLong();
                if (total <= 0) total = size;
                if (total > MAX_BYTES) throw new Exception("file too large");
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                long received = 0, lastEmit = 0;
                try (InputStream in = c.getInputStream(); FileOutputStream fo = new FileOutputStream(out)) {
                    byte[] buf = new byte[64 * 1024];
                    int n;
                    while ((n = in.read(buf)) > 0) {
                        received += n;
                        if (received > MAX_BYTES) throw new Exception("file too large");
                        fo.write(buf, 0, n);
                        md.update(buf, 0, n);
                        long now = System.currentTimeMillis();
                        if (now - lastEmit > 250) {
                            lastEmit = now;
                            JSObject p = new JSObject();
                            p.put("received", received);
                            p.put("total", total);
                            notifyListeners("progress", p);
                        }
                    }
                } finally {
                    c.disconnect();
                }
                if (size > 0 && received != size) throw new Exception("incomplete download (" + received + " of " + size + ")");
                if (sha != null && !sha.isEmpty()) {
                    StringBuilder sb = new StringBuilder();
                    for (byte b : md.digest()) sb.append(String.format("%02x", b));
                    if (!sb.toString().equalsIgnoreCase(sha)) throw new Exception("checksum mismatch");
                }
                PackageManager pm = getContext().getPackageManager();
                PackageInfo pi = pm.getPackageArchiveInfo(out.getAbsolutePath(), 0);
                if (pi == null) throw new Exception("not a valid APK");
                if (!getContext().getPackageName().equals(pi.packageName)) throw new Exception("APK is for another app");
                long newCode = Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
                if (newCode <= currentCode()) throw new Exception("not newer than the installed version");
                JSObject r = new JSObject();
                r.put("path", out.getAbsolutePath());
                r.put("versionCode", newCode);
                r.put("versionName", pi.versionName);
                call.resolve(r);
            } catch (Exception e) {
                out.delete();
                call.reject(e.getMessage() == null ? "download failed" : e.getMessage());
            } finally {
                busy = false;
            }
        }).start();
    }

    @PluginMethod
    public void install(PluginCall call) {
        File f = apkFile();
        if (!f.exists() || f.length() == 0) { call.reject("no downloaded update"); return; }
        try {
            if (!canInstall()) {
                Intent s = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()));
                s.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(s);
                JSObject o = new JSObject();
                o.put("needsPermission", true);
                call.resolve(o);
                return;
            }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, "application/vnd.android.package-archive");
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            JSObject o = new JSObject();
            o.put("started", true);
            call.resolve(o);
        } catch (Exception e) {
            call.reject("install failed: " + e.getMessage());
        }
    }
}
