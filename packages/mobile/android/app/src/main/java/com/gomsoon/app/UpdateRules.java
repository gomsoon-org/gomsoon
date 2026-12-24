package com.gomsoon.app;

import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** What may be downloaded as an update, and which downloaded file may be handed to the installer. */
final class UpdateRules {

    static final String DOWNLOAD_BASE = "https://github.com/gomsoon-org/gomsoon/releases/download";
    static final String CHECKSUM_FILE = "SHA256SUMS-android.txt";

    private static final Pattern TAG = Pattern.compile("(?:android-)?v(\\d+\\.\\d+\\.\\d+)");
    private static final Pattern CHECKSUM_LINE = Pattern.compile("([0-9a-f]{64})\\s+\\*?(\\S+)");

    private UpdateRules() {}

    /** The version a release tag stands for, or null when the tag is not one of this app's releases. */
    static String versionOfTag(String tag) {
        if (tag == null) return null;
        Matcher match = TAG.matcher(tag);
        return match.matches() ? match.group(1) : null;
    }

    static String apkName(String version) {
        return "Gomsoon-" + version + "-android.apk";
    }

    static String downloadUrl(String tag, String name) {
        return DOWNLOAD_BASE + "/" + tag + "/" + name;
    }

    static String checksumFor(String checksums, String name) {
        for (String line : checksums.split("\n")) {
            Matcher match = CHECKSUM_LINE.matcher(line.trim());
            if (match.matches() && match.group(2).equals(name)) return match.group(1);
        }
        return null;
    }

    /** Why the downloaded package must not be installed over this app, or null when it may. */
    static String rejection(
        String ownPackage, long ownVersionCode, Set<String> ownSigners,
        String apkPackage, long apkVersionCode, Set<String> apkSigners
    ) {
        if (!ownPackage.equals(apkPackage)) return "different-app";
        if (ownSigners.isEmpty() || !ownSigners.equals(apkSigners)) return "different-signature";
        if (apkVersionCode <= ownVersionCode) return "not-newer";
        return null;
    }
}
