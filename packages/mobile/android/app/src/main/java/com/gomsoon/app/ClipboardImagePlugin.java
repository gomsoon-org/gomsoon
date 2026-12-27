package com.gomsoon.app;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.Context;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Reads an image from the Android clipboard for the composer's "Paste image" action. */
@CapacitorPlugin(name = "ClipboardImage")
public class ClipboardImagePlugin extends Plugin {

    private final ExecutorService io = Executors.newSingleThreadExecutor();

    private static final class Candidate {
        final Uri uri;
        final String mimeType;
        final boolean typedStream;

        Candidate(Uri uri, String mimeType, boolean typedStream) {
            this.uri = uri;
            this.mimeType = mimeType;
            this.typedStream = typedStream;
        }
    }

    @Override
    protected void handleOnDestroy() {
        io.shutdownNow();
    }

    @PluginMethod
    public void readImage(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) {
            resolveStatus(call, "unreadable");
            return;
        }
        activity.runOnUiThread(() -> {
            Candidate candidate;
            try {
                candidate = findImageCandidate(getContext());
            } catch (RuntimeException e) {
                resolveStatus(call, "unreadable");
                return;
            }
            if (candidate == null) {
                resolveStatus(call, "empty");
                return;
            }
            Context appContext = getContext().getApplicationContext();
            io.execute(() -> readCandidate(appContext, candidate, call));
        });
    }

    private static Candidate findImageCandidate(Context context) {
        ClipboardManager manager = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
        if (manager == null || !manager.hasPrimaryClip()) return null;
        ClipData clip = manager.getPrimaryClip();
        if (clip == null || clip.getItemCount() == 0) return null;

        ContentResolver resolver = context.getContentResolver();
        ClipDescription description = clip.getDescription();
        String descriptionMime = firstImageMime(description);

        for (int i = 0; i < clip.getItemCount(); i++) {
            Uri uri = clip.getItemAt(i).getUri();
            if (uri == null) continue;

            String directMime = resolver.getType(uri);
            if (ClipboardImageRules.isImageMime(directMime)) {
                return new Candidate(uri, directMime, false);
            }

            String[] streamTypes = resolver.getStreamTypes(uri, "image/*");
            if (streamTypes != null) {
                for (String streamMime : streamTypes) {
                    if (ClipboardImageRules.isImageMime(streamMime)) {
                        return new Candidate(uri, streamMime, true);
                    }
                }
            }

            if (ClipboardImageRules.isImageMime(descriptionMime)) {
                return new Candidate(uri, descriptionMime, false);
            }
        }
        return null;
    }

    private static String firstImageMime(ClipDescription description) {
        if (description == null) return null;
        String wildcard = null;
        for (int i = 0; i < description.getMimeTypeCount(); i++) {
            String mime = description.getMimeType(i);
            if (ClipboardImageRules.isConcreteImageMime(mime)) return mime;
            if (ClipboardImageRules.isImageMime(mime)) wildcard = mime;
        }
        return wildcard;
    }

    private static void readCandidate(Context context, Candidate candidate, PluginCall call) {
        ContentResolver resolver = context.getContentResolver();
        try {
            byte[] bytes = readUriBytes(resolver, candidate);
            if (bytes == null) {
                resolveStatus(call, "too-large");
                return;
            }
            if (bytes.length == 0) {
                resolveStatus(call, "unreadable");
                return;
            }
            String mimeType = ClipboardImageRules.detectMimeType(bytes, candidate.mimeType);
            if (mimeType == null) {
                resolveStatus(call, "empty");
                return;
            }
            String displayName = queryDisplayName(resolver, candidate.uri);
            String name = ClipboardImageRules.fileName(displayName, mimeType);
            String encoded = Base64.encodeToString(bytes, Base64.NO_WRAP);
            call.resolve(
                new JSObject()
                    .put("status", "ok")
                    .put("data", encoded)
                    .put("mimeType", mimeType)
                    .put("name", name)
            );
        } catch (OutOfMemoryError e) {
            resolveStatus(call, "too-large");
        } catch (SecurityException | IOException | IllegalArgumentException e) {
            resolveStatus(call, "unreadable");
        }
    }

    /** Returns null when the stream exceeds MAX_IMAGE_BYTES. */
    private static byte[] readUriBytes(ContentResolver resolver, Candidate candidate) throws IOException {
        if (candidate.typedStream) {
            try (AssetFileDescriptor afd = resolver.openTypedAssetFileDescriptor(candidate.uri, candidate.mimeType, null)) {
                if (afd == null) throw new IOException("No file descriptor for clipboard image");
                try (InputStream in = afd.createInputStream()) {
                    return readBounded(in, ClipboardImageRules.MAX_IMAGE_BYTES);
                }
            }
        }
        try (InputStream in = resolver.openInputStream(candidate.uri)) {
            if (in == null) throw new IOException("No stream for clipboard image");
            return readBounded(in, ClipboardImageRules.MAX_IMAGE_BYTES);
        }
    }

    private static byte[] readBounded(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[16 * 1024];
        int total = 0;
        int read;
        while ((read = in.read(buffer)) != -1) {
            total += read;
            if (total > maxBytes) return null;
            out.write(buffer, 0, read);
        }
        return out.toByteArray();
    }

    private static String queryDisplayName(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (index >= 0) return cursor.getString(index);
            }
        } catch (RuntimeException ignored) {
            // Some clipboard providers disallow metadata queries even when the stream is readable.
        }
        return null;
    }

    private static void resolveStatus(PluginCall call, String status) {
        call.resolve(new JSObject().put("status", status));
    }
}
