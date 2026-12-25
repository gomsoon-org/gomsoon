package com.gomsoon.app;

import java.util.Collection;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.regex.Pattern;

/**
 * Which notifications this phone has shown and which were taken back. The push service may deliver
 * a message twice, and those it kept for an offline phone in any order.
 */
final class PushInbox {

    enum Arrival {
        RING,
        /** Kept while the phone was offline: the message that takes it back may be right behind it. */
        WAIT,
        IGNORE
    }

    static final int KEPT = 300;
    private static final long LATE_MS = 15_000;
    private static final Pattern ID = Pattern.compile("[A-Za-z0-9-]{1,200}");

    private final LinkedHashSet<String> shown = new LinkedHashSet<>();
    private final LinkedHashSet<String> dismissed = new LinkedHashSet<>();

    /** Takes what `shown()` and `dismissed()` gave before. */
    PushInbox(String shown, String dismissed) {
        for (String id : shown.split("\n")) add(this.shown, id);
        for (String id : dismissed.split("\n")) add(this.dismissed, id);
    }

    static boolean isTarget(String type, String id) {
        return ("chat".equals(type) || "schedule".equals(type)) && id != null && ID.matcher(id).matches();
    }

    Arrival arrive(String id, long sentAt, long now) {
        if (dismissed.contains(id) || !add(shown, id)) return Arrival.IGNORE;
        return now - sentAt > LATE_MS ? Arrival.WAIT : Arrival.RING;
    }

    void dismiss(Collection<String> ids) {
        for (String id : ids) add(dismissed, id);
    }

    boolean mayStillRing(String id) {
        return !dismissed.contains(id);
    }

    String shown() {
        return lines(shown);
    }

    String dismissed() {
        return lines(dismissed);
    }

    // String.join is missing before Android 8.
    private static String lines(Collection<String> ids) {
        StringBuilder text = new StringBuilder();
        for (String id : ids) text.append(text.length() == 0 ? "" : "\n").append(id);
        return text.toString();
    }

    /** False when it was there already or is no id. */
    private static boolean add(LinkedHashSet<String> ids, String id) {
        if (id == null || !ID.matcher(id).matches() || !ids.add(id)) return false;
        if (ids.size() > KEPT) {
            Iterator<String> oldest = ids.iterator();
            oldest.next();
            oldest.remove();
        }
        return true;
    }
}
