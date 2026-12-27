package com.gomsoon.app;

import java.nio.charset.StandardCharsets;
import java.util.Locale;

/** Pure checks and naming rules for images read from the Android clipboard. */
final class ClipboardImageRules {

    /** Matches MAX_ATTACHMENT_BYTES in @gomsoon/protocol (50 MiB). */
    static final int MAX_IMAGE_BYTES = 50 * 1024 * 1024;

    private ClipboardImageRules() {}

    static String normalizeMime(String mime) {
        if (mime == null) return null;
        int semi = mime.indexOf(';');
        String base = (semi >= 0 ? mime.substring(0, semi) : mime).trim().toLowerCase(Locale.ROOT);
        return base.isEmpty() ? null : base;
    }

    static boolean isImageMime(String mime) {
        String normalized = normalizeMime(mime);
        return normalized != null && normalized.startsWith("image/");
    }

    static boolean isConcreteImageMime(String mime) {
        String normalized = normalizeMime(mime);
        return normalized != null && normalized.startsWith("image/") && !normalized.equals("image/*");
    }

    /** Picks a concrete image MIME type from magic bytes first, then a trusted concrete fallback. */
    static String detectMimeType(byte[] bytes, String fallbackMime) {
        String sniffed = sniffMimeType(bytes);
        if (sniffed != null) return sniffed;
        return isConcreteImageMime(fallbackMime) ? normalizeMime(fallbackMime) : null;
    }

    static String sniffMimeType(byte[] bytes) {
        if (bytes == null || bytes.length < 4) return null;
        if (
            bytes.length >= 8
            && (bytes[0] & 0xFF) == 0x89
            && bytes[1] == 0x50
            && bytes[2] == 0x4E
            && bytes[3] == 0x47
            && bytes[4] == 0x0D
            && bytes[5] == 0x0A
            && bytes[6] == 0x1A
            && bytes[7] == 0x0A
        ) {
            return "image/png";
        }
        if ((bytes[0] & 0xFF) == 0xFF && (bytes[1] & 0xFF) == 0xD8 && (bytes[2] & 0xFF) == 0xFF) {
            return "image/jpeg";
        }
        if (bytes[0] == 'G' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == '8') {
            return "image/gif";
        }
        if (
            bytes.length >= 12
            && bytes[0] == 'R'
            && bytes[1] == 'I'
            && bytes[2] == 'F'
            && bytes[3] == 'F'
            && bytes[8] == 'W'
            && bytes[9] == 'E'
            && bytes[10] == 'B'
            && bytes[11] == 'P'
        ) {
            return "image/webp";
        }
        if (bytes[0] == 'B' && bytes[1] == 'M') {
            return "image/bmp";
        }
        if (
            bytes.length >= 12
            && bytes[4] == 'f'
            && bytes[5] == 't'
            && bytes[6] == 'y'
            && bytes[7] == 'p'
        ) {
            String brand = new String(bytes, 8, 4, StandardCharsets.US_ASCII).toLowerCase(Locale.ROOT);
            if (brand.equals("avif") || brand.equals("avis")) return "image/avif";
            if (
                brand.equals("heic")
                || brand.equals("heix")
                || brand.equals("hevc")
                || brand.equals("hevx")
                || brand.equals("mif1")
                || brand.equals("msf1")
            ) {
                return "image/heic";
            }
        }
        return null;
    }

    static String extensionForMime(String mime) {
        String normalized = normalizeMime(mime);
        if (normalized == null) return "png";
        switch (normalized) {
            case "image/jpeg":
            case "image/jpg":
                return "jpg";
            case "image/png":
                return "png";
            case "image/webp":
                return "webp";
            case "image/gif":
                return "gif";
            case "image/heic":
                return "heic";
            case "image/heif":
                return "heif";
            case "image/avif":
                return "avif";
            case "image/bmp":
                return "bmp";
            default:
                return "png";
        }
    }

    static String fileName(String displayName, String mimeType) {
        String ext = extensionForMime(mimeType);
        if (displayName == null) return "clipboard-image." + ext;
        StringBuilder clean = new StringBuilder();
        for (int i = 0; i < displayName.length(); i++) {
            char c = displayName.charAt(i);
            if (c == '/' || c == '\\' || c < 0x20 || c == 0x7F) continue;
            clean.append(c);
        }
        String trimmed = clean.toString().trim();
        if (trimmed.isEmpty() || trimmed.equals(".") || trimmed.equals("..")) {
            return "clipboard-image." + ext;
        }
        int dot = trimmed.lastIndexOf('.');
        if (dot > 0 && dot < trimmed.length() - 1) {
            return trimmed;
        }
        return trimmed + "." + ext;
    }
}
