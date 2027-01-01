package com.gomsoon.app;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.os.Parcelable;
import android.provider.OpenableColumns;
import android.widget.Toast;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

/**
 * Receives a share, copies it onto the phone while the other app still allows reading it, and then
 * opens Gomsoon. The app itself never holds the share's intent, which Android would hand over again
 * when it restarts the app.
 */
public class ShareActivity extends Activity {

    private static final String SHARE_ID = "shareId";
    private static final long CUT_OFF_MS = 60 * 60 * 1000;

    private String shareId;
    private volatile boolean cancelled = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_share);
        shareId = savedInstanceState == null ? null : savedInstanceState.getString(SHARE_ID);
        if (shareId == null) shareId = UUID.randomUUID().toString();
        Intent intent = getIntent();
        boolean again = (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0;
        if (again && savedInstanceState == null) {
            openApp();
            return;
        }
        new Thread(() -> {
            // When Android rebuilds this screen, the new copy waits for the one under way and finds it done.
            synchronized (shareId.intern()) {
                keep(intent);
            }
            runOnUiThread(() -> {
                if (!cancelled && !isDestroyed()) openApp();
            });
        }, "share-copy").start();
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putString(SHARE_ID, shareId);
    }

    @Override
    protected void onDestroy() {
        if (isFinishing()) cancelled = true;
        super.onDestroy();
    }

    private void openApp() {
        startActivity(
            new Intent(this, MainActivity.class)
                .setAction(Intent.ACTION_MAIN)
                .addCategory(Intent.CATEGORY_LAUNCHER)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        );
        finish();
    }

    private void keep(Intent intent) {
        ShareInbox inbox = new ShareInbox(new File(getFilesDir(), SharePlugin.FOLDER));
        ShareInbox.Incoming incoming = null;
        try {
            inbox.sweep(System.currentTimeMillis() - CUT_OFF_MS);
            incoming = inbox.receive(shareId);
            if (incoming == null) return;
            CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
            incoming.text(ShareInbox.joined(intent.getStringExtra(Intent.EXTRA_SUBJECT), text == null ? null : text.toString()));
            for (Uri uri : streams(intent)) {
                if (cancelled) break;
                incoming.image(name(uri), getContentResolver().getType(uri), () -> open(uri));
            }
            if (cancelled) incoming.discard();
            else incoming.commit(System.currentTimeMillis());
        } catch (IOException | RuntimeException e) {
            if (incoming != null) incoming.discard();
            runOnUiThread(() ->
                Toast.makeText(this, R.string.share_failed, Toast.LENGTH_LONG).show()
            );
        }
    }

    @SuppressWarnings("deprecation")
    private static List<Uri> streams(Intent intent) {
        List<Parcelable> found = new ArrayList<>();
        if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            List<Parcelable> many = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (many != null) found.addAll(many);
        } else {
            found.add(intent.getParcelableExtra(Intent.EXTRA_STREAM));
        }
        List<Uri> uris = new ArrayList<>();
        for (Parcelable item : found) if (item instanceof Uri) uris.add((Uri) item);
        // Some apps attach what they share only here.
        ClipData clip = uris.isEmpty() ? intent.getClipData() : null;
        for (int i = 0; clip != null && i < clip.getItemCount(); i++) {
            if (clip.getItemAt(i).getUri() != null) uris.add(clip.getItemAt(i).getUri());
        }
        return uris;
    }

    private InputStream open(Uri uri) throws IOException {
        if (!allowed(uri)) throw new SecurityException("Not shared by another app");
        InputStream in = getContentResolver().openInputStream(uri);
        if (in == null) throw new FileNotFoundException();
        return in;
    }

    private boolean allowed(Uri uri) {
        String authority = uri.getAuthority();
        // A work profile puts its user number before the authority.
        ProviderInfo provider = authority == null
            ? null
            : getPackageManager().resolveContentProvider(authority.substring(authority.lastIndexOf('@') + 1), 0);
        return ShareInbox.mayOpen(uri.getScheme(), provider == null ? null : provider.packageName, getPackageName());
    }

    private String name(Uri uri) {
        String shown = null;
        if (allowed(uri)) {
            ContentResolver resolver = getContentResolver();
            try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
                if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) shown = cursor.getString(0);
            } catch (RuntimeException ignored) {
                // Some apps share the image but not its name.
            }
        }
        return shown;
    }
}
