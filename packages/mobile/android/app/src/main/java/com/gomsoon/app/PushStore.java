package com.gomsoon.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;
import java.util.Collection;

/** What this phone keeps for notifications. All of it belongs to one pairing. */
final class PushStore {

    private static final Object LOCK = new Object();

    private final SharedPreferences values;

    PushStore(Context context) {
        values = context.getApplicationContext().getSharedPreferences("push", Context.MODE_PRIVATE);
    }

    /** The key for this pairing, made on first use. Another pairing gets another key. */
    String keyFor(String deviceId) {
        synchronized (LOCK) {
            String key = values.getString("key", null);
            if (key != null && deviceId.equals(values.getString("device", null))) return key;
            key = Base64.encodeToString(PushCrypto.newKey(), Base64.NO_WRAP);
            values.edit()
                .putString("key", key)
                .putString("device", deviceId)
                .remove("shown")
                .remove("dismissed")
                .commit();
            return key;
        }
    }

    /** The key, or null while this phone gets no notifications. */
    byte[] key() {
        String key = values.getString("key", null);
        return key == null ? null : Base64.decode(key, Base64.NO_WRAP);
    }

    void forget() {
        synchronized (LOCK) {
            values.edit().remove("key").remove("device").remove("shown").remove("dismissed").commit();
        }
    }

    private PushInbox inbox() {
        return new PushInbox(values.getString("shown", ""), values.getString("dismissed", ""));
    }

    private void save(PushInbox inbox) {
        // Written before the notification appears, so that a repeat after a crash is still known.
        values.edit().putString("shown", inbox.shown()).putString("dismissed", inbox.dismissed()).commit();
    }

    PushInbox.Arrival arrive(String id, long sentAt, long now) {
        synchronized (LOCK) {
            PushInbox inbox = inbox();
            PushInbox.Arrival arrival = inbox.arrive(id, sentAt, now);
            save(inbox);
            return arrival;
        }
    }

    void dismiss(Collection<String> ids) {
        synchronized (LOCK) {
            PushInbox inbox = inbox();
            inbox.dismiss(ids);
            save(inbox);
        }
    }

    boolean mayStillRing(String id) {
        synchronized (LOCK) {
            return inbox().mayStillRing(id);
        }
    }

    /** Whether Android's permission question has been shown. */
    boolean asked() {
        return values.getBoolean("asked", false);
    }

    void setAsked() {
        values.edit().putBoolean("asked", true).apply();
    }

    /** True the first time a notification is opened. Android hands an old one over again. */
    boolean openOnce(String id) {
        if (id.equals(values.getString("opened", null))) return false;
        values.edit().putString("opened", id).apply();
        return true;
    }
}
