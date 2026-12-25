package com.gomsoon.app;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.app.ActivityCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.android.gms.common.ConnectionResult;
import com.google.android.gms.common.GoogleApiAvailabilityLight;
import com.google.android.gms.tasks.Task;
import com.google.android.gms.tasks.Tasks;
import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;
import java.lang.ref.WeakReference;

/** Lets the page turn notifications on and off, and tells it which one was tapped. */
@CapacitorPlugin(
    name = "Push",
    permissions = @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
)
public class PushPlugin extends Plugin {

    private static volatile WeakReference<PushPlugin> current = new WeakReference<>(null);
    private static volatile String visibleChat;
    private static volatile boolean inFront;
    /** Giving up the last address. A new one is only asked for after that, or it would go too. */
    private static volatile Task<Void> addressDeleted = Tasks.forResult(null);

    static boolean isLookingAt(String chatId) {
        return chatId.equals(visibleChat);
    }

    /** False when no page is in front, which may then be unable to tell the Mac. */
    static boolean tokenChanged() {
        PushPlugin plugin = current.get();
        if (plugin == null) return false;
        plugin.notifyListeners("tokenChanged", new JSObject());
        return inFront;
    }

    /** Gives up this phone's address, so that Google takes nothing more for it. */
    static void deleteAddress() {
        FirebaseMessaging messaging = FirebaseMessaging.getInstance();
        messaging.setAutoInitEnabled(false);
        addressDeleted = messaging.deleteToken();
    }

    @Override
    public void load() {
        current = new WeakReference<>(this);
        open(getActivity().getIntent());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        // Android would hand the first one over again to an activity it makes anew.
        getActivity().setIntent(intent);
        open(intent);
    }

    @Override
    protected void handleOnResume() {
        inFront = true;
    }

    @Override
    protected void handleOnPause() {
        inFront = false;
        visibleChat = null;
    }

    @Override
    protected void handleOnDestroy() {
        if (current.get() == this) current = new WeakReference<>(null);
    }

    private void open(Intent intent) {
        String id = intent == null ? null : intent.getStringExtra(PushNotices.EXTRA_ID);
        // From the list of recent apps, Android hands over the tap that once started the app.
        if (id == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return;
        String type = intent.getStringExtra(PushNotices.EXTRA_TYPE);
        String target = intent.getStringExtra(PushNotices.EXTRA_TARGET);
        if (!PushInbox.isTarget(type, target) || !new PushStore(getContext()).openOnce(id)) return;
        // Kept until the page listens, which it does not yet do when the tap started the app.
        notifyListeners("open", new JSObject().put("type", type).put("id", target), true);
    }

    private boolean available() {
        return !FirebaseApp.getApps(getContext()).isEmpty()
            && GoogleApiAvailabilityLight.getInstance().isGooglePlayServicesAvailable(getContext()) == ConnectionResult.SUCCESS;
    }

    /** `granted`; `prompt` while Android would still ask; `denied` once only its settings help. */
    private String permission() {
        if (new PushNotices(getContext()).allowed()) return "granted";
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return "denied";
        if (getPermissionState("notifications") == PermissionState.GRANTED) return "denied";
        boolean asksAgain = ActivityCompat.shouldShowRequestPermissionRationale(
            getActivity(), Manifest.permission.POST_NOTIFICATIONS
        );
        return asksAgain || !new PushStore(getContext()).asked() ? "prompt" : "denied";
    }

    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(new JSObject().put("available", available()).put("permission", permission()));
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if ("prompt".equals(permission())) {
            requestPermissionForAlias("notifications", call, "permissionAnswered");
        } else {
            status(call);
        }
    }

    @PermissionCallback
    private void permissionAnswered(PluginCall call) {
        new PushStore(getContext()).setAsked();
        status(call);
    }

    /** Gives the page what the Mac needs to reach this phone. */
    @PluginMethod
    public void register(PluginCall call) {
        String deviceId = call.getString("deviceId", "");
        if (deviceId.isEmpty() || !available()) {
            call.reject("unavailable", "unavailable");
            return;
        }
        FirebaseMessaging messaging = FirebaseMessaging.getInstance();
        messaging.setAutoInitEnabled(true);
        addressDeleted.continueWithTask(deleted -> messaging.getToken()).addOnCompleteListener(task -> {
            if (!task.isSuccessful()) {
                call.reject("no-token", "no-token");
                return;
            }
            String key = new PushStore(getContext()).keyFor(deviceId);
            new PushNotices(getContext()).cancel(PushService.RECONNECT);
            call.resolve(new JSObject().put("token", task.getResult()).put("key", key));
        });
    }

    /** Stops notifications on this phone, also when the Mac cannot be told. */
    @PluginMethod
    public void unregister(PluginCall call) {
        new PushStore(getContext()).forget();
        new PushNotices(getContext()).cancelAll();
        // The Mac hears that the address is gone the next time it uses it.
        if (available()) deleteAddress();
        call.resolve();
    }

    /** The chat in front of the user, whose notifications are no longer needed. */
    @PluginMethod
    public void lookAt(PluginCall call) {
        String chatId = call.getString("chatId");
        visibleChat = chatId;
        if (chatId != null) new PushNotices(getContext()).cancelChat(chatId);
        call.resolve();
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        String app = getContext().getPackageName();
        Intent settings = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, app)
            : new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", app, null));
        try {
            getActivity().startActivity(settings);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("no-settings", "no-settings");
        }
    }
}
