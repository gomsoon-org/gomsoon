package com.gomsoon.app;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Base64;
import androidx.annotation.NonNull;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Receives what the paired Mac sends, also while the app is closed. */
public class PushService extends FirebaseMessagingService {

    static final String RECONNECT = "reconnect";

    /** How long a late notification stays silent, for the message that takes it back to arrive. */
    private static final long WAIT_MS = 3_000;

    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        PushStore store = new PushStore(this);
        byte[] key = store.key();
        String data = message.getData().get("m");
        if (key == null || data == null) return;
        try {
            String text = PushCrypto.decrypt(key, Base64.decode(data, Base64.DEFAULT));
            // Not from the Mac this phone is paired with now.
            if (text == null) return;
            handle(store, new JSONObject(text), message.getSentTime());
        } catch (JSONException | IllegalArgumentException ignored) {
            // From a newer Mac app that says something this version does not know.
        }
    }

    private void handle(PushStore store, JSONObject payload, long sentAt) throws JSONException {
        PushNotices notices = new PushNotices(this);
        switch (payload.getString("type")) {
            case "show":
                show(store, notices, payload, sentAt);
                break;
            case "dismiss":
                JSONArray listed = payload.getJSONArray("ids");
                List<String> ids = new ArrayList<>();
                for (int i = 0; i < listed.length(); i += 1) ids.add(listed.getString(i));
                store.dismiss(ids);
                for (String id : ids) notices.cancel(id);
                break;
            case "unpair":
                store.forget();
                notices.cancelAll();
                PushPlugin.deleteAddress();
                break;
            default:
                break;
        }
    }

    private void show(PushStore store, PushNotices notices, JSONObject payload, long sentAt) throws JSONException {
        String id = payload.getString("id");
        String title = payload.getString("title");
        String body = payload.getString("body");
        long at = payload.getLong("at");
        JSONObject target = payload.optJSONObject("target");
        String type = target == null ? null : target.optString("type");
        String about = target == null ? null : target.optString("chat".equals(type) ? "chatId" : "scheduleId");
        boolean opens = PushInbox.isTarget(type, about);
        if (opens && "chat".equals(type) && PushPlugin.isLookingAt(about)) return;

        PushInbox.Arrival arrival = store.arrive(id, sentAt, System.currentTimeMillis());
        if (arrival == PushInbox.Arrival.IGNORE) return;
        boolean waits = arrival == PushInbox.Arrival.WAIT;
        String shownType = opens ? type : null;
        notices.show(id, title, body, at, shownType, about, waits);
        if (!waits) return;
        later(() -> {
            // Taken back, opened or swiped away in the meantime.
            if (store.mayStillRing(id) && notices.isShown(id)) {
                notices.show(id, title, body, at, shownType, about, false);
            }
        });
    }

    /** Runs after the wait. Messages are handled one by one, so waiting here would hold up the next. */
    private void later(Runnable run) {
        PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
        PowerManager.WakeLock awake = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "gomsoon:push");
        awake.acquire(WAIT_MS + 2_000);
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            try {
                run.run();
            } finally {
                if (awake.isHeld()) awake.release();
            }
        }, WAIT_MS);
    }

    /** The push service gave up on what it kept for this phone, because there was too much of it. */
    @Override
    public void onDeletedMessages() {
        if (new PushStore(this).key() == null) return;
        new PushNotices(this).show(
            "missed",
            getString(R.string.app_name),
            getString(R.string.notifications_missed),
            System.currentTimeMillis(), null, null, false
        );
    }

    @Override
    public void onNewToken(@NonNull String token) {
        if (PushPlugin.tokenChanged() || new PushStore(this).key() == null) return;
        // Only the page can tell the Mac, which it does when it next connects.
        new PushNotices(this).show(
            RECONNECT,
            getString(R.string.app_name),
            getString(R.string.notifications_reconnect),
            System.currentTimeMillis(), null, null, false
        );
    }
}
