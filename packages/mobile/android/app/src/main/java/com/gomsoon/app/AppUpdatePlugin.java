package com.gomsoon.app;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Downloads a release's APK and opens Android's installer on it. The page names a release tag and
 * nothing else: where the file comes from, and what it must be, is decided here.
 */
@CapacitorPlugin(name = "AppUpdate")
public class AppUpdatePlugin extends Plugin {

    private static final long MAX_DOWNLOAD_BYTES = 300L * 1024 * 1024;

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    // Shared by every instance: Android can recreate the activity while a download is still writing.
    private static final AtomicBoolean running = new AtomicBoolean();

    // Both only touched on the main thread, and shared so that a recreated activity picks the file up.
    private static boolean inFront = true;
    private static File waiting;

    private static final class Rejected extends Exception {
        Rejected(String code) {
            super(code);
        }
    }

    @PluginMethod
    public void install(PluginCall call) {
        String tag = call.getString("tag");
        String version = UpdateRules.versionOfTag(tag);
        if (version == null) {
            fail(call, "bad-tag");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getContext().getPackageManager().canRequestPackageInstalls()) {
            openInstallPermissionSettings();
            fail(call, "needs-permission");
            return;
        }
        if (!running.compareAndSet(false, true)) {
            fail(call, "busy");
            return;
        }
        worker.execute(() -> {
            try {
                File apk = downloadVerified(tag, UpdateRules.apkName(version));
                openInstallerWhenInFront(apk);
                call.resolve();
            } catch (Rejected rejected) {
                fail(call, rejected.getMessage());
            } catch (IOException | NoSuchAlgorithmException | PackageManager.NameNotFoundException | RuntimeException error) {
                fail(call, "download-failed");
            } finally {
                running.set(false);
            }
        });
    }

    @Override
    protected void handleOnResume() {
        inFront = true;
        if (waiting != null) {
            File apk = waiting;
            waiting = null;
            openInstaller(apk);
        }
    }

    @Override
    protected void handleOnPause() {
        inFront = false;
    }

    @Override
    protected void handleOnDestroy() {
        worker.shutdown();
    }

    // Android silently drops an installer opened from the background, so it waits for the app.
    private void openInstallerWhenInFront(File apk) {
        getActivity().runOnUiThread(() -> {
            if (inFront) openInstaller(apk);
            else waiting = apk;
        });
    }

    private static void fail(PluginCall call, String code) {
        call.reject(code, code);
    }

    private void openInstallPermissionSettings() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        Uri self = Uri.parse("package:" + getContext().getPackageName());
        try {
            getActivity().startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, self));
        } catch (ActivityNotFoundException ignored) {
            // The caller still learns that the permission is missing.
        }
    }

    private File downloadVerified(String tag, String name)
        throws IOException, NoSuchAlgorithmException, PackageManager.NameNotFoundException, Rejected {
        ByteArrayOutputStream checksums = new ByteArrayOutputStream();
        fetch(UpdateRules.downloadUrl(tag, UpdateRules.CHECKSUM_FILE), checksums, 64 * 1024);
        String expected = UpdateRules.checksumFor(checksums.toString("UTF-8"), name);
        if (expected == null) throw new Rejected("no-checksum");

        File directory = new File(getContext().getCacheDir(), "updates");
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("Cannot create " + directory);
        // Only the download at hand is kept.
        File[] earlier = directory.listFiles();
        if (earlier != null) {
            for (File file : earlier) file.delete();
        }
        File apk = new File(directory, name);
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (OutputStream file = new FileOutputStream(apk)) {
            fetch(UpdateRules.downloadUrl(tag, name), new java.security.DigestOutputStream(file, digest), MAX_DOWNLOAD_BYTES);
        }

        String rejection = hex(digest.digest()).equals(expected) ? inspect(apk) : "wrong-checksum";
        if (rejection != null) {
            apk.delete();
            throw new Rejected(rejection);
        }
        return apk;
    }

    private static void fetch(String url, OutputStream out, long limit) throws IOException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setConnectTimeout(15_000);
        connection.setReadTimeout(30_000);
        try {
            if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) {
                throw new IOException("Download answered " + connection.getResponseCode());
            }
            try (InputStream in = connection.getInputStream()) {
                byte[] buffer = new byte[64 * 1024];
                long total = 0;
                for (int read = in.read(buffer); read >= 0; read = in.read(buffer)) {
                    total += read;
                    if (total > limit) throw new IOException("Download is too large");
                    out.write(buffer, 0, read);
                }
                out.flush();
            }
        } finally {
            connection.disconnect();
        }
    }

    @SuppressWarnings("deprecation")
    private String inspect(File apk) throws PackageManager.NameNotFoundException, NoSuchAlgorithmException {
        Context context = getContext();
        PackageManager packages = context.getPackageManager();
        // Some Android versions leave the newer signing field empty for a file, so ask for both.
        int flags = PackageManager.GET_SIGNATURES;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) flags |= PackageManager.GET_SIGNING_CERTIFICATES;
        PackageInfo own = packages.getPackageInfo(context.getPackageName(), flags);
        PackageInfo downloaded = packages.getPackageArchiveInfo(apk.getPath(), flags);
        if (downloaded == null) return "not-an-app";
        return UpdateRules.rejection(
            context.getPackageName(), versionCode(own), signers(own),
            downloaded.packageName, versionCode(downloaded), signers(downloaded)
        );
    }

    @SuppressWarnings("deprecation")
    private static long versionCode(PackageInfo info) {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? info.getLongVersionCode() : info.versionCode;
    }

    @SuppressWarnings("deprecation")
    private static Set<String> signers(PackageInfo info) throws NoSuchAlgorithmException {
        Signature[] signatures = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && info.signingInfo != null
            ? info.signingInfo.getApkContentsSigners()
            : info.signatures;
        Set<String> digests = new HashSet<>();
        if (signatures == null) return digests;
        for (Signature signature : signatures) {
            digests.add(hex(MessageDigest.getInstance("SHA-256").digest(signature.toByteArray())));
        }
        return digests;
    }

    private static String hex(byte[] bytes) {
        StringBuilder text = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) text.append(String.format("%02x", value));
        return text.toString();
    }

    private void openInstaller(File apk) {
        // Not the activity, which may be gone by the time the download ends.
        Context context = getContext().getApplicationContext();
        Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", apk);
        Intent install = new Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(install);
    }
}
