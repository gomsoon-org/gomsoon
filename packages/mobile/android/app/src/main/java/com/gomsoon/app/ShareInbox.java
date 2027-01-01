package com.gomsoon.app;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.List;
import java.util.Properties;
import java.util.regex.Pattern;

/**
 * What other apps shared with Gomsoon and the user has not yet put into a chat. Each share is a folder
 * of its own. Its record is written last, so a copy that was cut off is never listed.
 */
final class ShareInbox {

    /** MAX_ATTACHMENT_BYTES and MAX_ATTACHMENTS_PER_MESSAGE in @gomsoon/protocol. */
    private static final int MAX_BYTES = 50 * 1024 * 1024;
    private static final int MAX_FILES = 100;
    static final int MAX_TEXT = 100_000;
    private static final int MAX_NAME = 120;
    private static final String RECORD = "share.properties";
    private static final int HEADER = 16;
    private static final Pattern ID = Pattern.compile("[0-9a-f-]{36}");

    interface Source {
        InputStream open() throws IOException;
    }

    static final class Item {
        final int index;
        final String name;
        final String mimeType;
        final long size;
        final File file;

        Item(int index, String name, String mimeType, File file) {
            this.index = index;
            this.name = name;
            this.mimeType = mimeType;
            this.size = file.length();
            this.file = file;
        }
    }

    static final class Share {
        final String id;
        final long at;
        final String text;
        final List<Item> files = new ArrayList<>();
        /** `reason:name` for each thing that could not be kept. */
        final List<String> problems = new ArrayList<>();

        Share(String id, long at, String text) {
            this.id = id;
            this.at = at;
            this.text = text;
        }
    }

    private final File root;
    private final int maxBytes;
    private final int maxFiles;

    ShareInbox(File root) {
        this(root, MAX_BYTES, MAX_FILES);
    }

    ShareInbox(File root, int maxBytes, int maxFiles) {
        this.root = root;
        this.maxBytes = maxBytes;
        this.maxFiles = maxFiles;
    }

    /** One share being copied. Nothing of it is listed before `commit`. */
    final class Incoming {

        private final File folder;
        private final Properties record = new Properties();
        private final int room;
        private int files = 0;
        private int problems = 0;

        private Incoming(File folder, int room) {
            this.folder = folder;
            this.room = room;
        }

        void text(String text) {
            if (text.length() > MAX_TEXT) problem("text-too-long", "");
            else record.setProperty("text", text);
        }

        void image(String shownName, String declaredMime, Source source) {
            String name = fileName(shownName);
            if (files >= room) {
                problem("too-many", name);
                return;
            }
            File target = new File(folder, Integer.toString(files));
            String mimeType = null;
            String reason;
            try (InputStream in = source.open()) {
                byte[] header = new byte[HEADER];
                int held = 0;
                int read;
                while (held < HEADER && (read = in.read(header, held, HEADER - held)) != -1) held += read;
                byte[] start = Arrays.copyOf(header, held);
                mimeType = ClipboardImageRules.detectMimeType(start, declaredMime);
                reason = held == 0 ? "unreadable" : mimeType == null ? "unsupported" : copy(start, in, target);
            } catch (IOException | RuntimeException e) {
                // The other app may have taken its permission back or deleted the file.
                reason = "unreadable";
            }
            if (reason != null) {
                target.delete();
                problem(reason, name);
                return;
            }
            record.setProperty("file." + files + ".name", withExtension(name, mimeType));
            record.setProperty("file." + files + ".type", mimeType);
            files += 1;
        }

        /** Null when the whole image is on the phone, else why not. */
        private String copy(byte[] start, InputStream in, File target) throws IOException {
            OutputStream out;
            try {
                out = new FileOutputStream(target);
            } catch (IOException e) {
                return "no-space";
            }
            try (OutputStream closing = out) {
                byte[] buffer = new byte[64 * 1024];
                long total = start.length;
                int read = start.length;
                System.arraycopy(start, 0, buffer, 0, read);
                while (read != -1) {
                    if (total > maxBytes) return "too-large";
                    try {
                        closing.write(buffer, 0, read);
                    } catch (IOException e) {
                        return "no-space";
                    }
                    read = in.read(buffer);
                    if (read > 0) total += read;
                }
            }
            return null;
        }

        void problem(String reason, String name) {
            record.setProperty("problem." + problems, reason + ":" + name);
            problems += 1;
        }

        void commit(long at) throws IOException {
            if (files == 0 && problems == 0 && record.getProperty("text", "").isEmpty()) problem("empty", "");
            record.setProperty("at", Long.toString(at));
            File draft = new File(folder, RECORD + ".new");
            try (OutputStream out = new FileOutputStream(draft)) {
                record.store(out, null);
            }
            if (!draft.renameTo(new File(folder, RECORD))) throw new IOException("Could not keep the share");
        }

        void discard() {
            delete(folder);
        }
    }

    /** Null when this share is kept already. */
    Incoming receive(String id) throws IOException {
        File folder = folder(id);
        if (folder == null) throw new IOException("Not a share id");
        if (new File(folder, RECORD).exists()) return null;
        delete(folder);
        int kept = 0;
        for (Share share : list()) kept += share.files.size();
        if (!folder.mkdirs()) throw new IOException("Could not keep the share");
        return new Incoming(folder, Math.max(0, maxFiles - kept));
    }

    /** Oldest first. */
    List<Share> list() {
        List<Share> shares = new ArrayList<>();
        String[] ids = root.list();
        if (ids == null) return shares;
        for (String id : ids) {
            File folder = folder(id);
            if (folder == null) continue;
            Properties record = new Properties();
            try (InputStream in = new FileInputStream(new File(folder, RECORD))) {
                record.load(in);
                shares.add(read(id, folder, record));
            } catch (IOException | IllegalArgumentException e) {
                // Still being copied, or cut off. Its next copy or `sweep` clears it.
            }
        }
        Collections.sort(shares, (a, b) -> a.at != b.at ? Long.compare(a.at, b.at) : a.id.compareTo(b.id));
        return shares;
    }

    private static Share read(String id, File folder, Properties record) {
        Share share = new Share(id, Long.parseLong(record.getProperty("at", "0")), record.getProperty("text", ""));
        String name;
        for (int i = 0; (name = record.getProperty("file." + i + ".name")) != null; i++) {
            File file = new File(folder, Integer.toString(i));
            // The user removed it from the share screen.
            if (file.exists()) share.files.add(new Item(i, name, record.getProperty("file." + i + ".type"), file));
        }
        String problem;
        for (int i = 0; (problem = record.getProperty("problem." + i)) != null; i++) share.problems.add(problem);
        return share;
    }

    void remove(String id, int index) {
        File folder = folder(id);
        if (folder != null && index >= 0) new File(folder, Integer.toString(index)).delete();
    }

    void clear(Collection<String> ids) {
        for (String id : ids) {
            File folder = folder(id);
            if (folder == null) continue;
            // Without its record a half-deleted share is gone for good.
            new File(folder, RECORD).delete();
            delete(folder);
        }
    }

    /** Removes copies that were cut off before `before`. */
    void sweep(long before) {
        String[] ids = root.list();
        if (ids == null) return;
        for (String id : ids) {
            File folder = folder(id);
            if (folder != null && !new File(folder, RECORD).exists() && folder.lastModified() < before) delete(folder);
        }
    }

    private File folder(String id) {
        return id != null && ID.matcher(id).matches() ? new File(root, id) : null;
    }

    private static void delete(File folder) {
        File[] files = folder.listFiles();
        if (files != null) for (File file : files) file.delete();
        folder.delete();
    }

    /** The name a provider gives is only ever shown and sent along, never used as a path. */
    static String fileName(String shown) {
        String name = shown == null ? "" : shown.replaceAll("[\\p{Cntrl}/\\\\]", "").trim();
        if (name.length() > MAX_NAME) name = name.substring(name.length() - MAX_NAME);
        return name.isEmpty() || name.equals(".") || name.equals("..") ? "photo" : name;
    }

    private static String withExtension(String name, String mimeType) {
        return name.matches(".*[^.]\\.[A-Za-z0-9]{1,5}") ? name : name + "." + ClipboardImageRules.extensionForMime(mimeType);
    }

    /** Browsers put the page title in the subject and only the link in the text. */
    static String joined(String subject, String text) {
        String title = subject == null ? "" : subject.trim();
        String body = text == null ? "" : text.trim();
        if (title.isEmpty() || body.contains(title)) return body;
        return body.isEmpty() ? title : title + "\n" + body;
    }

    /**
     * Gomsoon reads a shared address with its own rights, so one that leads to Gomsoon's own files
     * must not be followed.
     */
    static boolean mayOpen(String scheme, String provider, String own) {
        return "content".equals(scheme) && provider != null && !provider.equals(own);
    }
}
