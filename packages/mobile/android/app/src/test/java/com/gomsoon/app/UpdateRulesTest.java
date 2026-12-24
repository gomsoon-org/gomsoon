package com.gomsoon.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import org.junit.Test;

public class UpdateRulesTest {

    private static final String APP = "com.gomsoon.app";
    private static final Set<String> KEY = Collections.singleton("aa11");

    @Test
    public void readsTheVersionFromAReleaseTag() {
        assertEquals("0.2.0", UpdateRules.versionOfTag("v0.2.0"));
        assertEquals("1.10.3", UpdateRules.versionOfTag("android-v1.10.3"));
    }

    @Test
    public void refusesTagsThatCouldPointSomewhereElse() {
        for (String tag : new String[] { null, "", "latest", "v1.0", "v1.0.0-beta", "desktop-v1.0.0",
                "v1.0.0/../../../other", "v1.0.0?x=1", "v1.0.0\n" }) {
            assertNull(tag, UpdateRules.versionOfTag(tag));
        }
    }

    @Test
    public void findsTheChecksumOfTheNamedFile() {
        String hash = String.join("", Collections.nCopies(64, "a"));
        String other = String.join("", Collections.nCopies(64, "b"));
        String sums = other + "  Gomsoon-0.1.0-android.apk\n" + hash + "  Gomsoon-0.2.0-android.apk\n";

        assertEquals(hash, UpdateRules.checksumFor(sums, "Gomsoon-0.2.0-android.apk"));
        assertNull(UpdateRules.checksumFor(sums, "Gomsoon-0.3.0-android.apk"));
        assertNull(UpdateRules.checksumFor("abc  Gomsoon-0.2.0-android.apk", "Gomsoon-0.2.0-android.apk"));
    }

    @Test
    public void acceptsANewerBuildOfThisAppSignedWithTheSameKey() {
        assertNull(UpdateRules.rejection(APP, 100, KEY, APP, 200, KEY));
    }

    @Test
    public void refusesAnotherApp() {
        assertEquals("different-app", UpdateRules.rejection(APP, 100, KEY, "com.gomsoon.other", 200, KEY));
        assertEquals("different-app", UpdateRules.rejection(APP, 100, KEY, null, 200, KEY));
    }

    @Test
    public void refusesAnotherSigningKey() {
        Set<String> other = Collections.singleton("bb22");
        Set<String> both = new HashSet<>(Arrays.asList("aa11", "bb22"));

        assertEquals("different-signature", UpdateRules.rejection(APP, 100, KEY, APP, 200, other));
        assertEquals("different-signature", UpdateRules.rejection(APP, 100, KEY, APP, 200, both));
        assertEquals("different-signature",
            UpdateRules.rejection(APP, 100, Collections.<String>emptySet(), APP, 200, Collections.<String>emptySet()));
    }

    @Test
    public void refusesTheSameOrAnOlderVersion() {
        assertEquals("not-newer", UpdateRules.rejection(APP, 200, KEY, APP, 200, KEY));
        assertEquals("not-newer", UpdateRules.rejection(APP, 200, KEY, APP, 100, KEY));
    }
}
