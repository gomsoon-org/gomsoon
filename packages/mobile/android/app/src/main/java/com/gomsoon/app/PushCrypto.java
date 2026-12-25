package com.gomsoon.app;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** Reads notifications that the paired Mac encrypted, so that the push service cannot. */
final class PushCrypto {

    private static final byte[] CONTEXT = "gomsoon-push-v1".getBytes(StandardCharsets.UTF_8);
    private static final int KEY_BYTES = 32;
    private static final int NONCE_BYTES = 12;
    private static final int TAG_BITS = 128;

    private PushCrypto() {}

    static byte[] newKey() {
        byte[] key = new byte[KEY_BYTES];
        new SecureRandom().nextBytes(key);
        return key;
    }

    /** The text of a message, or null when it was not made with this key. */
    static String decrypt(byte[] key, byte[] message) {
        if (message.length <= NONCE_BYTES + TAG_BITS / 8) return null;
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(
                Cipher.DECRYPT_MODE,
                new SecretKeySpec(key, "AES"),
                new GCMParameterSpec(TAG_BITS, message, 0, NONCE_BYTES)
            );
            cipher.updateAAD(CONTEXT);
            byte[] text = cipher.doFinal(message, NONCE_BYTES, message.length - NONCE_BYTES);
            return new String(text, StandardCharsets.UTF_8);
        } catch (GeneralSecurityException | IllegalArgumentException error) {
            return null;
        }
    }
}
