package com.gomsoon.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class ClipboardImageRulesTest {

    @Test
    public void recognizesImageMimeTypes() {
        assertTrue(ClipboardImageRules.isImageMime("image/png"));
        assertTrue(ClipboardImageRules.isImageMime("IMAGE/JPEG; charset=binary"));
        assertTrue(ClipboardImageRules.isImageMime("image/*"));
        assertFalse(ClipboardImageRules.isImageMime("text/plain"));
        assertFalse(ClipboardImageRules.isImageMime(null));

        assertTrue(ClipboardImageRules.isConcreteImageMime("image/webp"));
        assertFalse(ClipboardImageRules.isConcreteImageMime("image/*"));
    }

    @Test
    public void detectsMimeTypesFromMagicBytes() {
        byte[] png = new byte[] { (byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
        byte[] jpeg = new byte[] { (byte) 0xFF, (byte) 0xD8, (byte) 0xFF, (byte) 0xE0 };
        byte[] gif = new byte[] { 'G', 'I', 'F', '8', '9', 'a' };
        byte[] webp = new byte[] { 'R', 'I', 'F', 'F', 0, 0, 0, 0, 'W', 'E', 'B', 'P' };
        byte[] heic = new byte[] { 0, 0, 0, 24, 'f', 't', 'y', 'p', 'h', 'e', 'i', 'c' };
        byte[] avif = new byte[] { 0, 0, 0, 24, 'f', 't', 'y', 'p', 'a', 'v', 'i', 'f' };

        assertEquals("image/png", ClipboardImageRules.detectMimeType(png, "image/*"));
        assertEquals("image/jpeg", ClipboardImageRules.detectMimeType(jpeg, null));
        assertEquals("image/gif", ClipboardImageRules.detectMimeType(gif, "image/*"));
        assertEquals("image/webp", ClipboardImageRules.detectMimeType(webp, "application/octet-stream"));
        assertEquals("image/heic", ClipboardImageRules.detectMimeType(heic, "image/*"));
        assertEquals("image/avif", ClipboardImageRules.detectMimeType(avif, "image/*"));
    }

    @Test
    public void fallsBackToConcreteImageMimeOrRejectsNonImages() {
        byte[] svg = "<svg></svg>".getBytes();
        assertEquals("image/svg+xml", ClipboardImageRules.detectMimeType(svg, "image/svg+xml"));
        assertNull(ClipboardImageRules.detectMimeType(svg, "image/*"));
        assertNull(ClipboardImageRules.detectMimeType(svg, "text/plain"));
    }

    @Test
    public void buildsSafeFileNamesWithExtensions() {
        assertEquals("clipboard-image.png", ClipboardImageRules.fileName(null, "image/png"));
        assertEquals("clipboard-image.jpg", ClipboardImageRules.fileName("   ", "image/jpeg"));
        assertEquals("Screenshot_1.png", ClipboardImageRules.fileName("Screenshot_1.png", "image/png"));
        assertEquals("Screenshot_1.webp", ClipboardImageRules.fileName("Screenshot_1", "image/webp"));
        assertEquals("nestedphoto.jpg", ClipboardImageRules.fileName("nested/photo", "image/jpeg"));
        assertEquals("clipboard-image.gif", ClipboardImageRules.fileName("..", "image/gif"));
    }
}
