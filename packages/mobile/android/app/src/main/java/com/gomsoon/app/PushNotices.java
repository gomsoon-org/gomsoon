package com.gomsoon.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.service.notification.StatusBarNotification;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

/** The notifications of this app in Android's shade. */
final class PushNotices {

    static final String EXTRA_ID = "gomsoon.push.id";
    static final String EXTRA_TYPE = "gomsoon.push.type";
    static final String EXTRA_TARGET = "gomsoon.push.target";
    private static final String CHANNEL = "agents";
    private static final int NUMBER = 1;
    private static final int COLOR = 0xFFF0A53A;

    private final Context context;
    private final NotificationManager manager;

    PushNotices(Context context) {
        this.context = context.getApplicationContext();
        manager = (NotificationManager) this.context.getSystemService(Context.NOTIFICATION_SERVICE);
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel channel = new NotificationChannel(
            CHANNEL, context.getString(R.string.notification_channel), NotificationManager.IMPORTANCE_HIGH
        );
        channel.enableVibration(true);
        // Creating it again changes nothing the user has set.
        manager.createNotificationChannel(channel);
    }

    /** Whether Android shows what this app sends. */
    boolean allowed() {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true;
        NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
        return channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    /** `targetType` and `targetId` are null for one that only opens the app. */
    void show(String id, String title, String body, long at, String targetType, String targetId, boolean silent) {
        createChannel();
        Intent open = new Intent(context, MainActivity.class)
            .setAction(Intent.ACTION_MAIN)
            // Tells the intents of two notifications apart, which their extras do not.
            .setData(Uri.fromParts("gomsoon-push", id, null))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(EXTRA_ID, id);
        Bundle about = new Bundle();
        if (targetType != null) {
            open.putExtra(EXTRA_TYPE, targetType).putExtra(EXTRA_TARGET, targetId);
            about.putString(EXTRA_TYPE, targetType);
            about.putString(EXTRA_TARGET, targetId);
        }
        Notification notification = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(COLOR)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setWhen(at)
            .setShowWhen(true)
            .setAutoCancel(true)
            .setSilent(silent)
            // Sound and vibration below Android 8, where there are no channels.
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .addExtras(about)
            .setContentIntent(PendingIntent.getActivity(
                context, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            ))
            .build();
        manager.notify(id, NUMBER, notification);
    }

    boolean isShown(String id) {
        for (StatusBarNotification shown : manager.getActiveNotifications()) {
            if (id.equals(shown.getTag())) return true;
        }
        return false;
    }

    void cancel(String id) {
        manager.cancel(id, NUMBER);
    }

    /** Removes everything about a chat the user is looking at. */
    void cancelChat(String chatId) {
        for (StatusBarNotification shown : manager.getActiveNotifications()) {
            Bundle about = shown.getNotification().extras;
            if ("chat".equals(about.getString(EXTRA_TYPE)) && chatId.equals(about.getString(EXTRA_TARGET))) {
                manager.cancel(shown.getTag(), shown.getId());
            }
        }
    }

    void cancelAll() {
        manager.cancelAll();
    }
}
