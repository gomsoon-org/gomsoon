package com.gomsoon.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import com.gomsoon.app.ShareInbox.Share;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

public class ShareInboxTest {

    private static final String ONE = "00000000-0000-4000-8000-000000000001";
    private static final String TWO = "00000000-0000-4000-8000-000000000002";
    private static final byte[] PNG = { (byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 7 };
    private static final byte[] JPEG = { (byte) 0xFF, (byte) 0xD8, (byte) 0xFF, (byte) 0xE0, 9 };

    @Rule
    public TemporaryFolder folder = new TemporaryFolder();

    private ShareInbox inbox;

    @Before
    public void open() {
        inbox = new ShareInbox(new File(folder.getRoot(), "shares"));
    }

    private static InputStream bytes(byte[] data) {
        return new ByteArrayInputStream(data);
    }

    private void text(String id, String text, long at) throws IOException {
        ShareInbox.Incoming incoming = inbox.receive(id);
        incoming.text(text);
        incoming.commit(at);
    }

    private void photos(String id, long at) throws IOException {
        ShareInbox.Incoming incoming = inbox.receive(id);
        incoming.image("a.png", "image/png", () -> bytes(PNG));
        incoming.image("b.jpg", "image/*", () -> bytes(JPEG));
        incoming.commit(at);
    }

    @Test
    public void keepsTwoPhotosOverARestart() throws IOException {
        photos(ONE, 1);
        List<Share> shares = new ShareInbox(new File(folder.getRoot(), "shares")).list();
        assertEquals(1, shares.size());
        Share share = shares.get(0);
        assertEquals(2, share.files.size());
        assertEquals("a.png", share.files.get(0).name);
        assertEquals("image/jpeg", share.files.get(1).mimeType);
        assertEquals(JPEG.length, share.files.get(1).size);
        assertArrayEquals(JPEG, Files.readAllBytes(share.files.get(1).file.toPath()));
        assertTrue(share.problems.isEmpty());
    }

    @Test
    public void keepsTextWithLinesAndOtherLanguages() throws IOException {
        text(ONE, "\u00e9t\u00e9 = a:b\nhttps://example.com/?q=1#x", 1);
        assertEquals("\u00e9t\u00e9 = a:b\nhttps://example.com/?q=1#x", inbox.list().get(0).text);
    }

    @Test
    public void takesTheSameShareOnce() throws IOException {
        text(ONE, "link", 1);
        assertNull(inbox.receive(ONE));
        assertEquals(1, inbox.list().size());
    }

    @Test
    public void startsOverWhenTheFirstCopyWasCutOff() throws IOException {
        inbox.receive(ONE).image("a.png", "image/png", () -> bytes(PNG));
        assertTrue(inbox.list().isEmpty());
        photos(ONE, 1);
        assertEquals(2, inbox.list().get(0).files.size());
    }

    @Test
    public void listsSharesInTheOrderTheyArrived() throws IOException {
        text(TWO, "first", 5);
        text(ONE, "second", 9);
        List<Share> shares = inbox.list();
        assertEquals("first", shares.get(0).text);
        assertEquals("second", shares.get(1).text);
    }

    @Test
    public void explainsWhatCouldNotBeKeptAndKeepsTheRest() throws IOException {
        ShareInbox.Incoming incoming = inbox.receive(ONE);
        incoming.image("gone.png", "image/png", () -> { throw new SecurityException("expired"); });
        incoming.image("lost.png", "image/png", () -> { throw new FileNotFoundException(); });
        incoming.image("empty.png", "image/png", () -> bytes(new byte[0]));
        incoming.image("clip.mp4", "video/mp4", () -> bytes(new byte[] { 1, 2, 3, 4, 5 }));
        incoming.image("ok.png", "image/png", () -> bytes(PNG));
        incoming.commit(1);
        Share share = inbox.list().get(0);
        assertEquals(1, share.files.size());
        assertEquals("ok.png", share.files.get(0).name);
        assertEquals(
            Arrays.asList("unreadable:gone.png", "unreadable:lost.png", "unreadable:empty.png", "unsupported:clip.mp4"),
            share.problems
        );
    }

    @Test
    public void refusesAPhotoOverTheLimitWithoutLeavingItBehind() throws IOException {
        ShareInbox small = new ShareInbox(new File(folder.getRoot(), "small"), PNG.length - 1, 10);
        ShareInbox.Incoming incoming = small.receive(ONE);
        incoming.image("big.png", "image/png", () -> bytes(PNG));
        incoming.commit(1);
        assertEquals(Collections.singletonList("too-large:big.png"), small.list().get(0).problems);
        assertEquals(1, new File(new File(folder.getRoot(), "small"), ONE).list().length);
    }

    @Test
    public void countsPhotosOfEarlierSharesTowardsTheLimit() throws IOException {
        ShareInbox small = new ShareInbox(new File(folder.getRoot(), "small"), 1000, 2);
        for (String id : new String[] { ONE, TWO }) {
            ShareInbox.Incoming incoming = small.receive(id);
            incoming.image("a.png", "image/png", () -> bytes(PNG));
            incoming.image("b.png", "image/png", () -> bytes(PNG));
            incoming.commit(id.equals(ONE) ? 1 : 2);
        }
        Share later = small.list().get(1);
        assertTrue(later.files.isEmpty());
        assertEquals(Arrays.asList("too-many:a.png", "too-many:b.png"), later.problems);
    }

    @Test
    public void removesOnePhotoAndKeepsTheOther() throws IOException {
        photos(ONE, 1);
        inbox.remove(ONE, 0);
        List<ShareInbox.Item> files = inbox.list().get(0).files;
        assertEquals(1, files.size());
        assertEquals("b.jpg", files.get(0).name);
        assertEquals(1, files.get(0).index);
    }

    @Test
    public void clearsOnlyTheNamedShares() throws IOException {
        photos(ONE, 1);
        text(TWO, "stays", 2);
        inbox.clear(Collections.singletonList(ONE));
        assertEquals(1, inbox.list().size());
        assertEquals("stays", inbox.list().get(0).text);
        assertFalse(new File(new File(folder.getRoot(), "shares"), ONE).exists());
    }

    @Test
    public void neverFollowsAnIdOutOfItsFolder() throws IOException {
        inbox.receive("00000000-0000-0000-0000-000000000001").commit(1);
        File outside = folder.newFolder("keep");
        File file = new File(outside, "0");
        assertTrue(file.createNewFile());
        inbox.remove("../keep", 0);
        assertTrue(file.exists());
        inbox.clear(Arrays.asList("../keep", "..", ""));
        assertTrue(file.exists());
    }

    @Test
    public void putsThePageTitleBeforeItsLink() {
        assertEquals("Docs\nhttps://a.example", ShareInbox.joined("Docs", "https://a.example"));
        assertEquals("Docs https://a.example", ShareInbox.joined("Docs", "Docs https://a.example"));
        assertEquals("note", ShareInbox.joined(null, " note "));
        assertEquals("Docs", ShareInbox.joined("Docs", null));
        assertEquals("", ShareInbox.joined(null, null));
    }

    @Test
    public void opensOnlyContentOfOtherApps() {
        assertTrue(ShareInbox.mayOpen("content", "com.photos", "com.gomsoon.app"));
        assertFalse(ShareInbox.mayOpen("content", "com.gomsoon.app", "com.gomsoon.app"));
        assertFalse(ShareInbox.mayOpen("content", null, "com.gomsoon.app"));
        assertFalse(ShareInbox.mayOpen("file", "com.photos", "com.gomsoon.app"));
        assertFalse(ShareInbox.mayOpen(null, "com.photos", "com.gomsoon.app"));
    }

    @Test
    public void givesAPhotoAUsableName() throws IOException {
        ShareInbox.Incoming incoming = inbox.receive(ONE);
        incoming.image(null, "image/png", () -> bytes(PNG));
        incoming.image("../etc/shot", "image/*", () -> bytes(JPEG));
        incoming.commit(1);
        assertEquals("photo.png", inbox.list().get(0).files.get(0).name);
        assertEquals("..etcshot.jpg", inbox.list().get(0).files.get(1).name);
    }

    @Test
    public void refusesTextThatIsTooLong() throws IOException {
        StringBuilder text = new StringBuilder();
        for (int i = 0; i <= ShareInbox.MAX_TEXT; i++) text.append('a');
        text(ONE, text.toString(), 1);
        assertEquals("", inbox.list().get(0).text);
        assertEquals(Collections.singletonList("text-too-long:"), inbox.list().get(0).problems);
    }

    @Test
    public void sweepsOnlyCopiesThatWereCutOff() throws IOException {
        inbox.receive(ONE).image("a.png", "image/png", () -> bytes(PNG));
        photos(TWO, 1);
        File root = new File(folder.getRoot(), "shares");
        inbox.sweep(System.currentTimeMillis() - 60_000);
        assertTrue(new File(root, ONE).exists());
        inbox.sweep(System.currentTimeMillis() + 60_000);
        assertFalse(new File(root, ONE).exists());
        assertEquals(1, inbox.list().size());
    }

    @Test
    public void saysWhenAShareBroughtNothing() throws IOException {
        text(ONE, "", 1);
        assertEquals(Collections.singletonList("empty:"), inbox.list().get(0).problems);
    }
}
