package com.gomsoon.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.gomsoon.app.PushInbox.Arrival;
import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;

public class PushInboxTest {

    private static final long NOW = 1_700_000_000_000L;

    private static Arrival arrive(PushInbox inbox, String id) {
        return inbox.arrive(id, NOW - 500, NOW);
    }

    @Test
    public void ringsOnceForEachNotification() {
        PushInbox inbox = new PushInbox("", "");
        assertEquals(Arrival.RING, arrive(inbox, "n-1"));
        assertEquals(Arrival.IGNORE, arrive(inbox, "n-1"));
        assertEquals(Arrival.RING, arrive(inbox, "n-2"));
    }

    @Test
    public void waitsBeforeRingingForWhatWasKeptWhileThePhoneWasOffline() {
        PushInbox inbox = new PushInbox("", "");
        assertEquals(Arrival.WAIT, inbox.arrive("n-1", NOW - 60_000, NOW));
        assertTrue(inbox.mayStillRing("n-1"));
        inbox.dismiss(Collections.singletonList("n-1"));
        assertFalse(inbox.mayStillRing("n-1"));
    }

    @Test
    public void staysQuietAboutWhatWasTakenBackFirst() {
        // Messages kept for an offline phone may arrive in any order.
        PushInbox inbox = new PushInbox("", "");
        inbox.dismiss(Arrays.asList("n-1", "n-2"));
        assertEquals(Arrival.IGNORE, arrive(inbox, "n-1"));
        assertEquals(Arrival.IGNORE, arrive(inbox, "n-2"));
        assertEquals(Arrival.RING, arrive(inbox, "n-3"));
    }

    @Test
    public void remembersOverARestartOfTheApp() {
        PushInbox before = new PushInbox("", "");
        arrive(before, "n-1");
        before.dismiss(Collections.singletonList("n-2"));
        PushInbox after = new PushInbox(before.shown(), before.dismissed());
        assertEquals(Arrival.IGNORE, arrive(after, "n-1"));
        assertEquals(Arrival.IGNORE, arrive(after, "n-2"));
    }

    @Test
    public void keepsOnlyTheLatest() {
        PushInbox inbox = new PushInbox("", "");
        for (int i = 0; i < 1_000; i += 1) arrive(inbox, "n-" + i);
        assertEquals(PushInbox.KEPT, inbox.shown().split("\n").length);
        assertEquals(Arrival.IGNORE, arrive(inbox, "n-999"));
    }

    @Test
    public void refusesIdsItCouldNotStore() {
        PushInbox inbox = new PushInbox("", "");
        assertEquals(Arrival.IGNORE, arrive(inbox, ""));
        assertEquals(Arrival.IGNORE, arrive(inbox, "a\nb"));
        assertEquals(Arrival.IGNORE, arrive(inbox, null));
    }

    @Test
    public void opensOnlyTargetsThePageKnows() {
        assertTrue(PushInbox.isTarget("chat", "0f3a-11"));
        assertTrue(PushInbox.isTarget("schedule", "abc"));
        assertFalse(PushInbox.isTarget("other", "abc"));
        assertFalse(PushInbox.isTarget("chat", "a b"));
        assertFalse(PushInbox.isTarget("chat", null));
    }
}
